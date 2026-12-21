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
  DecisionLifecycle,
  decisionActionFingerprint,
  type AuthorizationOutcome,
  type AuthorizationRequest,
  type AuthorizeFn,
} from '../engine/decisionLifecycle.ts'
import { createKernelAuthorizer } from '../host/kernel-authorize.ts'
import { checkSeparationOfDuties } from '../../packages/kernel/src/identity/separation.ts'
import { assertId, type OntologyRepository } from '../repository/index.ts'
import { RECORD_ID_PATTERN, type OntologyRecord, type TenantScope } from '../utils/types.ts'
import {
  canonicalJson,
  intentRecordId,
  normalizedIntentFromSource,
  policyContentDigest,
  policySnapshotVersion,
  sha256Digest,
  type NormalizedIntent,
} from './canonical.ts'
import { GovernorAuditLog } from './audit.ts'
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
  repository: OntologyRepository
  /** Path of the append-only governor audit log. The `.head` checkpoint sits beside it. */
  auditPath: string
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
  private readonly repository: OntologyRepository
  private readonly identity: GovernorIdentity
  private readonly audit: GovernorAuditLog
  private readonly authorize: AuthorizeFn
  private readonly scope: TenantScope
  private readonly charterContext: CharterContext
  private readonly provenance: DecisionLifecycle

  constructor(options: GovernorOptions) {
    if (!isPlainObject(options) || options.repository === undefined) {
      refuse('invalid-input', 'Governor options require a repository.')
    }
    this.repository = options.repository
    this.identity = normalizeIdentity(options.identity)
    this.scope = { tenantId: this.identity.tenantId, principalId: GOVERNOR_PRINCIPALS.lifecycle }
    this.audit = new GovernorAuditLog(options.auditPath, () => this.repository.now())
    this.authorize = options.authorize ?? createKernelAuthorizer({ repository: options.repository })
    this.charterContext = {
      repository: this.repository,
      audit: this.audit,
      identity: this.identity,
      scope: this.scope,
    }
    this.provenance = new DecisionLifecycle({ repository: this.repository, authorize: this.authorize })
  }

  identityConfig(): GovernorIdentity {
    return { ...this.identity }
  }

  /** The audit log port for inspection (verification is still enforced on every operation). */
  auditLog(): GovernorAuditLog {
    return this.audit
  }

  verifyAudit(): { valid: boolean; errors: string[] } {
    const verification = this.audit.verify()
    return { valid: verification.valid, errors: verification.errors }
  }

  auditEntries() {
    return this.audit.entries()
  }

  /** Store the governor process definition as provenance only (spec Section 8.1). */
  async ensureProcessDefinition(): Promise<OntologyRecord> {
    this.audit.verifyOrThrow()
    const existing = await this.provenance.processDefinition(this.scope, GOVERNOR_PROCESS.id)
    if (existing !== undefined) return existing
    const record = await this.provenance.defineProcess(this.scope, GOVERNOR_PROCESS)
    this.audit.append({
      event: 'process-definition-recorded',
      actor: GOVERNOR_PRINCIPALS.lifecycle,
      details: { definitionId: GOVERNOR_PROCESS.id, version: GOVERNOR_PROCESS.version, recordId: record.id },
    })
    return record
  }

  // -------------------------------------------------------------------------
  // Charter (spec Section 4)
  // -------------------------------------------------------------------------

  async bootstrapCharter(principal: VerifiedPrincipal, input: unknown, justification: unknown): Promise<CharterVersion> {
    return bootstrapCharter(this.charterContext, principal, input, justification)
  }

  async amendCharter(principal: VerifiedPrincipal, input: unknown, justification: unknown): Promise<CharterVersion> {
    return amendCharter(this.charterContext, principal, input, justification)
  }

  async currentCharter(): Promise<CharterVersion | undefined> {
    this.audit.verifyOrThrow()
    const loaded = await this.loadCharterOrRefuse()
    if (loaded.status === 'missing') return undefined
    return loaded.charter
  }

  private async loadCharterOrRefuse(): Promise<CharterLoadResult & { status: 'ok' } | { status: 'missing'; errors: string[] }> {
    const loaded = await loadCurrentCharter(this.charterContext)
    if (loaded.status === 'integrity-failure') {
      refuse('conflict', `The charter integrity check failed: ${loaded.errors.join(' ')}`)
    }
    return loaded as CharterLoadResult & { status: 'ok' } | { status: 'missing'; errors: string[] }
  }

  private async requireCurrentCharter(): Promise<CharterVersion> {
    const loaded = await this.loadCharterOrRefuse()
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
    this.audit.verifyOrThrow()
    const charter = await this.requireCurrentCharter()
    const at = this.repository.now().toISOString()
    const proposalDigest = sha256Digest(raw)
    const schema = validateProposalSchema(raw)
    const parsedObject = isPlainObject(schema.parsed) ? schema.parsed : undefined
    const normalized = normalizedIntentFromSource({
      operation: parsedObject?.operation,
      targetResource: parsedObject?.targetResource,
      scope: parsedObject?.scope,
    })

    const proposalId = schema.proposalId ?? `proposal-${proposalDigest.slice('sha256:'.length, 'sha256:'.length + 16)}`
    if (await this.repository.get(this.scope, 'governor-proposal', proposalId) !== undefined) {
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
      const quarantine = await this.createQuarantine(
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
      await this.registerIntentRefusal(baseFields, normalized.digest, normalized.intent, 'quarantined', reason, at)
      baseFields.status = 'QUARANTINED'
      baseFields.quarantineId = quarantine.quarantineId
      baseFields.lifecycleEvents.push({ at, event: 'quarantined', status: 'QUARANTINED', detail: reason })
      this.audit.append({
        event: 'proposal-quarantined',
        actor: principal.principalId,
        details: {
          proposalId,
          quarantineId: quarantine.quarantineId,
          reason: 'schema-invalid',
          proposalDigest,
          normalizedIntentDigest: normalized.digest,
        },
      })
      return this.putProposal(baseFields)
    }

    this.audit.append({
      event: 'proposal-submitted',
      actor: principal.principalId,
      details: {
        proposalId,
        proposalDigest,
        normalizedIntentDigest: normalized.digest,
        charterVersion: charter.version,
        charterDigest: charter.digest,
      },
    })
    return this.putProposal(baseFields)
  }

  // -------------------------------------------------------------------------
  // Phases B, C, D (and F for autonomous proposals)
  // -------------------------------------------------------------------------

  async evaluate(principal: VerifiedPrincipal, proposalId: string): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    this.audit.verifyOrThrow()
    const loaded = await this.loadProposal(proposalId)
    const at = this.repository.now().toISOString()
    const fields: ProposalFields = { ...loaded.fields }

    if (fields.status !== 'PROPOSED' && fields.status !== 'EVALUATED' && fields.status !== 'AWAITING_AUTHORIZATION') {
      this.audit.append({
        event: 'evaluation-refused',
        actor: principal.principalId,
        details: { proposalId, status: fields.status, reason: 'status cannot be evaluated' },
      })
      refuse('conflict', `Proposal ${proposalId} is ${fields.status}; it cannot be evaluated.`)
    }

    if (fields.approvalId !== null) {
      fields.approvalInvalidated = {
        approvalId: fields.approvalId,
        at,
        reason: 're-evaluation requested; the previous approval is invalidated',
      }
      fields.approvalId = null
      fields.approvalDigest = null
      this.audit.append({
        event: 'approval-invalidated',
        actor: principal.principalId,
        details: { proposalId, reason: fields.approvalInvalidated.reason },
      })
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'approval-invalidated', status: fields.status, detail: fields.approvalInvalidated.reason },
      ]
    }

    const currentCharter = await this.requireCurrentCharter()
    const sequence = (fields.governance?.sequence ?? 0) + 1
    const actorEntity =
      fields.actorId !== null && RECORD_ID_PATTERN.test(fields.actorId)
        ? await this.repository.get(this.scope, 'entity', fields.actorId)
        : undefined
    const intentRegistry = await this.loadIntentRegistry()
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
      const quarantine = await this.createQuarantine(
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
      await this.registerIntentRefusal(
        fields,
        fields.normalizedIntentDigest,
        fields.normalizedIntent,
        'quarantined',
        `${reason}${evaluation.violatedRules.length > 0 ? `: ${evaluation.violatedRules.join(', ')}` : ''}`,
        at,
      )
      moveTo('QUARANTINED')
      fields.quarantineId = quarantine.quarantineId
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'quarantined', status: 'QUARANTINED', detail: reason },
      ]
      this.audit.append({
        event: 'proposal-quarantined',
        actor: principal.principalId,
        details: {
          proposalId,
          quarantineId: quarantine.quarantineId,
          reason,
          violatedRules: evaluation.violatedRules,
          proposalDigest: fields.proposalDigest,
          normalizedIntentDigest: fields.normalizedIntentDigest,
        },
      })
      return this.putProposal(fields)
    }

    if (evaluation.disposition === 'REJECT') {
      return this.rejectAtEvaluation(fields, principal, at, 'governance', evaluation.violatedRules.join(', ') || 'governance ineligible')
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
    const policies = await this.repository.list(this.scope, 'policy')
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
      const rawOutcome = await this.authorize(request)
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
      this.audit.append({
        event: 'kernel-authorization-failed',
        actor: principal.principalId,
        details: { proposalId, error: kernelError ?? 'kernel authorization failed' },
      })
      return this.rejectAtEvaluation(fields, principal, at, 'kernel-failure', failureReasons.join('; '))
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
        fields,
        principal,
        at,
        'nqc-authorization',
        `kernel ${outcome.authorized ? 'recommendation' : 'did not authorize'} ${outcome.recommendation}${outcome.reasons?.length ? `: ${outcome.reasons.join('; ')}` : ''}`,
      )
    }

    // Phase D: required human authorization.
    if (authorizationRequired) {
      moveTo('AWAITING_AUTHORIZATION')
      fields.lifecycleEvents = [
        ...fields.lifecycleEvents,
        { at, event: 'awaiting-authorization', status: 'AWAITING_AUTHORIZATION', detail: authorizationReasons.join('; ') },
      ]
      this.audit.append({
        event: 'awaiting-authorization',
        actor: principal.principalId,
        details: { proposalId, reasons: authorizationReasons, governanceEvaluationDigest: evaluation.digest, nqcAuthorizationDigest: evidence.digest },
      })
      return this.putProposal(fields)
    }

    // Phase F for a proposal that needs no human approval.
    const revalidation = await this.checkRevalidation(fields, currentCharter, proposal)
    if (revalidation.length > 0) {
      this.audit.append({
        event: 'acceptance-deferred',
        actor: principal.principalId,
        details: { proposalId, reasons: revalidation },
      })
      return this.putProposal(fields)
    }
    moveTo('ACCEPTED')
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      { at, event: 'accepted', status: 'ACCEPTED', detail: 'autonomous: no human approval required' },
    ]
    this.audit.append({
      event: 'proposal-accepted',
      actor: principal.principalId,
      details: {
        proposalId,
        mode: 'autonomous',
        proposalDigest: fields.proposalDigest,
        governanceEvaluationDigest: evaluation.digest,
        nqcAuthorizationDigest: evidence.digest,
      },
    })
    return this.putProposal(fields)
  }

  // -------------------------------------------------------------------------
  // Phase E: bound human approval
  // -------------------------------------------------------------------------

  async approve(principal: VerifiedPrincipal, proposalId: string, input: ApprovalInput): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    this.audit.verifyOrThrow()
    const loaded = await this.loadProposal(proposalId)
    const at = this.repository.now().toISOString()
    const fields: ProposalFields = { ...loaded.fields }

    const refuseApproval = (code: Parameters<typeof refuse>[0], message: string, reason: string): never => {
      this.audit.append({
        event: 'approval-refused',
        actor: principal.principalId,
        details: { proposalId, code, reason },
      })
      return refuse(code, message)
    }

    if (!principal.human) {
      refuseApproval('unauthorized', 'An approval requires a verified human principal.', 'non-human approver')
    }
    if (fields.status !== 'AWAITING_AUTHORIZATION') {
      refuseApproval('conflict', `Proposal ${proposalId} is ${fields.status}; only a proposal awaiting authorization can be approved.`, `status is ${fields.status}`)
    }
    const currentCharter = await this.requireCurrentCharter()
    if (principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
      refuseApproval('unauthorized', `Principal ${principal.principalId} is not the bound authority.`, 'not the bound authority')
    }
    if (this.identity.soleOperatorId !== this.identity.authorityPrincipalId) {
      refuseApproval('unauthorized', 'Configuration mismatch: the sole-operator setting does not match the bound authority.', 'sole-operator configuration mismatch')
    }
    if (currentCharter.version !== fields.charterVersion || currentCharter.digest !== fields.charterDigest) {
      refuseApproval('conflict', 'The charter changed after this proposal was evaluated; re-evaluate it against the current charter.', 'charter changed')
    }
    if (!isPlainObject(input)) {
      refuseApproval('invalid-input', 'Approval input must carry the bound proposal, charter, governance, and authorization digests.', 'approval input missing')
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
        refuseApproval(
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
      refuseApproval(
        conflicts ? 'separation-of-duties' : 'invalid-input',
        `Approval refused by separation of duties: ${separation.reasons.join(' ')}`,
        separation.reasons.join(' '),
      )
    }
    const soleOperatorOverride = separation.soleOperatorOverride

    const approvalCount = (await this.repository.list(this.scope, 'governor-approval')).length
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

    this.audit.append({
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
    })
    await this.repository.put(this.scope, {
      id: assertId(approvalId, 'approval id'),
      type: 'governor-approval',
      fields: { ...approval } as unknown as Record<string, unknown>,
    })
    return this.putProposal(fields)
  }

  // -------------------------------------------------------------------------
  // Phase F: final acceptance with revalidation (spec Sections 3.2, 9.1, 10.2)
  // -------------------------------------------------------------------------

  async accept(principal: VerifiedPrincipal, proposalId: string): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    this.audit.verifyOrThrow()
    const loaded = await this.loadProposal(proposalId)
    const at = this.repository.now().toISOString()
    const fields: ProposalFields = { ...loaded.fields }

    const refuseAcceptance = (code: Parameters<typeof refuse>[0], message: string, reason: string): never => {
      this.audit.append({
        event: 'acceptance-refused',
        actor: principal.principalId,
        details: { proposalId, code, reason },
      })
      return refuse(code, message)
    }

    if (fields.status !== 'AWAITING_AUTHORIZATION') {
      refuseAcceptance('conflict', `Proposal ${proposalId} is ${fields.status}; only a proposal awaiting authorization can be accepted.`, `status is ${fields.status}`)
    }
    const currentCharter = await this.requireCurrentCharter()
    if (!principal.human || principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
      refuseAcceptance('unauthorized', 'Final acceptance requires the verified bound human authority.', 'not the bound human authority')
    }
    if (fields.approvalId === null || fields.approvalDigest === null || fields.approvalInvalidated !== null) {
      refuseAcceptance('conflict', `Proposal ${proposalId} has no valid approval to accept.`, 'no valid approval')
    }
    const boundApprovalId = fields.approvalId as string
    const approvalRecord = await this.repository.get(this.scope, 'governor-approval', assertId(boundApprovalId, 'approval id'))
    if (approvalRecord === undefined) {
      return this.invalidateAndReturn(fields, principal.principalId, at, 'approval record is missing')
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
    const revalidation = await this.checkRevalidation(fields, currentCharter, fields.proposal)
    mismatches.push(...revalidation)

    if (mismatches.length > 0) {
      return this.invalidateAndReturn(fields, principal.principalId, at, mismatches.join('; '))
    }

    const previous = fields.status
    if (!GOVERNOR_TRANSITIONS[previous].includes('ACCEPTED')) {
      refuse('conflict', `Governor transition ${previous} -> ACCEPTED is not allowed.`)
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
    this.audit.append({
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
    })
    return this.putProposal(fields)
  }

  // -------------------------------------------------------------------------
  // Human refusal and quarantine resolution (spec Sections 3.2 phase E, 6)
  // -------------------------------------------------------------------------

  async reject(principal: VerifiedPrincipal, proposalId: string, reason: unknown): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    this.audit.verifyOrThrow()
    const loaded = await this.loadProposal(proposalId)
    const at = this.repository.now().toISOString()
    const fields: ProposalFields = { ...loaded.fields }
    const currentCharter = await this.requireCurrentCharter()
    if (!principal.human || principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
      this.audit.append({
        event: 'rejection-refused',
        actor: principal.principalId,
        details: { proposalId, reason: 'not the bound human authority' },
      })
      refuse('unauthorized', 'A human refusal requires the verified bound human authority.')
    }
    if (typeof reason !== 'string' || reason.trim() === '') refuse('invalid-input', 'A refusal reason is required.')
    if (fields.status !== 'PROPOSED' && fields.status !== 'EVALUATED' && fields.status !== 'AWAITING_AUTHORIZATION') {
      refuse('conflict', `Proposal ${proposalId} is ${fields.status}; it cannot be refused.`)
    }
    const previous = fields.status
    if (!GOVERNOR_TRANSITIONS[previous].includes('REJECTED')) {
      refuse('conflict', `Governor transition ${previous} -> REJECTED is not allowed.`)
    }
    fields.status = 'REJECTED'
    fields.rejection = { at, rejectedBy: principal.principalId, stage: 'human-refusal', reason: reason.trim() }
    if (fields.approvalId !== null) {
      fields.approvalInvalidated = { approvalId: fields.approvalId, at, reason: 'human refusal' }
      fields.approvalId = null
      fields.approvalDigest = null
    }
    await this.registerIntentRefusal(fields, fields.normalizedIntentDigest, fields.normalizedIntent, 'rejected', reason.trim(), at)
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      { at, event: 'rejected', status: 'REJECTED', detail: reason.trim() },
    ]
    this.audit.append({
      event: 'proposal-rejected',
      actor: principal.principalId,
      details: { proposalId, stage: 'human-refusal', reason: reason.trim() },
    })
    return this.putProposal(fields)
  }

  async resolveQuarantine(
    principal: VerifiedPrincipal,
    quarantineId: string,
    resolution: { decision: 'accepted' | 'rejected'; reason: string },
  ): Promise<OntologyRecord> {
    assertVerifiedPrincipal(principal)
    this.audit.verifyOrThrow()
    const currentCharter = await this.requireCurrentCharter()
    if (!principal.human || principal.principalId !== currentCharter.authorityPrincipalId || principal.principalId !== this.identity.authorityPrincipalId) {
      refuse('unauthorized', 'Only the verified bound human authority may resolve a quarantine.')
    }
    if (!isPlainObject(resolution) || (resolution.decision !== 'accepted' && resolution.decision !== 'rejected')) {
      refuse('invalid-input', 'A quarantine resolution decision must be accepted or rejected.')
    }
    if (typeof resolution.reason !== 'string' || resolution.reason.trim() === '') {
      refuse('invalid-input', 'A quarantine resolution reason is required.')
    }
    const id = assertId(quarantineId, 'quarantine id')
    const record = await this.repository.get(this.scope, 'quarantine', id)
    if (record === undefined) refuse('unknown-record', `Quarantine record ${id} is not in the governor tenant.`)
    const fields: QuarantineFields = { ...(record.fields as unknown as QuarantineFields) }
    if (fields.status !== 'open') refuse('conflict', `Quarantine record ${id} is already ${fields.status}.`)
    const at = this.repository.now().toISOString()
    fields.status = resolution.decision === 'accepted' ? 'resolved-accepted' : 'resolved-rejected'
    fields.resolution = { actor: principal.principalId, reason: resolution.reason.trim(), timestamp: at }

    const intentId = intentRecordId(fields.normalizedIntentDigest)
    const intentRecord = await this.repository.get(this.scope, 'intent-refusal', intentId)
    if (intentRecord !== undefined) {
      await this.repository.put(this.scope, {
        id: intentId,
        type: 'intent-refusal',
        fields: {
          ...intentRecord.fields,
          status: fields.status,
        },
      })
    }
    this.audit.append({
      event: 'quarantine-resolved',
      actor: principal.principalId,
      details: {
        quarantineId: id,
        proposalId: fields.proposalId,
        decision: resolution.decision,
        reason: resolution.reason.trim(),
      },
    })
    return this.repository.put(this.scope, {
      id,
      type: 'quarantine',
      fields: { ...fields } as unknown as Record<string, unknown>,
    })
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private async loadProposal(proposalId: string): Promise<{ record: OntologyRecord; fields: ProposalFields }> {
    const id = assertId(proposalId, 'proposal id')
    const record = await this.repository.get(this.scope, 'governor-proposal', id)
    if (record === undefined) refuse('unknown-record', `Proposal ${id} is not in the governor tenant.`)
    return { record, fields: record.fields as unknown as ProposalFields }
  }

  private async putProposal(fields: ProposalFields): Promise<OntologyRecord> {
    return this.repository.put(this.scope, {
      id: assertId(fields.proposalId, 'proposal id'),
      type: 'governor-proposal',
      fields: { ...fields } as unknown as Record<string, unknown>,
    })
  }

  private async loadIntentRegistry(): Promise<Map<string, IntentRegistryEntry>> {
    const records = await this.repository.list(this.scope, 'intent-refusal')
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

  private async registerIntentRefusal(
    fields: ProposalFields,
    digest: string,
    intent: NormalizedIntent,
    classification: 'quarantined' | 'rejected',
    reason: string,
    at: string,
  ): Promise<void> {
    const id = intentRecordId(digest)
    const existing = await this.repository.get(this.scope, 'intent-refusal', id)
    if (existing !== undefined) {
      const previous = existing.fields as unknown as IntentRefusalFields
      const proposalIds = previous.proposalIds.includes(fields.proposalId)
        ? previous.proposalIds
        : [...previous.proposalIds, fields.proposalId]
      await this.repository.put(this.scope, {
        id,
        type: 'intent-refusal',
        fields: {
          ...existing.fields,
          proposalIds,
          status: 'blocked',
        },
      })
      return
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
    await this.repository.put(this.scope, {
      id,
      type: 'intent-refusal',
      fields: { ...record } as unknown as Record<string, unknown>,
    })
  }

  private async createQuarantine(
    proposalId: string,
    rawProposal: string,
    proposalDigest: string,
    normalizedIntentDigest: string,
    actorIdentity: string | null,
    charter: CharterVersion,
    classificationReason: string,
    violatedRuleIds: readonly string[],
    at: string,
  ): Promise<QuarantineFields> {
    const existing = await this.repository.list(this.scope, 'quarantine')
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
    await this.repository.put(this.scope, {
      id: quarantineId,
      type: 'quarantine',
      fields: { ...record } as unknown as Record<string, unknown>,
    })
    return record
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
      const policies = await this.repository.list(this.scope, 'policy')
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
    this.audit.append({
      event: 'approval-invalidated',
      actor,
      details: { proposalId: fields.proposalId, approvalId: fields.approvalInvalidated.approvalId, reason },
    })
    return this.putProposal(fields)
  }

  private async rejectAtEvaluation(
    fields: ProposalFields,
    principal: VerifiedPrincipal,
    at: string,
    stage: string,
    reason: string,
  ): Promise<OntologyRecord> {
    if (!GOVERNOR_TRANSITIONS[fields.status].includes('REJECTED')) {
      refuse('conflict', `Governor transition ${fields.status} -> REJECTED is not allowed.`)
    }
    fields.status = 'REJECTED'
    fields.rejection = { at, rejectedBy: GOVERNOR_PRINCIPALS.lifecycle, stage, reason }
    await this.registerIntentRefusal(fields, fields.normalizedIntentDigest, fields.normalizedIntent, 'rejected', reason, at)
    fields.lifecycleEvents = [
      ...fields.lifecycleEvents,
      { at, event: 'rejected', status: 'REJECTED', detail: `${stage}: ${reason}` },
    ]
    this.audit.append({
      event: 'proposal-rejected',
      actor: principal.principalId,
      details: { proposalId: fields.proposalId, stage, reason },
    })
    return this.putProposal(fields)
  }
}

/** Type guard used by tests to assert a refusal code. */
export function isGovernorRefusal(error: unknown): error is QuicksilverRefusal {
  return error instanceof Error && error.name === 'QuicksilverRefusal'
}
