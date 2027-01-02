/**
 * Governor lifecycle (spec Sections 3, 8, 9.1, 10.2, 13) — Phase 2, Gate 1.
 *
 * The governor has its own lifecycle module in the dedicated `governor`
 * tenant. Transition legality is hardcoded here; stored process data is
 * provenance only. Existing `DecisionLifecycle` methods are not used to
 * enforce governor states. The only reused lifecycle method is
 * `defineProcess()`, to store the governor process definition as provenance.
 *
 * Gate 1 implements the phases through ACCEPTED: intake (A), governance gate
 * (B), NQC authorization through the existing kernel authorizer (C), required
 * human authorization determination (D), bound human approval (E), and
 * pre-acceptance revalidation (F). Execution and verification are Gate 3.
 *
 * Renamed authority: authorization, execution, and verification stay
 * separate. The gate never authorizes; the kernel never decides governance
 * eligibility; human approval is never acceptance; an execution success
 * report is never verification.
 */

import { isPlainObject, refuse, type QuicksilverRefusal } from '../utils/refusal.ts'
import {
  decisionActionFingerprint,
  type AuthorizationOutcome,
  type AuthorizationRequest,
  type AuthorizeFn,
} from '../engine/decisionLifecycle.ts'
import { createKernelAuthorizer } from '../host/kernel-authorize.ts'
import { checkSeparationOfDuties } from '../../packages/kernel/src/identity/separation.ts'
import { assertId, type OntologyRepository } from '../repository/index.ts'
import { RECORD_ID_PATTERN, type NewOntologyRecord, type OntologyRecord, type TenantScope } from '../utils/types.ts'
import {
  canonicalJson,
  intentRecordId,
  normalizedIntentFromSource,
  policyContentDigest,
  policySnapshotVersion,
  sha256Digest,
  type NormalizedIntent,
} from './canonical.ts'
import type { GovernorAuditEventInput } from './audit.ts'
import type {
  BusinessEventInput,
  GovernorOperationPort,
  GovernorOperationScope,
} from './storage.ts'
import {
  amendCharter,
  bootstrapCharter,
  loadCurrentCharter,
  type CharterContext,
  type CharterLoadResult,
} from './charter.ts'
import {
  evaluateGovernance,
  governanceEvaluationDigest,
  validateProposalSchema,
  type IntentRegistryEntry,
} from './gate.ts'
import {
  DEFAULT_GOVERNOR_IDENTITY,
  GOVERNOR_PRINCIPALS,
  GOVERNOR_PROCESS,
  GOVERNOR_TENANT_ID,
  GOVERNOR_TRANSITIONS,
  type ApprovalInput,
  type CharterVersion,
  type GovernorApprovalBinding,
  type GovernorIdentity,
  type GovernorProposal,
  type GovernorRecordStatus,
  type GovernanceEvaluation,
  type QuarantineResolution,
  type QuarantineStatus,
  type VerifiedPrincipal,
} from './types.ts'

export interface GovernorOptions {
  /** Narrow gated operation port. Lifecycle code never receives raw storage internals. */
  port: GovernorOperationPort
  /** Kernel authorization port. Defaults to the existing native kernel authorizer. */
  authorize?: AuthorizeFn
  identity?: Partial<GovernorIdentity>
}

export interface NqcAuthorizationEvidence {
  request: {
    actorId: string
    capabilityId: string
    policyIds: string[]
    evidenceIds: string[]
    description: string
  }
  authorized: boolean
  recommendation: 'execute-autonomously' | 'request-approval' | 'reject'
  reasons: string[]
  policySnapshotVersion: string
  policyContentDigest: string
  actionFingerprint: string
  inputDigest: string
  evaluatedAt: string
  sequence: number
  digest: string
}

export interface ProposalLifecycleEvent {
  at: string
  event: string
  status: GovernorRecordStatus
  detail?: string
}

export interface ProposalFields {
  proposalId: string
  status: GovernorRecordStatus
  rawProposal: string
  proposalDigest: string
  normalizedIntent: NormalizedIntent
  normalizedIntentDigest: string
  charterId: string
  charterVersion: number
  charterDigest: string
  submittedBy: string
  actorId: string | null
  proposal: GovernorProposal | null
  governance: GovernanceEvaluation | null
  nqcAuthorization: NqcAuthorizationEvidence | null
  authorizationRequired: boolean | null
  authorizationReasons: string[]
  authorization: (GovernorApprovalBinding & { approvalId: string; approvalDigest: string }) | null
  approvalId: string | null
  approvalDigest: string | null
  approvalInvalidated: { approvalId: string | null; at: string; reason: string } | null
  rejection: { at: string; rejectedBy: string; stage: string; reason: string } | null
  quarantineId: string | null
  execution: null
  verificationEventIds: string[]
  lifecycleEvents: ProposalLifecycleEvent[]
}

export interface ApprovalFields extends GovernorApprovalBinding {
  kind: 'governor-approval'
  approvalId: string
  approvalDigest: string
  status: 'valid'
}

export interface QuarantineFields {
  kind: 'quarantine'
  quarantineId: string
  proposalId: string
  originalProposal: string
  proposalDigest: string
  normalizedIntentDigest: string
  actorIdentity: string | null
  charterVersion: number
  charterDigest: string
  classificationReason: string
  violatedRuleIds: string[]
  timestamp: string
  status: QuarantineStatus
  resolution: QuarantineResolution | null
  lifecycleRecordId: string
}

export interface IntentRefusalFields {
  kind: 'intent-refusal'
  intentDigest: string
  normalizedIntent: NormalizedIntent
  status: 'blocked' | 'resolved-accepted' | 'resolved-rejected'
  originalProposalId: string
  proposalIds: string[]
  classification: 'quarantined' | 'rejected'
  createdAt: string
  reason: string
}

export interface NqcDigestBasis {
  proposalDigest: string
  charterVersion: number
  charterDigest: string
  request: NqcAuthorizationEvidence['request']
  authorized: boolean
  recommendation: NqcAuthorizationEvidence['recommendation']
  reasons: readonly string[]
  policySnapshotVersion: string
  policyContentDigest: string
  actionFingerprint: string
  inputDigest: string
  evaluatedAt: string
  sequence: number
}

export function nqcAuthorizationDigest(basis: NqcDigestBasis): string {
  return sha256Digest(
    canonicalJson({
      proposalDigest: basis.proposalDigest,
      charterVersion: basis.charterVersion,
      charterDigest: basis.charterDigest,
      request: basis.request,
      authorized: basis.authorized,
      recommendation: basis.recommendation,
      reasons: [...basis.reasons],
      policySnapshotVersion: basis.policySnapshotVersion,
      policyContentDigest: basis.policyContentDigest,
      actionFingerprint: basis.actionFingerprint,
      inputDigest: basis.inputDigest,
      evaluatedAt: basis.evaluatedAt,
      sequence: basis.sequence,
    }),
  )
}

export function approvalDigestOf(binding: GovernorApprovalBinding): string {
  return sha256Digest(canonicalJson(binding))
}

const KNOWN_PRINCIPAL_ROLES = new Set<string>([
  GOVERNOR_PRINCIPALS.authority,
  GOVERNOR_PRINCIPALS.executor,
  GOVERNOR_PRINCIPALS.verifier,
  GOVERNOR_PRINCIPALS.lifecycle,
])

function assertVerifiedPrincipal(principal: VerifiedPrincipal): void {
  if (
    typeof principal !== 'object' ||
    principal === null ||
    typeof principal.principalId !== 'string' ||
    principal.principalId.trim() === '' ||
    typeof principal.human !== 'boolean'
  ) {
    refuse('unauthorized', 'A verified principal is required.')
  }
}

function normalizeIdentity(partial: Partial<GovernorIdentity> | undefined): GovernorIdentity {
  const identity: GovernorIdentity = { ...DEFAULT_GOVERNOR_IDENTITY, ...(partial ?? {}) }
  for (const key of ['tenantId', 'authorityPrincipalId', 'soleOperatorId', 'verifierPrincipalId', 'executorPrincipalId'] as const) {
    if (typeof identity[key] !== 'string' || identity[key].trim() === '') {
      refuse('invalid-input', `Governor identity field ${key} is required.`)
    }
  }
  if (identity.tenantId !== GOVERNOR_TENANT_ID) {
    refuse('invalid-input', `Governor records live only in tenant ${GOVERNOR_TENANT_ID}.`)
  }
  if (identity.verifierPrincipalId === identity.authorityPrincipalId || identity.verifierPrincipalId === identity.executorPrincipalId) {
    refuse('invalid-input', 'The governor-verifier principal must be separate from the authority and the executor.')
  }
  if (identity.verifierPrincipalId === identity.soleOperatorId) {
    refuse('invalid-input', 'The governor-verifier principal cannot be the sole operator.')
  }
  return identity
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export class GovernorLifecycle {
  private readonly port: GovernorOperationPort
  private readonly identity: GovernorIdentity
  private readonly authorize: AuthorizeFn | undefined
  private readonly scope: TenantScope

  constructor(options: GovernorOptions) {
    if (!isPlainObject(options) || options.port === undefined || typeof options.port.withOperationScope !== 'function') {
      refuse('invalid-input', 'Governor options require a narrow operation port.')
    }
    this.port = options.port
    this.identity = normalizeIdentity(options.identity)
    this.scope = { tenantId: this.identity.tenantId, principalId: GOVERNOR_PRINCIPALS.lifecycle }
    this.authorize = options.authorize
  }

  identityConfig(): GovernorIdentity {
    return { ...this.identity }
  }

  async verifyAudit(): Promise<{ valid: boolean; errors: string[] }> {
    return this.port.withOperationScope((scope) => {
      const verification = scope.verifyAudit()
      return { valid: verification.valid, errors: verification.errors }
    })
  }

  async auditEntries() {
    return this.port.withOperationScope((scope) => scope.auditEntries())
  }

  private charterContext(scope: GovernorOperationScope): CharterContext {
    return { identity: this.identity, tenant: this.scope, operation: scope }
  }

  private assertAuditValid(scope: GovernorOperationScope): void {
    const verification = scope.verifyAudit()
    if (!verification.valid) {
      refuse('conflict', `Governor audit integrity check failed (audit-integrity-invalid): ${verification.errors.join(' ')}`)
    }
  }

  private authorizerFor(scope: GovernorOperationScope): AuthorizeFn {
    if (this.authorize !== undefined) return this.authorize
    const tenantId = this.identity.tenantId
    const repository = {
      get: async (tenantScope: TenantScope, type: NewOntologyRecord['type'], id: string) => {
        if (tenantScope.tenantId !== tenantId) return undefined
        return scope.get(type, id)
      },
      list: async (tenantScope: TenantScope, type: NewOntologyRecord['type']) => {
        if (tenantScope.tenantId !== tenantId) return []
        return scope.list(type)
      },
    } as unknown as OntologyRepository
    return createKernelAuthorizer({ repository })
  }

  /** Store the governor process definition as provenance only (spec Section 8.1). */
  async ensureProcessDefinition(): Promise<OntologyRecord> {
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const existing = await scope.get('workflow', `process-${GOVERNOR_PROCESS.id}`)
      if (existing !== undefined) {
        if (existing.fields.version !== GOVERNOR_PROCESS.version) {
          refuse('conflict', `Process definition ${GOVERNOR_PROCESS.id} already exists at version ${String(existing.fields.version)}.`)
        }
        return existing
      }
      const record: NewOntologyRecord = {
        id: `process-${GOVERNOR_PROCESS.id}`,
        type: 'workflow',
        fields: {
          kind: 'decision-process',
          name: GOVERNOR_PROCESS.name,
          version: GOVERNOR_PROCESS.version,
          states: [...GOVERNOR_PROCESS.states],
          transitions: GOVERNOR_PROCESS.transitions.map((transition) => ({ ...transition })),
        },
      }
      return this.executeGovernedWrite(scope, {
        actor: GOVERNOR_PRINCIPALS.lifecycle,
        action: 'ensure-process-definition',
        writes: [record],
        commit: {
          event: 'process-definition-recorded',
          actor: GOVERNOR_PRINCIPALS.lifecycle,
          details: { definitionId: GOVERNOR_PROCESS.id, version: GOVERNOR_PROCESS.version, recordId: record.id },
        },
      }).then((records) => records[0]!)
    })
  }

  // -------------------------------------------------------------------------
  // Charter (spec Section 4)
  // -------------------------------------------------------------------------

  async bootstrapCharter(principal: VerifiedPrincipal, input: unknown, justification: unknown): Promise<CharterVersion> {
    return this.port.withOperationScope((scope) =>
      bootstrapCharter(this.charterContext(scope), principal, input, justification),
    )
  }

  async amendCharter(principal: VerifiedPrincipal, input: unknown, justification: unknown): Promise<CharterVersion> {
    return this.port.withOperationScope((scope) =>
      amendCharter(this.charterContext(scope), principal, input, justification),
    )
  }

  async currentCharter(): Promise<CharterVersion | undefined> {
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const loaded = await this.loadCharterOrRefuse(scope)
      if (loaded.status === 'missing') return undefined
      return loaded.charter
    })
  }

  private async loadCharterOrRefuse(scope: GovernorOperationScope): Promise<CharterLoadResult & { status: 'ok' } | { status: 'missing'; errors: string[] }> {
    const loaded = await loadCurrentCharter(this.charterContext(scope))
    if (loaded.status === 'integrity-failure') {
      refuse('conflict', `The charter integrity check failed: ${loaded.errors.join(' ')}`)
    }
    return loaded as CharterLoadResult & { status: 'ok' } | { status: 'missing'; errors: string[] }
  }

  private async requireCurrentCharter(scope: GovernorOperationScope): Promise<CharterVersion> {
    const loaded = await this.loadCharterOrRefuse(scope)
    if (loaded.status === 'missing' || loaded.charter === undefined) {
      refuse('conflict', 'No authoritative charter exists; fail closed.')
    }
    return loaded.charter
  }

  // -------------------------------------------------------------------------
  // Phase A: intake and schema
  // -------------------------------------------------------------------------

  async submit(principal: VerifiedPrincipal, raw: string): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    if (typeof raw !== 'string') refuse('invalid-input', 'A proposal must be submitted as its raw JSON text.')
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const charter = await this.requireCurrentCharter(scope)
      const at = scope.now().toISOString()
      const proposalDigest = sha256Digest(raw)
      const schema = validateProposalSchema(raw)
      const parsedObject = isPlainObject(schema.parsed) ? schema.parsed : undefined
      const normalized = normalizedIntentFromSource({
        operation: parsedObject?.operation,
        targetResource: parsedObject?.targetResource,
        scope: parsedObject?.scope,
      })

      const proposalId = schema.proposalId ?? `proposal-${proposalDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`
      if (await scope.get('governor-proposal', proposalId) !== undefined) {
        refuse('conflict', `Proposal ${proposalId} already exists; a retry is a new proposal with a new id.`)
      }

      const baseFields: ProposalFields = {
        proposalId,
        status: 'PROPOSED',
        rawProposal: raw,
        proposalDigest,
        normalizedIntent: normalized.intent,
        normalizedIntentDigest: normalized.digest,
        charterId: charter.charterId,
        charterVersion: charter.version,
        charterDigest: charter.digest,
        submittedBy: principal.principalId,
        actorId: schema.proposal?.actorId ?? (typeof parsedObject?.actorId === 'string' ? parsedObject.actorId : null),
        proposal: schema.proposal ?? null,
        governance: null,
        nqcAuthorization: null,
        authorizationRequired: null,
        authorizationReasons: [],
        authorization: null,
        approvalId: null,
        approvalDigest: null,
        approvalInvalidated: null,
        rejection: null,
        quarantineId: null,
        execution: null,
        verificationEventIds: [],
        lifecycleEvents: [],
      }
      baseFields.lifecycleEvents.push({ at, event: 'proposed', status: 'PROPOSED' })

      if (!schema.ok || schema.proposal === undefined) {
        const reason = `schema-invalid: ${schema.reason ?? 'proposal shape is invalid'}`
        const quarantine = await this.buildQuarantineWrite(
          scope,
          proposalId,
          raw,
          proposalDigest,
          normalized.digest,
          baseFields.actorId,
          charter,
          'schema-invalid',
          ['schema'],
          at,
        )
        const intentWrite = await this.buildIntentRefusalWrite(
          scope,
          baseFields,
          normalized.digest,
          normalized.intent,
          'quarantined',
          reason,
          at,
        )
        baseFields.status = 'QUARANTINED'
        baseFields.quarantineId = quarantine.record.quarantineId
        baseFields.lifecycleEvents.push({ at, event: 'quarantined', status: 'QUARANTINED', detail: reason })
        const records = await this.executeGovernedWrite(scope, {
          actor: principal.principalId,
          action: 'submit-schema-invalid',
          writes: [quarantine.write, intentWrite, this.buildProposalRecord(baseFields)],
          commit: {
            event: 'proposal-quarantined',
            actor: principal.principalId,
            details: {
              proposalId,
              quarantineId: quarantine.record.quarantineId,
              reason: 'schema-invalid',
              proposalDigest,
              normalizedIntentDigest: normalized.digest,
            },
          },
        })
        return records[2]!
      }

      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'submit',
        writes: [this.buildProposalRecord(baseFields)],
        commit: {
          event: 'proposal-submitted',
          actor: principal.principalId,
          details: {
            proposalId,
            proposalDigest,
            normalizedIntentDigest: normalized.digest,
            charterVersion: charter.version,
            charterDigest: charter.digest,
          },
        },
      })
      return records[0]!
    })
  }

  // -------------------------------------------------------------------------
  // Phases B, C, D (and F for autonomous proposals)
  // -------------------------------------------------------------------------

  async evaluate(principal: VerifiedPrincipal, proposalId: string): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const loaded = await this.loadProposal(scope, proposalId)
      const at = scope.now().toISOString()
      const fields: ProposalFields = { ...loaded.fields }
      let approvalInvalidatedEvidence: GovernorAuditEventInput | undefined

      if (fields.status !== 'PROPOSED' && fields.status !== 'EVALUATED' && fields.status !== 'AWAITING_AUTHORIZATION') {
        await this.recordAuditOnlyEvidence(scope, {
          actor: principal.principalId,
          action: 'evaluate',
          purpose: 'evaluation-refused',
          event: 'evaluation-refused',
          details: { proposalId, status: fields.status, reason: 'status cannot be evaluated' },
        })
        return refuse('conflict', `Proposal ${proposalId} is ${fields.status}; it cannot be evaluated.`)
      }

      if (fields.approvalId !== null) {
        fields.approvalInvalidated = {
          approvalId: fields.approvalId,
          at,
          reason: 're-evaluation requested; the previous approval is invalidated',
        }
        fields.approvalId = null
        fields.approvalDigest = null
        approvalInvalidatedEvidence = {
          event: 'approval-invalidated',
          actor: principal.principalId,
          details: { proposalId, reason: fields.approvalInvalidated.reason },
        }
        fields.lifecycleEvents = [
          ...fields.lifecycleEvents,
          { at, event: 'approval-invalidated', status: fields.status, detail: fields.approvalInvalidated.reason },
        ]
      }

      const currentCharter = await this.requireCurrentCharter(scope)
      const sequence = (fields.governance?.sequence ?? 0) + 1
      const actorEntity =
        fields.actorId !== null && RECORD_ID_PATTERN.test(fields.actorId)
          ? await scope.get('entity', fields.actorId)
          : undefined
      const intentRegistry = await this.loadIntentRegistry(scope)
    const evaluation = evaluateGovernance({
      rawProposal: fields.rawProposal,
      proposalDigest: fields.proposalDigest,
      referencedCharter: { version: fields.charterVersion, digest: fields.charterDigest },
      currentCharter,
      actorEntity,
      intentRegistry,
      now: at,
      evaluationSequence: sequence,
    })
    fields.governance = evaluation

    const moveTo = (next: GovernorRecordStatus): void => {
      const allowed = GOVERNOR_TRANSITIONS[fields.status]
      if (!allowed.includes(next)) {
        refuse('conflict', `Governor transition ${fields.status} -> ${next} is not allowed.`)
      }
      fields.status = next
    }

    // Phase B outcome.
    moveTo('EVALUATED')
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      {
        at,
        event: 'evaluated',
        status: 'EVALUATED',
        detail: `governance ${evaluation.result}${evaluation.quarantineReason === undefined ? '' : ` (${evaluation.quarantineReason})`}`,
      },
    ]

    if (evaluation.disposition === 'QUARANTINE') {
      const reason = evaluation.quarantineReason ?? 'ambiguous'
      const quarantine = await this.buildQuarantineWrite(
        scope,
        fields.proposalId,
        fields.rawProposal,
        fields.proposalDigest,
        fields.normalizedIntentDigest,
        fields.actorId,
        currentCharter,
        reason,
        evaluation.violatedRules,
        at,
      )
      const intentWrite = await this.buildIntentRefusalWrite(
        scope,
        fields,
        fields.normalizedIntentDigest,
        fields.normalizedIntent,
        'quarantined',
        `${reason}${evaluation.violatedRules.length > 0 ? `: ${evaluation.violatedRules.join(', ')}` : ''}`,
        at,
      )
      moveTo('QUARANTINED')
      fields.quarantineId = quarantine.record.quarantineId
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'quarantined', status: 'QUARANTINED', detail: reason },
      ]
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'evaluate-quarantine',
        evidence: approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence],
        writes: [quarantine.write, intentWrite, this.buildProposalRecord(fields)],
        commit: {
          event: 'proposal-quarantined',
          actor: principal.principalId,
          details: {
            proposalId,
            quarantineId: quarantine.record.quarantineId,
            reason,
            violatedRules: evaluation.violatedRules,
            proposalDigest: fields.proposalDigest,
            normalizedIntentDigest: fields.normalizedIntentDigest,
          },
        },
      })
      return records[2]!
    }

    if (evaluation.disposition === 'REJECT') {
      return this.rejectAtEvaluation(
        scope,
        fields,
        principal,
        at,
        'governance',
        evaluation.violatedRules.join(', ') || 'governance ineligible',
        approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence],
      )
    }

    // Phase C: NQC authorization through the existing kernel authorizer.
    const proposal = fields.proposal!
    const request: AuthorizationRequest = {
      tenantId: this.identity.tenantId,
      decisionId: proposal.id,
      actorId: proposal.actorId,
      capabilityId: proposal.capabilityId,
      policyIds: [...proposal.policyIds],
      evidenceIds: [...proposal.evidenceIds],
      description: proposal.selectedAction.trim() === '' ? proposal.description : proposal.selectedAction,
    }
    const policies = await scope.list('policy')
    const snapshotVersion = policySnapshotVersion(policies.map((policy) => ({ id: policy.id, revision: policy.updatedAt })))
    const contentDigest = policyContentDigest(policies)
    const inputDigest = sha256Digest(
      canonicalJson({
        actorId: request.actorId,
        capabilityId: request.capabilityId,
        policyIds: request.policyIds,
        evidenceIds: request.evidenceIds,
        description: request.description,
      }),
    )
    const requestSummary: NqcAuthorizationEvidence['request'] = {
      actorId: request.actorId,
      capabilityId: request.capabilityId,
      policyIds: [...request.policyIds],
      evidenceIds: [...request.evidenceIds],
      description: request.description,
    }

    let outcome: AuthorizationOutcome | undefined
    let kernelError: string | undefined
    try {
      const rawOutcome = await this.authorizerFor(scope)(request)
      if (
        !isPlainObject(rawOutcome) ||
        typeof rawOutcome.authorized !== 'boolean' ||
        (rawOutcome.recommendation !== 'execute-autonomously' &&
          rawOutcome.recommendation !== 'request-approval' &&
          rawOutcome.recommendation !== 'reject') ||
        (rawOutcome.reasons !== undefined &&
          (!Array.isArray(rawOutcome.reasons) || rawOutcome.reasons.some((reason) => typeof reason !== 'string')))
      ) {
        kernelError = 'kernel returned a malformed authorization'
      } else {
        outcome = {
          authorized: rawOutcome.authorized,
          recommendation: rawOutcome.recommendation,
          reasons: rawOutcome.reasons === undefined ? [] : [...rawOutcome.reasons],
        }
      }
    } catch (error) {
      kernelError = `kernel authorization failed: ${describeError(error)}`
    }

    if (kernelError !== undefined || outcome === undefined) {
      const failureReasons = [kernelError ?? 'kernel authorization failed']
      const actionFingerprint = decisionActionFingerprint({
        decisionId: proposal.id,
        selectedAction: proposal.selectedAction,
        policySnapshotVersion: snapshotVersion,
        riskLevel: proposal.riskLevel,
        requiredApproval: true,
      })
      const evidence: NqcAuthorizationEvidence = {
        request: requestSummary,
        authorized: false,
        recommendation: 'reject',
        reasons: failureReasons,
        policySnapshotVersion: snapshotVersion,
        policyContentDigest: contentDigest,
        actionFingerprint,
        inputDigest,
        evaluatedAt: at,
        sequence,
        digest: nqcAuthorizationDigest({
          proposalDigest: fields.proposalDigest,
          charterVersion: fields.charterVersion,
          charterDigest: fields.charterDigest,
          request: requestSummary,
          authorized: false,
          recommendation: 'reject',
          reasons: failureReasons,
          policySnapshotVersion: snapshotVersion,
          policyContentDigest: contentDigest,
          actionFingerprint,
          inputDigest,
          evaluatedAt: at,
          sequence,
        }),
      }
      fields.nqcAuthorization = evidence
      return this.rejectAtEvaluation(
        scope,
        fields,
        principal,
        at,
        'kernel-failure',
        failureReasons.join('; '),
        [
          ...(approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence]),
          {
            event: 'kernel-authorization-failed',
            actor: principal.principalId,
            details: { proposalId, error: kernelError ?? 'kernel authorization failed' },
          },
        ],
      )
    }

    const charterReasons = this.charterApprovalReasons(currentCharter, proposal)
    const authorizationReasons = [
      ...(outcome.recommendation === 'request-approval' ? ['kernel recommendation request-approval'] : []),
      ...charterReasons,
    ]
    const authorizationRequired = outcome.recommendation === 'request-approval' || charterReasons.length > 0
    const actionFingerprint = decisionActionFingerprint({
      decisionId: proposal.id,
      selectedAction: proposal.selectedAction,
      policySnapshotVersion: snapshotVersion,
      riskLevel: proposal.riskLevel,
      requiredApproval: authorizationRequired,
    })
    const evidence: NqcAuthorizationEvidence = {
      request: requestSummary,
      authorized: outcome.authorized,
      recommendation: outcome.recommendation,
      reasons: [...(outcome.reasons ?? [])],
      policySnapshotVersion: snapshotVersion,
      policyContentDigest: contentDigest,
      actionFingerprint,
      inputDigest,
      evaluatedAt: at,
      sequence,
      digest: nqcAuthorizationDigest({
        proposalDigest: fields.proposalDigest,
        charterVersion: fields.charterVersion,
        charterDigest: fields.charterDigest,
        request: requestSummary,
        authorized: outcome.authorized,
        recommendation: outcome.recommendation,
        reasons: outcome.reasons ?? [],
        policySnapshotVersion: snapshotVersion,
        policyContentDigest: contentDigest,
        actionFingerprint,
        inputDigest,
        evaluatedAt: at,
        sequence,
      }),
    }
    fields.nqcAuthorization = evidence
    fields.authorizationRequired = authorizationRequired
    fields.authorizationReasons = authorizationReasons

    if (!outcome.authorized || outcome.recommendation === 'reject') {
      return this.rejectAtEvaluation(
        scope,
        fields,
        principal,
        at,
        'nqc-authorization',
        `kernel ${outcome.authorized ? 'recommendation' : 'did not authorize'} ${outcome.recommendation}${outcome.reasons?.length ? `: ${outcome.reasons.join('; ')}` : ''}`,
        approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence],
      )
    }

    // Phase D: required human authorization.
    if (authorizationRequired) {
      moveTo('AWAITING_AUTHORIZATION')
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'awaiting-authorization', status: 'AWAITING_AUTHORIZATION', detail: authorizationReasons.join('; ') },
      ]
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'evaluate-awaiting-authorization',
        evidence: approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence],
        writes: [this.buildProposalRecord(fields)],
        commit: {
          event: 'awaiting-authorization',
          actor: principal.principalId,
          details: { proposalId, reasons: authorizationReasons, governanceEvaluationDigest: evaluation.digest, nqcAuthorizationDigest: evidence.digest },
        },
      })
      return records[0]!
    }

    // Phase F for a proposal that needs no human approval.
    const revalidation = await this.checkRevalidation(scope, fields, currentCharter, proposal)
    if (revalidation.length > 0) {
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'evaluate-acceptance-deferred',
        evidence: approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence],
        writes: [this.buildProposalRecord(fields)],
        commit: {
          event: 'acceptance-deferred',
          actor: principal.principalId,
          details: { proposalId, reasons: revalidation },
        },
      })
      return records[0]!
    }
    moveTo('ACCEPTED')
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      { at, event: 'accepted', status: 'ACCEPTED', detail: 'autonomous: no human approval required' },
    ]
    const records = await this.executeGovernedWrite(scope, {
      actor: principal.principalId,
      action: 'evaluate-autonomous-accepted',
      evidence: approvalInvalidatedEvidence === undefined ? [] : [approvalInvalidatedEvidence],
      writes: [this.buildProposalRecord(fields)],
      commit: {
        event: 'proposal-accepted',
        actor: principal.principalId,
        details: {
          proposalId,
          mode: 'autonomous',
          proposalDigest: fields.proposalDigest,
          governanceEvaluationDigest: evaluation.digest,
          nqcAuthorizationDigest: evidence.digest,
        },
      },
    })
    return records[0]!
    })
  }

  // -------------------------------------------------------------------------
  // Phase E: bound human approval
  // -------------------------------------------------------------------------

  async approve(principal: VerifiedPrincipal, proposalId: string, input: ApprovalInput): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const loaded = await this.loadProposal(scope, proposalId)
      const at = scope.now().toISOString()
      const fields: ProposalFields = { ...loaded.fields }

      const refuseApproval = async (code: Parameters<typeof refuse>[0], message: string, reason: string): Promise<never> => {
        await this.recordAuditOnlyEvidence(scope, {
          actor: principal.principalId,
          action: 'approve',
          purpose: 'approval-refused',
          event: 'approval-refused',
          details: { proposalId, code, reason },
        })
        return refuse(code, message)
      }

      if (!principal.human) {
        return refuseApproval('unauthorized', 'An approval requires a verified human principal.', 'non-human approver')
      }
      if (fields.status !== 'AWAITING_AUTHORIZATION') {
        return refuseApproval('conflict', `Proposal ${proposalId} is ${fields.status}; only a proposal awaiting authorization can be approved.`, `status is ${fields.status}`)
      }
      const currentCharter = await this.requireCurrentCharter(scope)
      if (principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
        return refuseApproval('unauthorized', `Principal ${principal.principalId} is not the bound authority.`, 'not the bound authority')
      }
      if (this.identity.soleOperatorId !== this.identity.authorityPrincipalId) {
        return refuseApproval('unauthorized', 'Configuration mismatch: the sole-operator setting does not match the bound authority.', 'sole-operator configuration mismatch')
      }
      if (currentCharter.version !== fields.charterVersion || currentCharter.digest !== fields.charterDigest) {
        return refuseApproval('conflict', 'The charter changed after this proposal was evaluated; re-evaluate it against the current charter.', 'charter changed')
      }
      if (!isPlainObject(input)) {
        return refuseApproval('invalid-input', 'Approval input must carry the bound proposal, charter, governance, and authorization digests.', 'approval input missing')
      }
      const expected = {
        proposalDigest: fields.proposalDigest,
        charterId: fields.charterId,
        charterVersion: fields.charterVersion,
        charterDigest: fields.charterDigest,
        governanceEvaluationDigest: fields.governance?.digest ?? '',
        nqcAuthorizationDigest: fields.nqcAuthorization?.digest ?? '',
      }
      for (const key of Object.keys(expected) as Array<keyof typeof expected>) {
        if (input[key] !== expected[key]) {
          return refuseApproval(
            'conflict',
            `Approval refused: ${key} does not match the evaluated proposal.`,
            `bound ${key} mismatch`,
          )
        }
      }

      const justification = typeof input.justification === 'string' ? input.justification.trim() : ''
      const proposal = fields.proposal!
      const separation = checkSeparationOfDuties({
        approverId: principal.principalId,
        requestedBy: fields.submittedBy,
        proposedBy: proposal.actorId,
        actorId: proposal.actorId,
        soleOperatorId: this.identity.soleOperatorId,
        justification,
      })
      if (!separation.allowed) {
        const conflicts = separation.conflicts.length > 0
        return refuseApproval(
          conflicts ? 'separation-of-duties' : 'invalid-input',
          `Approval refused by separation of duties: ${separation.reasons.join(' ')}`,
          separation.reasons.join(' '),
        )
      }
      const soleOperatorOverride = separation.soleOperatorOverride

      const approvalCount = (await scope.list('governor-approval')).length
      const approvalId = `approval-${fields.proposalDigest.slice('sha256:'.length, 'sha256:'.length + 12)}-${approvalCount + 1}`
      const binding: GovernorApprovalBinding = {
        proposalId,
        proposalDigest: fields.proposalDigest,
        charterId: fields.charterId,
        charterVersion: fields.charterVersion,
        charterDigest: fields.charterDigest,
        governanceEvaluationDigest: expected.governanceEvaluationDigest,
        nqcAuthorizationDigest: expected.nqcAuthorizationDigest,
        approverId: principal.principalId,
        justification,
        soleOperatorOverride,
        timestamp: at,
      }
      const approvalDigest = approvalDigestOf(binding)
      const approval: ApprovalFields = {
        kind: 'governor-approval',
        approvalId,
        approvalDigest,
        status: 'valid',
        ...binding,
      }

      fields.authorization = { ...binding, approvalId, approvalDigest }
      fields.approvalId = approvalId
      fields.approvalDigest = approvalDigest
      fields.approvalInvalidated = null
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'approval-recorded', status: fields.status, detail: approvalId },
      ]

      const approvalWrite: NewOntologyRecord = {
        id: assertId(approvalId, 'approval id'),
        type: 'governor-approval',
        fields: { ...approval } as unknown as Record<string, unknown>,
      }
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'approve',
        writes: [approvalWrite, this.buildProposalRecord(fields)],
        commit: {
          event: 'approval-recorded',
          actor: principal.principalId,
          details: {
            proposalId,
            approvalId,
            approvalDigest,
            approverId: principal.principalId,
            soleOperatorOverride,
            conflicts: separation.conflicts,
            justification,
          },
        },
      })
      return records[1]!
    })
  }

  // -------------------------------------------------------------------------
  // Phase F: final acceptance with revalidation (spec Sections 3.2, 9.1, 10.2)
  // -------------------------------------------------------------------------

  async accept(principal: VerifiedPrincipal, proposalId: string): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const loaded = await this.loadProposal(scope, proposalId)
      const at = scope.now().toISOString()
      const fields: ProposalFields = { ...loaded.fields }

      const refuseAcceptance = async (code: Parameters<typeof refuse>[0], message: string, reason: string): Promise<never> => {
        await this.recordAuditOnlyEvidence(scope, {
          actor: principal.principalId,
          action: 'accept',
          purpose: 'acceptance-refused',
          event: 'acceptance-refused',
          details: { proposalId, code, reason },
        })
        return refuse(code, message)
      }

      if (fields.status !== 'AWAITING_AUTHORIZATION') {
        return refuseAcceptance('conflict', `Proposal ${proposalId} is ${fields.status}; only a proposal awaiting authorization can be accepted.`, `status is ${fields.status}`)
      }
      const currentCharter = await this.requireCurrentCharter(scope)
      if (!principal.human || principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
        return refuseAcceptance('unauthorized', 'Final acceptance requires the verified bound human authority.', 'not the bound human authority')
      }
      if (fields.approvalId === null || fields.approvalDigest === null || fields.approvalInvalidated !== null) {
        return refuseAcceptance('conflict', `Proposal ${proposalId} has no valid approval to accept.`, 'no valid approval')
      }
      const boundApprovalId = fields.approvalId as string
      const approvalRecord = await scope.get('governor-approval', assertId(boundApprovalId, 'approval id'))
      if (approvalRecord === undefined) {
        return this.invalidateAndReturn(scope, fields, principal.principalId, at, 'approval record is missing')
      }
      const approval = approvalRecord.fields as unknown as ApprovalFields
      const bindingKeys: Array<keyof GovernorApprovalBinding> = [
        'proposalId',
        'proposalDigest',
        'charterId',
        'charterVersion',
        'charterDigest',
        'governanceEvaluationDigest',
        'nqcAuthorizationDigest',
        'approverId',
        'justification',
        'soleOperatorOverride',
        'timestamp',
      ]
      const rebound: Record<string, unknown> = {}
      for (const key of bindingKeys) rebound[key] = (approval as unknown as Record<string, unknown>)[key]
      const recomputedApprovalDigest = approvalDigestOf(rebound as unknown as GovernorApprovalBinding)
      const mismatches: string[] = []
      if (recomputedApprovalDigest !== approval.approvalDigest || recomputedApprovalDigest !== fields.approvalDigest) {
        mismatches.push('approval digest does not match its bound fields')
      }
      if (approval.approvalId !== fields.approvalId || approval.proposalId !== proposalId) {
        mismatches.push('approval is bound to a different proposal')
      }
      if (approval.approverId !== principal.principalId || approval.approverId !== currentCharter.authorityPrincipalId) {
        mismatches.push('approval approver is not the bound human authority')
      }
      if (
        approval.proposalDigest !== fields.proposalDigest ||
        approval.charterId !== fields.charterId ||
        approval.charterVersion !== fields.charterVersion ||
        approval.charterDigest !== fields.charterDigest ||
        approval.governanceEvaluationDigest !== (fields.governance?.digest ?? '') ||
        approval.nqcAuthorizationDigest !== (fields.nqcAuthorization?.digest ?? '')
      ) {
        mismatches.push('approval is bound to different proposal, charter, governance evaluation, or authorization evidence')
      }
      const revalidation = await this.checkRevalidation(scope, fields, currentCharter, fields.proposal)
      mismatches.push(...revalidation)

      if (mismatches.length > 0) {
        return this.invalidateAndReturn(scope, fields, principal.principalId, at, mismatches.join('; '))
      }

      const previous = fields.status
      if (!GOVERNOR_TRANSITIONS[previous].includes('ACCEPTED')) {
        return refuse('conflict', `Governor transition ${previous} -> ACCEPTED is not allowed.`)
      }
      fields.status = 'ACCEPTED'
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        {
          at,
          event: 'accepted',
          status: 'ACCEPTED',
          detail: `human-authorized: approval ${fields.approvalId}`,
        },
      ]
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'accept',
        writes: [this.buildProposalRecord(fields)],
        commit: {
          event: 'proposal-accepted',
          actor: principal.principalId,
          details: {
            proposalId,
            mode: 'human-authorized',
            approvalId: fields.approvalId,
            approvalDigest: fields.approvalDigest,
            proposalDigest: fields.proposalDigest,
            governanceEvaluationDigest: fields.governance?.digest,
            nqcAuthorizationDigest: fields.nqcAuthorization?.digest,
          },
        },
      })
      return records[0]!
    })
  }

  // -------------------------------------------------------------------------
  // Human refusal and quarantine resolution (spec Sections 3.2 phase E, 6)
  // -------------------------------------------------------------------------

  async reject(principal: VerifiedPrincipal, proposalId: string, reason: unknown): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const loaded = await this.loadProposal(scope, proposalId)
      const at = scope.now().toISOString()
      const fields: ProposalFields = { ...loaded.fields }
      const currentCharter = await this.requireCurrentCharter(scope)
      if (!principal.human || principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
        await this.recordAuditOnlyEvidence(scope, {
          actor: principal.principalId,
          action: 'reject',
          purpose: 'rejection-refused',
          event: 'rejection-refused',
          details: { proposalId, reason: 'not the bound human authority' },
        })
        return refuse('unauthorized', 'A human refusal requires the verified bound human authority.')
      }
      if (typeof reason !== 'string' || reason.trim() === '') return refuse('invalid-input', 'A refusal reason is required.')
      if (fields.status !== 'PROPOSED' && fields.status !== 'EVALUATED' && fields.status !== 'AWAITING_AUTHORIZATION') {
        return refuse('conflict', `Proposal ${proposalId} is ${fields.status}; it cannot be refused.`)
      }
      const previous = fields.status
      if (!GOVERNOR_TRANSITIONS[previous].includes('REJECTED')) {
        return refuse('conflict', `Governor transition ${previous} -> REJECTED is not allowed.`)
      }
      fields.status = 'REJECTED'
      fields.rejection = { at, rejectedBy: principal.principalId, stage: 'human-refusal', reason: reason.trim() }
      if (fields.approvalId !== null) {
        fields.approvalInvalidated = { approvalId: fields.approvalId, at, reason: 'human refusal' }
        fields.approvalId = null
        fields.approvalDigest = null
      }
      const intentWrite = await this.buildIntentRefusalWrite(
        scope,
        fields,
        fields.normalizedIntentDigest,
        fields.normalizedIntent,
        'rejected',
        reason.trim(),
        at,
      )
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'rejected', status: 'REJECTED', detail: reason.trim() },
      ]
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'reject',
        writes: [intentWrite, this.buildProposalRecord(fields)],
        commit: {
          event: 'proposal-rejected',
          actor: principal.principalId,
          details: { proposalId, stage: 'human-refusal', reason: reason.trim() },
        },
      })
      return records[1]!
    })
  }

  async resolveQuarantine(
    principal: VerifiedPrincipal,
    quarantineId: string,
    resolution: { decision: 'accepted' | 'rejected'; reason: string },
  ): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    return this.port.withOperationScope(async (scope) => {
      this.assertAuditValid(scope)
      const currentCharter = await this.requireCurrentCharter(scope)
      if (!principal.human || principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
        return refuse('unauthorized', 'Only the verified bound human authority may resolve a quarantine.')
      }
      if (!isPlainObject(resolution) || (resolution.decision !== 'accepted' && resolution.decision !== 'rejected')) {
        return refuse('invalid-input', 'A quarantine resolution decision must be accepted or rejected.')
      }
      if (typeof resolution.reason !== 'string' || resolution.reason.trim() === '') {
        return refuse('invalid-input', 'A quarantine resolution reason is required.')
      }
      const id = assertId(quarantineId, 'quarantine id')
      const record = await scope.get('quarantine', id)
      if (record === undefined) return refuse('unknown-record', `Quarantine record ${id} is not in the governor tenant.`)
      const fields: QuarantineFields = { ...(record.fields as unknown as QuarantineFields) }
      if (fields.status !== 'open') return refuse('conflict', `Quarantine record ${id} is already ${fields.status}.`)
      const at = scope.now().toISOString()
      fields.status = resolution.decision === 'accepted' ? 'resolved-accepted' : 'resolved-rejected'
      fields.resolution = { actor: principal.principalId, reason: resolution.reason.trim(), timestamp: at }

      const intentId = intentRecordId(fields.normalizedIntentDigest)
      const intentRecord = await scope.get('intent-refusal', intentId)
      const writes: NewOntologyRecord[] = []
      if (intentRecord !== undefined) {
        writes.push({
          id: intentId,
          type: 'intent-refusal',
          fields: {
            ...intentRecord.fields,
            status: fields.status,
          },
        })
      }
      writes.push({
        id,
        type: 'quarantine',
        fields: { ...fields } as unknown as Record<string, unknown>,
      })
      const records = await this.executeGovernedWrite(scope, {
        actor: principal.principalId,
        action: 'resolve-quarantine',
        writes,
        commit: {
          event: 'quarantine-resolved',
          actor: principal.principalId,
          details: {
            quarantineId: id,
            proposalId: fields.proposalId,
            decision: resolution.decision,
            reason: resolution.reason.trim(),
          },
        },
      })
      return records.at(-1)!
    })
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private async executeGovernedWrite(
    scope: GovernorOperationScope,
    options: {
      actor: string
      action: string
      writes: NewOntologyRecord[]
      evidence?: GovernorAuditEventInput[]
      commit: BusinessEventInput
    },
  ): Promise<OntologyRecord[]> {
    const attempt = await scope.beginAttempt({
      actor: options.actor,
      action: options.action,
      plannedWrites: options.writes.map((write) => ({ type: write.type, id: write.id, fields: write.fields })),
    })
    for (const evidence of options.evidence ?? []) {
      scope.appendAuditEvidence(evidence)
    }
    const records: OntologyRecord[] = []
    for (const [index, write] of options.writes.entries()) {
      records.push(await scope.writeRecord(attempt.attemptId, index, write))
    }
    await scope.recordWritesApplied(attempt.attemptId)
    await scope.recordBusinessCommit(attempt.attemptId, options.commit)
    await scope.completeAttempt(attempt.attemptId)
    return records
  }

  private async recordAuditOnlyEvidence(
    scope: GovernorOperationScope,
    options: {
      actor: string
      action: string
      purpose: string
      event: string
      details: Record<string, unknown>
    },
  ): Promise<void> {
    const attempt = await scope.beginAuditOnlyAttempt({
      actor: options.actor,
      action: options.action,
      purpose: options.purpose,
    })
    try {
      scope.appendAuditEvidence({ event: options.event, actor: options.actor, details: options.details })
    } catch (error) {
      try {
        await scope.completeAuditOnlyAttempt(attempt.attemptId, {
          outcome: 'failed',
          sideEffect: 'audit-evidence-failed',
        })
      } catch {
        // The original evidence failure remains the reported error.
      }
      throw error
    }
    await scope.completeAuditOnlyAttempt(attempt.attemptId, {
      outcome: 'failed',
      sideEffect: 'audit-evidence-appended',
    })
  }

  private buildProposalRecord(fields: ProposalFields): NewOntologyRecord {
    return {
      id: assertId(fields.proposalId, 'proposal id'),
      type: 'governor-proposal',
      fields: { ...fields } as unknown as Record<string, unknown>,
    }
  }

  private async loadProposal(
    scope: GovernorOperationScope,
    proposalId: string,
  ): Promise<{ record: OntologyRecord; fields: ProposalFields }> {
    const id = assertId(proposalId, 'proposal id')
    const record = await scope.get('governor-proposal', id)
    if (record === undefined) refuse('unknown-record', `Proposal ${id} is not in the governor tenant.`)
    return { record, fields: record.fields as unknown as ProposalFields }
  }

  private async loadIntentRegistry(scope: GovernorOperationScope): Promise<Map<string, IntentRegistryEntry>> {
    const records = await scope.list('intent-refusal')
    const map = new Map<string, IntentRegistryEntry>()
    for (const record of records) {
      const digest = record.fields.intentDigest
      const status = record.fields.status
      const originalProposalId = record.fields.originalProposalId
      if (typeof digest === 'string' && typeof status === 'string' && typeof originalProposalId === 'string') {
        map.set(digest, { digest, status, originalProposalId })
      }
    }
    return map
  }

  private async buildIntentRefusalWrite(
    scope: GovernorOperationScope,
    fields: ProposalFields,
    digest: string,
    intent: NormalizedIntent,
    classification: 'quarantined' | 'rejected',
    reason: string,
    at: string,
  ): Promise<NewOntologyRecord> {
    const id = intentRecordId(digest)
    const existing = await scope.get('intent-refusal', id)
    if (existing !== undefined) {
      const previous = existing.fields as unknown as IntentRefusalFields
      const proposalIds = previous.proposalIds.includes(fields.proposalId)
        ? previous.proposalIds
        : [...previous.proposalIds, fields.proposalId]
      return {
        id,
        type: 'intent-refusal',
        fields: {
          ...existing.fields,
          proposalIds,
          status: 'blocked',
        },
      }
    }
    const record: IntentRefusalFields = {
      kind: 'intent-refusal',
      intentDigest: digest,
      normalizedIntent: intent,
      status: 'blocked',
      originalProposalId: fields.proposalId,
      proposalIds: [fields.proposalId],
      classification,
      createdAt: at,
      reason,
    }
    return {
      id,
      type: 'intent-refusal',
      fields: { ...record } as unknown as Record<string, unknown>,
    }
  }

  private async buildQuarantineWrite(
    scope: GovernorOperationScope,
    proposalId: string,
    rawProposal: string,
    proposalDigest: string,
    normalizedIntentDigest: string,
    actorIdentity: string | null,
    charter: CharterVersion,
    classificationReason: string,
    violatedRuleIds: readonly string[],
    at: string,
  ): Promise<{ record: QuarantineFields; write: NewOntologyRecord }> {
    const existing = await scope.list('quarantine')
    const digestHex = proposalDigest.startsWith('sha256:') ? proposalDigest.slice('sha256:'.length) : proposalDigest
    const quarantineId = `quarantine-${digestHex.slice(0, 16)}-${existing.length + 1}`
    const record: QuarantineFields = {
      kind: 'quarantine',
      quarantineId,
      proposalId,
      originalProposal: rawProposal,
      proposalDigest,
      normalizedIntentDigest,
      actorIdentity,
      charterVersion: charter.version,
      charterDigest: charter.digest,
      classificationReason,
      violatedRuleIds: [...violatedRuleIds],
      timestamp: at,
      status: 'open',
      resolution: null,
      lifecycleRecordId: proposalId,
    }
    return {
      record,
      write: {
        id: quarantineId,
        type: 'quarantine',
        fields: { ...record } as unknown as Record<string, unknown>,
      },
    }
  }

  private charterApprovalReasons(charter: CharterVersion, proposal: GovernorProposal): string[] {
    const reasons: string[] = []
    const requirements = charter.authorizationRequirements
    if (requirements.requireApprovalAlways) reasons.push('charter requires human approval for every proposal')
    const category = (() => {
      const first = proposal.operation.toLowerCase().replace(/[\s_\-./]+/g, ' ').trim().split(/\s+/)[0] ?? ''
      const synonyms: Record<string, string> = {
        add: 'create', create: 'create', insert: 'create', register: 'create', new: 'create',
        modify: 'update', change: 'update', update: 'update', edit: 'update', alter: 'update', amend: 'update', promote: 'update', set: 'update', replace: 'update',
        remove: 'delete', delete: 'delete', erase: 'delete', drop: 'delete', destroy: 'delete', purge: 'delete',
        read: 'read', get: 'read', inspect: 'read', view: 'read', list: 'read', fetch: 'read', query: 'read',
        publish: 'publish', release: 'publish',
      }
      return synonyms[first] ?? first
    })()
    if (
      requirements.requireApprovalForOperations.some(
        (operation) => operation === '*' || operation === proposal.operation || operation === category,
      )
    ) {
      reasons.push(`charter requires human approval for operation ${proposal.operation}`)
    }
    if (
      requirements.requireApprovalForRiskLevelAtLeast !== null &&
      proposal.riskLevel >= requirements.requireApprovalForRiskLevelAtLeast
    ) {
      reasons.push(`charter risk rule requires human approval at risk level ${proposal.riskLevel}`)
    }
    return reasons
  }

  /**
   * Recompute all bound digests and the live policy snapshot/content digest
   * (spec Sections 9.1 and 10.2). Used at acceptance; Gate 3 reuses it before
   * execution. Returns a list of mismatches; empty means all checks passed.
   */
  async checkRevalidation(
    scope: GovernorOperationScope,
    fields: ProposalFields,
    currentCharter: CharterVersion,
    proposal: GovernorProposal | null,
  ): Promise<string[]> {
    const mismatches: string[] = []
    if (sha256Digest(fields.rawProposal) !== fields.proposalDigest) {
      mismatches.push('stored proposal bytes do not match the proposal digest')
    }
    if (currentCharter.version !== fields.charterVersion || currentCharter.digest !== fields.charterDigest) {
      mismatches.push('current charter does not match the charter the proposal was evaluated against')
    }
    const governance = fields.governance
    if (governance === null) {
      mismatches.push('no governance evaluation is recorded')
    } else {
      const recomputed = governanceEvaluationDigest({
        proposalDigest: fields.proposalDigest,
        charterVersion: fields.charterVersion,
        charterDigest: fields.charterDigest,
        sequence: governance.sequence,
        evaluatedAt: governance.evaluatedAt,
        result: governance.result,
        disposition: governance.disposition,
        ...(governance.quarantineReason === undefined ? {} : { quarantineReason: governance.quarantineReason }),
        violatedRules: governance.violatedRules,
        checks: governance.checks,
      })
      if (recomputed !== governance.digest) mismatches.push('governance evaluation digest does not match its recorded result')
    }
    const nqc = fields.nqcAuthorization
    if (nqc === null) {
      mismatches.push('no NQC authorization evidence is recorded')
    } else {
      const recomputed = nqcAuthorizationDigest({
        proposalDigest: fields.proposalDigest,
        charterVersion: fields.charterVersion,
        charterDigest: fields.charterDigest,
        request: nqc.request,
        authorized: nqc.authorized,
        recommendation: nqc.recommendation,
        reasons: nqc.reasons,
        policySnapshotVersion: nqc.policySnapshotVersion,
        policyContentDigest: nqc.policyContentDigest,
        actionFingerprint: nqc.actionFingerprint,
        inputDigest: nqc.inputDigest,
        evaluatedAt: nqc.evaluatedAt,
        sequence: nqc.sequence,
      })
      if (recomputed !== nqc.digest) mismatches.push('NQC authorization evidence digest does not match its recorded evidence')
      const policies = await scope.list('policy')
      const liveSnapshot = policySnapshotVersion(policies.map((policy) => ({ id: policy.id, revision: policy.updatedAt })))
      const liveContent = policyContentDigest(policies)
      if (liveSnapshot !== nqc.policySnapshotVersion) mismatches.push('live policy snapshot changed since authorization')
      if (liveContent !== nqc.policyContentDigest) mismatches.push('live policy content digest changed since authorization')
      if (proposal !== null) {
        const expectedFingerprint = decisionActionFingerprint({
          decisionId: proposal.id,
          selectedAction: proposal.selectedAction,
          policySnapshotVersion: nqc.policySnapshotVersion,
          riskLevel: proposal.riskLevel,
          requiredApproval: fields.authorizationRequired === true,
        })
        if (expectedFingerprint !== nqc.actionFingerprint) mismatches.push('action fingerprint does not cover the recorded proposal')
      }
    }
    return mismatches
  }

  private async invalidateAndReturn(
    scope: GovernorOperationScope,
    fields: ProposalFields,
    actor: string,
    at: string,
    reason: string,
  ): Promise<OntologyRecord> {
    const previousStatus = fields.status
    fields.approvalInvalidated = { approvalId: fields.approvalId, at, reason }
    fields.approvalId = null
    fields.approvalDigest = null
    if (previousStatus === 'AWAITING_AUTHORIZATION') {
      fields.status = 'EVALUATED'
    }
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      { at, event: 'approval-invalidated', status: fields.status, detail: reason },
      ...(previousStatus === 'AWAITING_AUTHORIZATION'
        ? [{ at, event: 'reevaluation-required', status: fields.status, detail: 'approval invalidated; return to phases B and C' }]
        : []),
    ]
    const records = await this.executeGovernedWrite(scope, {
      actor,
      action: 'accept-approval-invalidation',
      writes: [this.buildProposalRecord(fields)],
      commit: {
        event: 'approval-invalidated',
        actor,
        details: { proposalId: fields.proposalId, approvalId: fields.approvalInvalidated.approvalId, reason },
      },
    })
    return records[0]!
  }

  private async rejectAtEvaluation(
    scope: GovernorOperationScope,
    fields: ProposalFields,
    principal: VerifiedPrincipal,
    at: string,
    stage: string,
    reason: string,
    evidence: GovernorAuditEventInput[],
  ): Promise<OntologyRecord> {
    if (!GOVERNOR_TRANSITIONS[fields.status].includes('REJECTED')) {
      refuse('conflict', `Governor transition ${fields.status} -> REJECTED is not allowed.`)
    }
    fields.status = 'REJECTED'
    fields.rejection = { at, rejectedBy: GOVERNOR_PRINCIPALS.lifecycle, stage, reason }
    const intentWrite = await this.buildIntentRefusalWrite(
      scope,
      fields,
      fields.normalizedIntentDigest,
      fields.normalizedIntent,
      'rejected',
      reason,
      at,
    )
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      { at, event: 'rejected', status: 'REJECTED', detail: `${stage}: ${reason}` },
    ]
    const records = await this.executeGovernedWrite(scope, {
      actor: principal.principalId,
      action: 'evaluate-reject',
      evidence,
      writes: [intentWrite, this.buildProposalRecord(fields)],
      commit: {
        event: 'proposal-rejected',
        actor: principal.principalId,
        details: { proposalId: fields.proposalId, stage, reason },
      },
    })
    return records[1]!
  }
}

/** Type guard used by tests to assert a refusal code. */
export function isGovernorRefusal(error: unknown): error is QuicksilverRefusal {
  return error instanceof Error && error.name === 'QuicksilverRefusal'
}
