/**
 * Decision lifecycle for the native Quicksilver backend.
 *
 * The module never authorizes anything itself. Approval requires BOTH:
 *  1. an injected kernel authorization that permits the action, and
 *  2. a verified human who did not propose or submit it.
 *
 * A missing, malformed or throwing authorization refuses. A refused approval
 * is written to the audit trail before the refusal is thrown, so the attempt
 * stays inspectable. Rollback is proposed only for an approved or executed
 * decision, only after an observed deviation, and only by a different human.
 */

import { createHash } from 'node:crypto'

import { isPlainObject, refuse } from '../utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '../utils/types.ts'
import { assertId, type OntologyRepository } from '../repository/index.ts'

export type DecisionKind = 'plan' | 'rollback'

export type DecisionStatus = 'proposed' | 'approved' | 'rejected' | 'executed' | 'failed' | 'rolled-back' | 'rollback-proposed'

export interface AuthorizationRequest {
  tenantId: string
  decisionId: string
  actorId: string
  capabilityId: string
  policyIds: string[]
  evidenceIds: string[]
  description: string
}

export interface AuthorizationOutcome {
  authorized: boolean
  recommendation: 'execute-autonomously' | 'request-approval' | 'reject'
  reasons?: string[]
}

/** The kernel port. The host injects its own `authorize()`; this module supplies none. */
export type AuthorizeFn = (request: AuthorizationRequest) => AuthorizationOutcome | Promise<AuthorizationOutcome>

export interface DecisionProposal {
  id: string
  title: string
  description?: string
  selectedAction?: string
  actorId: string
  capabilityId: string
  objectiveId?: string
  workflowId?: string
  policyIds?: string[]
  evidenceIds?: string[]
  kind?: DecisionKind
  riskLevel?: number
  requiredApproval?: boolean
  /** Checked policy content recorded with the decision; the snapshot version is derived from the policy revisions. */
  policyChecks?: unknown[]
  policyResolutions?: unknown[]
  processDefinitionId?: string
}

export interface Approval {
  approvedBy: string
  /** Must be true, set by the caller from a verified principal — never by a model. */
  human?: boolean
  justification?: string
  /**
   * True only when the host has configured this principal as the sole operator
   * of the tenant. It permits a self-approval, but only with a written
   * justification, which is stamped into the record as an override.
   */
  soleOperator?: boolean
  /** The exact action fingerprint the approver reviewed; a mismatch refuses the approval. */
  expectedFingerprint?: string
  /** The policy snapshot the approver reviewed; a mismatch refuses the approval. */
  expectedPolicySnapshotVersion?: string
}

export interface RollbackRequest {
  requestedBy: string
  human?: boolean
  reason: string
  deviation: { detected: boolean; evidenceId?: string }
}

export interface RejectionRequest {
  rejectedBy: string
  human?: boolean
  reason: string
}

export interface ExecutionRequest {
  executedBy: string
  human?: boolean
  /** The approval fingerprint the executor is acting under; a mismatch refuses execution. */
  expectedFingerprint?: string
  outcome?: 'succeeded' | 'failed'
  startedAt?: string
}

export interface ObservationRequest {
  observedBy: string
  human?: boolean
  note: string
  deviation?: boolean
}

export interface ResumptionRequest {
  resumedBy: string
  human?: boolean
}

export interface EvidenceRequest {
  requestedBy: string
  human?: boolean
  note: string
}

/** A structured decision process definition, stored as a native `workflow` record. */
export interface DecisionProcessDefinition {
  id: string
  name: string
  version: number
  states: string[]
  transitions: Array<{ id: string; from: string; to: string; actor: 'human' | 'system' }>
}

/**
 * The canonical decision lifecycle the native stores use.
 *
 * It lives here, beside the type and the validator, so the console and the
 * migration rehearsal write the same definition. `defineProcess` stores it in
 * the tenant's `workflow` store as a `decision-process` record.
 */
export const DECISION_LIFECYCLE_PROCESS: DecisionProcessDefinition = {
  id: 'decision-lifecycle',
  name: 'Decision Lifecycle',
  version: 1,
  states: ['proposed', 'approved', 'executed', 'failed', 'rejected', 'rollback-proposed', 'rolled-back'],
  transitions: [
    { id: 'approve', from: 'proposed', to: 'approved', actor: 'human' },
    { id: 'reject', from: 'proposed', to: 'rejected', actor: 'human' },
    { id: 'execute', from: 'approved', to: 'executed', actor: 'human' },
    { id: 'fail', from: 'approved', to: 'failed', actor: 'human' },
    { id: 'rollback', from: 'approved', to: 'rollback-proposed', actor: 'human' },
    { id: 'rollback-executed', from: 'executed', to: 'rollback-proposed', actor: 'human' },
    { id: 'resume', from: 'rollback-proposed', to: 'approved', actor: 'human' },
    { id: 'execute-rollback', from: 'rollback-proposed', to: 'rolled-back', actor: 'human' },
  ],
}

export interface DecisionActionFingerprintInput {
  decisionId: string
  selectedAction: string
  policySnapshotVersion: string
  riskLevel: number
  requiredApproval: boolean
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * The exact approval binding: action, policy snapshot, risk and approval
 * requirement. Key order is fixed and shared with the console's
 * `decision-fingerprint.ts`, so an approval granted through either path is
 * accepted by the other.
 */
export function decisionActionFingerprint(input: DecisionActionFingerprintInput): string {
  const canonical = JSON.stringify({
    decisionId: input.decisionId,
    selectedAction: input.selectedAction,
    policySnapshotVersion: input.policySnapshotVersion,
    riskLevel: input.riskLevel,
    requiredApproval: input.requiredApproval,
  })
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`
}

function decisionFingerprint(record: OntologyRecord): string | undefined {
  const snapshot = record.fields.policySnapshotVersion
  const action = record.fields.selectedAction
  if (typeof snapshot !== 'string' || typeof action !== 'string') return undefined
  const riskLevel = typeof record.fields.riskLevel === 'number' ? record.fields.riskLevel : 0
  return decisionActionFingerprint({
    decisionId: record.id,
    selectedAction: action,
    policySnapshotVersion: snapshot,
    riskLevel,
    requiredApproval: record.fields.requiredApproval === true,
  })
}

/** A self-approval needs at least this many characters of justification. */
export const SOLE_OPERATOR_JUSTIFICATION_MIN = 20

export interface DecisionLifecycleDeps {
  repository: OntologyRepository
  authorize: AuthorizeFn
}

interface AuditEntry {
  at: string
  event: string
  actorId: string
  status: string
  detail?: string
}

function requiredText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') refuse('invalid-input', `${what} is required.`)
  return value
}

function optionalIdList(value: unknown, what: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) refuse('invalid-input', `${what} must be a list of ids.`)
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') refuse('invalid-input', `${what} must contain only non-empty ids.`)
    return assertId(entry, what)
  })
}

function stringField(record: OntologyRecord, key: string): string | undefined {
  const value = record.fields[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function auditTrail(record: OntologyRecord): AuditEntry[] {
  const audit = record.fields.audit
  if (!Array.isArray(audit)) return []
  return audit.filter(isPlainObject).map((entry) => entry as unknown as AuditEntry)
}

export interface RecordedDeviation {
  at?: string
  note?: string
  evidenceId?: string
}

/**
 * The last observation that recorded a deviation, if any. Adapters that can
 * propose a rollback read this instead of asserting a deviation themselves: a
 * rollback is only allowed after the outcome was observed moving the wrong way.
 */
export function recordedDeviation(record: OntologyRecord): RecordedDeviation | undefined {
  const observations = Array.isArray(record.fields.observations) ? record.fields.observations.filter(isPlainObject) : []
  for (let index = observations.length - 1; index >= 0; index--) {
    const entry = observations[index]!
    if (entry.deviation !== true) continue
    return {
      ...(typeof entry.at === 'string' ? { at: entry.at } : {}),
      ...(typeof entry.note === 'string' ? { note: entry.note } : {}),
      ...(typeof entry.evidenceId === 'string' ? { evidenceId: entry.evidenceId } : {}),
    }
  }
  return undefined
}

export class DecisionLifecycle {
  private readonly repository: OntologyRepository
  private readonly authorize: AuthorizeFn

  constructor(deps: DecisionLifecycleDeps) {
    this.repository = deps.repository
    this.authorize = deps.authorize
  }

  /** Store a validated process definition; writing the same id and version is idempotent. */
  async defineProcess(scope: TenantScope, definition: DecisionProcessDefinition): Promise<OntologyRecord> {
    const id = assertId(definition.id, 'process definition id')
    if (definition.name.trim() === '') refuse('invalid-input', 'A process definition needs a name.')
    if (!Number.isInteger(definition.version) || definition.version < 1) refuse('invalid-input', 'A process definition version must be a positive integer.')
    if (!Array.isArray(definition.states) || definition.states.length === 0 || definition.states.some((state) => typeof state !== 'string' || state.trim() === '')) {
      refuse('invalid-input', 'A process definition needs non-empty state names.')
    }
    const states = new Set(definition.states)
    for (const transition of definition.transitions) {
      if (!states.has(transition.from) || !states.has(transition.to)) {
        refuse('invalid-input', `Process transition ${transition.id} names an unknown state.`)
      }
      if (transition.actor !== 'human' && transition.actor !== 'system') refuse('invalid-input', `Process transition ${transition.id} has an unknown actor.`)
    }
    const existing = await this.repository.get(scope, 'workflow', `process-${id}`)
    if (existing !== undefined) {
      if (existing.fields.version !== definition.version) {
        refuse('conflict', `Process definition ${id} already exists at version ${String(existing.fields.version)}.`)
      }
      return existing
    }
    return this.repository.put(scope, {
      id: `process-${id}`,
      type: 'workflow',
      fields: {
        kind: 'decision-process',
        name: definition.name,
        version: definition.version,
        states: [...definition.states],
        transitions: definition.transitions.map((transition) => ({ ...transition })),
      },
    })
  }

  async processDefinition(scope: TenantScope, id: string): Promise<OntologyRecord | undefined> {
    return this.repository.get(scope, 'workflow', `process-${assertId(id, 'process definition id')}`)
  }

  async propose(scope: TenantScope, proposal: DecisionProposal): Promise<OntologyRecord> {
    const id = assertId(proposal.id, 'decision id')
    const title = requiredText(proposal.title, 'A decision title')
    const actorId = assertId(requiredText(proposal.actorId, 'An actor id'), 'actor id')
    const capabilityId = assertId(requiredText(proposal.capabilityId, 'A capability id'), 'capability id')
    const objectiveId = proposal.objectiveId === undefined ? undefined : assertId(proposal.objectiveId, 'objective id')
    const workflowId = proposal.workflowId === undefined ? undefined : assertId(proposal.workflowId, 'workflow id')
    const policyIds = optionalIdList(proposal.policyIds, 'policyIds')
    const evidenceIds = optionalIdList(proposal.evidenceIds, 'evidenceIds')
    const kind: DecisionKind = proposal.kind ?? 'plan'
    if (kind !== 'plan' && kind !== 'rollback') refuse('invalid-input', `Unknown decision kind ${String(kind)}.`)

    const actor = await this.repository.get(scope, 'entity', actorId)
    if (actor === undefined) refuse('unknown-record', `Actor ${actorId} is not in tenant ${scope.tenantId}.`)
    if ((await this.repository.get(scope, 'capability', capabilityId)) === undefined) {
      refuse('unknown-record', `Capability ${capabilityId} is not in tenant ${scope.tenantId}.`)
    }
    if (objectiveId !== undefined && (await this.repository.get(scope, 'objective', objectiveId)) === undefined) {
      refuse('unknown-record', `Objective ${objectiveId} is not in tenant ${scope.tenantId}.`)
    }
    if (workflowId !== undefined && (await this.repository.get(scope, 'workflow', workflowId)) === undefined) {
      refuse('unknown-record', `Workflow ${workflowId} is not in tenant ${scope.tenantId}.`)
    }
    const policyRevisions: Array<{ id: string; revision: string }> = []
    for (const policyId of policyIds) {
      const policy = await this.repository.get(scope, 'policy', policyId)
      if (policy === undefined) {
        refuse('unknown-record', `Policy ${policyId} is not in tenant ${scope.tenantId}.`)
      }
      policyRevisions.push({ id: policyId, revision: policy.updatedAt })
    }
    for (const evidenceId of evidenceIds) {
      if ((await this.repository.get(scope, 'evidence', evidenceId)) === undefined) {
        refuse('unknown-record', `Evidence ${evidenceId} is not in tenant ${scope.tenantId}.`)
      }
    }
    const policySnapshotVersion = `sha256:${createHash('sha256').update(stableJson(policyRevisions), 'utf8').digest('hex')}`
    const riskLevel = proposal.riskLevel ?? 0
    if (!Number.isInteger(riskLevel) || riskLevel < 0 || riskLevel > 5) refuse('invalid-input', 'A proposal riskLevel must be an integer from 0 to 5.')
    const processDefinitionId = proposal.processDefinitionId
    const process = processDefinitionId === undefined ? undefined : await this.processDefinition(scope, processDefinitionId)
    if (processDefinitionId !== undefined && process === undefined) {
      refuse('unknown-record', `Process definition ${processDefinitionId} is not in tenant ${scope.tenantId}.`)
    }

    const at = this.repository.now().toISOString()
    const record: OntologyRecord['fields'] = {
      title,
      description: proposal.description ?? '',
      status: 'proposed' satisfies DecisionStatus,
      kind,
      selectedAction: proposal.selectedAction ?? title,
      riskLevel,
      requiredApproval: proposal.requiredApproval ?? true,
      policySnapshotVersion,
      policySnapshot: {
        version: policySnapshotVersion,
        policyIds,
        revisions: policyRevisions,
        ...(proposal.policyChecks === undefined ? {} : { checks: proposal.policyChecks }),
        ...(proposal.policyResolutions === undefined ? {} : { resolutions: proposal.policyResolutions }),
      },
      ...(process === undefined
        ? {}
        : { process: { id: processDefinitionId, name: process.fields.name, version: process.fields.version } }),
      proposal: {
        actorId,
        capabilityId,
        ...(objectiveId === undefined ? {} : { objectiveId }),
        ...(workflowId === undefined ? {} : { workflowId }),
        policyIds,
        evidenceIds,
        description: proposal.description ?? '',
      },
      proposedBy: actorId,
      submittedBy: scope.principalId,
      policyIds,
      evidenceIds,
      authorization: null,
      audit: [{ at, event: 'proposed', actorId: scope.principalId, status: 'proposed' } satisfies AuditEntry],
    }

    return this.repository.put(scope, { id, type: 'decision', fields: record })
  }

  async approve(scope: TenantScope, decisionId: string, approval: Approval): Promise<OntologyRecord> {
    const decision = await this.requireDecision(scope, decisionId)
    const status = stringField(decision, 'status') ?? 'unknown'
    if (status !== 'proposed') refuse('conflict', `Decision ${decision.id} is ${status}; only a proposed decision can be approved.`)

    const approverId = assertId(requiredText(approval.approvedBy, 'An approver id'), 'approver id')
    const currentFingerprint = decisionFingerprint(decision)
    if (approval.expectedFingerprint !== undefined && approval.expectedFingerprint !== currentFingerprint) {
      await this.appendAudit(scope, decision, {
        event: 'approval-refused',
        actorId: approverId,
        detail: 'the reviewed action fingerprint does not match the stored decision',
      })
      refuse('conflict', 'This action or policy snapshot differs from the version that was reviewed. Reload the decision before approving.')
    }
    const snapshotVersion = stringField(decision, 'policySnapshotVersion')
    if (approval.expectedPolicySnapshotVersion !== undefined && approval.expectedPolicySnapshotVersion !== snapshotVersion) {
      await this.appendAudit(scope, decision, {
        event: 'approval-refused',
        actorId: approverId,
        detail: 'the reviewed policy snapshot does not match the stored decision',
      })
      refuse('conflict', 'The policy versions changed or were not recorded for this decision. Request a fresh plan.')
    }
    await this.requireHuman(scope, approverId)
    if (approval.human !== true) {
      refuse('unauthorized', 'An approval must be marked as coming from a verified human principal.')
    }
    const proposedBy = stringField(decision, 'proposedBy')
    const submittedBy = stringField(decision, 'submittedBy')
    const justification = typeof approval.justification === 'string' ? approval.justification.trim() : ''
    const selfApproval = approverId === proposedBy || approverId === submittedBy
    if (selfApproval) {
      // Separation of duties is the default. The only door through it is a
      // tenant configured with a single operator, who must still write down why.
      if (approval.soleOperator !== true) {
        refuse('separation-of-duties', `Entity ${approverId} proposed or submitted decision ${decision.id} and cannot approve it.`)
      }
      if (justification.length < SOLE_OPERATOR_JUSTIFICATION_MIN) {
        refuse(
          'invalid-input',
          `A sole operator approving their own decision must record a justification of at least ${SOLE_OPERATOR_JUSTIFICATION_MIN} characters.`,
        )
      }
    }

    const request: AuthorizationRequest = {
      tenantId: scope.tenantId,
      decisionId: decision.id,
      actorId: this.proposalField(decision, 'actorId'),
      capabilityId: this.proposalField(decision, 'capabilityId'),
      policyIds: this.idField(decision, 'policyIds'),
      evidenceIds: this.idField(decision, 'evidenceIds'),
      description: stringField(decision, 'description') ?? stringField(decision, 'title') ?? decision.id,
    }

    const outcome = await this.authorizeOrRefuse(scope, decision, request, approverId)
    if (!outcome.authorized || outcome.recommendation === 'reject') {
      await this.appendAudit(scope, decision, {
        event: 'approval-refused',
        actorId: approverId,
        detail: `kernel recommendation ${outcome.recommendation}${outcome.reasons?.length ? `: ${outcome.reasons.join('; ')}` : ''}`,
      })
      refuse('unauthorized', `The kernel did not authorize decision ${decision.id} (${outcome.recommendation}).`)
    }

    const at = this.repository.now().toISOString()
    const actionFingerprint = currentFingerprint ?? decisionActionFingerprint({
      decisionId: decision.id,
      selectedAction: stringField(decision, 'selectedAction') ?? decision.id,
      policySnapshotVersion: snapshotVersion ?? '',
      riskLevel: typeof decision.fields.riskLevel === 'number' ? decision.fields.riskLevel : 0,
      requiredApproval: decision.fields.requiredApproval === true,
    })
    const fields: OntologyRecord['fields'] = {
      ...decision.fields,
      status: 'approved' satisfies DecisionStatus,
      approvedBy: approverId,
      approval: {
        at,
        approvedBy: approverId,
        ...(justification === '' ? {} : { justification }),
        ...(selfApproval ? { override: 'sole-operator' } : {}),
      },
      approvalRecord: {
        id: `approval-${decision.id}-${at}`,
        actionFingerprint,
        policySnapshotVersion: snapshotVersion ?? null,
        supervisorId: approverId,
        grantedAt: at,
        ...(selfApproval ? { soleOperatorOverride: true, justification } : {}),
      },
      authorization: {
        at,
        authorized: true,
        recommendation: outcome.recommendation,
        reasons: outcome.reasons ?? [],
        policyIds: request.policyIds,
        evidenceIds: request.evidenceIds,
      },
      audit: [
        ...auditTrail(decision),
        { at, event: 'approved', actorId: approverId, status: 'approved' } satisfies AuditEntry,
      ],
    }
    return this.repository.put(scope, { id: decision.id, type: 'decision', fields })
  }

  async rollback(scope: TenantScope, decisionId: string, request: RollbackRequest): Promise<OntologyRecord> {
    const parent = await this.requireDecision(scope, decisionId)
    const status = stringField(parent, 'status') ?? 'unknown'
    if (status !== 'approved' && status !== 'executed') {
      refuse('conflict', `Decision ${parent.id} is ${status}; only an approved or executed decision can be rolled back.`)
    }
    if (stringField(parent, 'kind') === 'rollback') refuse('conflict', 'A rollback decision cannot itself be rolled back.')

    const requestedBy = assertId(requiredText(request.requestedBy, 'A rollback requester id'), 'requester id')
    await this.requireHuman(scope, requestedBy)
    if (request.human !== true) refuse('unauthorized', 'A rollback must be asked for by a verified human principal.')
    if (requestedBy === stringField(parent, 'approvedBy')) {
      refuse('separation-of-duties', `Entity ${requestedBy} approved decision ${parent.id} and cannot also request its rollback.`)
    }
    if (requestedBy === stringField(parent, 'proposedBy') || requestedBy === stringField(parent, 'submittedBy')) {
      refuse('separation-of-duties', `Entity ${requestedBy} proposed or submitted decision ${parent.id} and cannot request its rollback.`)
    }
    if (isPlainObject(request.deviation) === false || request.deviation.detected !== true) {
      refuse('invalid-input', `A rollback of decision ${parent.id} requires a detected deviation.`)
    }
    const reason = requiredText(request.reason, 'A rollback reason')
    const evidenceId = request.deviation.evidenceId === undefined
      ? undefined
      : assertId(request.deviation.evidenceId, 'deviation evidence id')
    if (evidenceId !== undefined && (await this.repository.get(scope, 'evidence', evidenceId)) === undefined) {
      refuse('unknown-record', `Deviation evidence ${evidenceId} is not in tenant ${scope.tenantId}.`)
    }

    const rollbackId = `rollback-${parent.id}`
    if (await this.repository.get(scope, 'decision', rollbackId)) {
      refuse('conflict', `A rollback for decision ${parent.id} has already been proposed.`)
    }

    const at = this.repository.now().toISOString()
    const parentAction = stringField(parent, 'selectedAction') ?? stringField(parent, 'title') ?? parent.id
    const parentSnapshotVersion = stringField(parent, 'policySnapshotVersion') ?? ''
    const rollbackFields: OntologyRecord['fields'] = {
      title: `Rollback: ${stringField(parent, 'title') ?? parent.id}`,
      description: reason,
      status: 'proposed' satisfies DecisionStatus,
      kind: 'rollback' satisfies DecisionKind,
      rollbackOf: parent.id,
      selectedAction: `Rollback: ${parentAction}`,
      riskLevel: typeof parent.fields.riskLevel === 'number' ? parent.fields.riskLevel : 0,
      requiredApproval: true,
      policySnapshotVersion: parentSnapshotVersion,
      proposal: {
        actorId: stringField(parent, 'proposedBy') ?? '',
        capabilityId: this.proposalField(parent, 'capabilityId'),
        policyIds: this.idField(parent, 'policyIds'),
        evidenceIds: this.idField(parent, 'evidenceIds'),
        description: reason,
      },
      proposedBy: requestedBy,
      submittedBy: scope.principalId,
      policyIds: this.idField(parent, 'policyIds'),
      evidenceIds: this.idField(parent, 'evidenceIds'),
      deviation: { detected: true, ...(evidenceId === undefined ? {} : { evidenceId }), reason },
      authorization: null,
      audit: [{ at, event: 'rollback-proposed', actorId: requestedBy, status: 'proposed' } satisfies AuditEntry],
    }
    const rollback = await this.repository.put(scope, { id: rollbackId, type: 'decision', fields: rollbackFields })

    await this.repository.put(scope, {
      id: parent.id,
      type: 'decision',
      fields: {
        ...parent.fields,
        status: 'rollback-proposed',
        audit: [
          ...auditTrail(parent),
          { at, event: 'rollback-proposed', actorId: requestedBy, status: 'rollback-proposed', detail: rollback.id } satisfies AuditEntry,
        ],
      },
    })

    return rollback
  }

  /** Reject a proposed decision, or a proposal to roll one back. */
  async reject(scope: TenantScope, decisionId: string, request: RejectionRequest): Promise<OntologyRecord> {
    const decision = await this.requireDecision(scope, decisionId)
    const status = stringField(decision, 'status') ?? 'unknown'
    if (status !== 'proposed' && status !== 'awaiting-approval' && status !== 'rollback-proposed') {
      refuse('conflict', `Decision ${decision.id} is ${status}; only a proposed decision can be rejected.`)
    }
    const rejectedBy = assertId(requiredText(request.rejectedBy, 'A rejecter id'), 'rejecter id')
    await this.requireHuman(scope, rejectedBy)
    if (request.human !== true) refuse('unauthorized', 'A rejection must be marked as coming from a verified human principal.')
    const reason = requiredText(request.reason, 'A rejection reason')

    const at = this.repository.now().toISOString()
    const rejected = await this.repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: {
        ...decision.fields,
        status: 'rejected' satisfies DecisionStatus,
        rejection: { at, rejectedBy, reason },
        audit: [
          ...auditTrail(decision),
          { at, event: 'rejected', actorId: rejectedBy, status: 'rejected', detail: reason } satisfies AuditEntry,
        ],
      },
    })

    // Rejecting a rollback proposal leaves the original decision approved: the
    // rollback was considered and declined, not performed.
    const parentId = stringField(decision, 'rollbackOf')
    if (stringField(decision, 'kind') === 'rollback' && parentId !== undefined) {
      const parent = await this.repository.get(scope, 'decision', parentId)
      if (parent !== undefined && stringField(parent, 'status') === 'rollback-proposed') {
        await this.repository.put(scope, {
          id: parent.id,
          type: 'decision',
          fields: {
            ...parent.fields,
            status: 'approved' satisfies DecisionStatus,
            audit: [
              ...auditTrail(parent),
              { at, event: 'rollback-rejected', actorId: rejectedBy, status: 'approved', detail: reason } satisfies AuditEntry,
            ],
          },
        })
      }
    }
    return rejected
  }

  /** Mark an approved decision as carried out. Executing a rollback closes the parent. */
  async execute(scope: TenantScope, decisionId: string, request: ExecutionRequest): Promise<OntologyRecord> {
    const decision = await this.requireDecision(scope, decisionId)
    const status = stringField(decision, 'status') ?? 'unknown'
    if (status !== 'approved') refuse('conflict', `Decision ${decision.id} is ${status}; only an approved decision can be executed.`)
    const executedBy = assertId(requiredText(request.executedBy, 'An executor id'), 'executor id')
    await this.requireHuman(scope, executedBy)
    if (request.human !== true) refuse('unauthorized', 'An execution must be recorded by a verified human principal.')

    const approvalRecord = isPlainObject(decision.fields.approvalRecord) ? decision.fields.approvalRecord : undefined
    const boundFingerprint = typeof approvalRecord?.actionFingerprint === 'string' ? approvalRecord.actionFingerprint : undefined
    if (decision.fields.requiredApproval === true && boundFingerprint === undefined) {
      refuse('conflict', `Decision ${decision.id} has no approval fingerprint bound to this exact action and policy snapshot.`)
    }
    const liveFingerprint = decisionFingerprint(decision)
    if (boundFingerprint !== undefined && liveFingerprint !== undefined && boundFingerprint !== liveFingerprint) {
      refuse('conflict', `Decision ${decision.id} changed after approval; the approval fingerprint no longer covers it.`)
    }
    if (request.expectedFingerprint !== undefined && request.expectedFingerprint !== boundFingerprint) {
      refuse('conflict', `The approval fingerprint presented for decision ${decision.id} does not match the stored binding.`)
    }
    const outcome = request.outcome ?? 'succeeded'
    if (outcome !== 'succeeded' && outcome !== 'failed') refuse('invalid-input', 'An execution outcome must be succeeded or failed.')

    const at = this.repository.now().toISOString()
    const startedAt = request.startedAt ?? at
    const executionAudit = {
      executionId: `execution-${decision.id}-${at}`,
      ...(typeof approvalRecord?.id === 'string' ? { approvalId: approvalRecord.id } : {}),
      actionFingerprint: boundFingerprint ?? null,
      policySnapshotVersion: stringField(decision, 'policySnapshotVersion') ?? null,
      executorId: executedBy,
      startedAt,
      completedAt: at,
      outcome,
    }
    const parentId = stringField(decision, 'rollbackOf')
    if (stringField(decision, 'kind') === 'rollback') {
      if (parentId === undefined) refuse('invalid-input', `Rollback decision ${decision.id} names no decision to roll back.`)
      const parent = await this.repository.get(scope, 'decision', parentId)
      if (parent === undefined) refuse('unknown-record', `Decision ${parentId} is not in tenant ${scope.tenantId}.`)
      const parentStatus = stringField(parent, 'status') ?? 'unknown'
      // A proposed rollback leaves the parent in `rollback-proposed`, so that is
      // the normal state an approved rollback closes. Any other state moves the
      // parent only when it was still approved or executed when the rollback was
      // proposed.
      if (parentStatus === 'rollback-proposed') {
        const pending = auditTrail(parent).some((entry) => entry.event === 'rollback-proposed' && entry.detail === decision.id)
        if (!pending) {
          refuse('conflict', `Decision ${parentId} has a different rollback pending; ${decision.id} cannot close it.`)
        }
      } else if (parentStatus !== 'approved' && parentStatus !== 'executed') {
        refuse('conflict', `Decision ${parentId} is ${parentStatus} and cannot be rolled back.`)
      }
      await this.repository.put(scope, {
        id: parent.id,
        type: 'decision',
        fields: {
          ...parent.fields,
          status: 'rolled-back' satisfies DecisionStatus,
          rolledBackAt: at,
          audit: [
            ...auditTrail(parent),
            { at, event: 'rolled-back', actorId: executedBy, status: 'rolled-back', detail: decision.id } satisfies AuditEntry,
          ],
        },
      })
    }

    return this.repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: {
        ...decision.fields,
        status: (outcome === 'succeeded' ? 'executed' : 'failed') satisfies DecisionStatus,
        executedBy,
        executedAt: at,
        executionAudit,
        audit: [
          ...auditTrail(decision),
          {
            at,
            event: outcome === 'succeeded' ? 'executed' : 'execution-failed',
            actorId: executedBy,
            status: outcome === 'succeeded' ? 'executed' : 'failed',
            detail: outcome === 'succeeded' ? undefined : 'the execution recorded a failed outcome',
          } satisfies AuditEntry,
        ],
      },
    })
  }

  /** Record a request for more evidence without changing the decision status. */
  async requestEvidence(scope: TenantScope, decisionId: string, request: EvidenceRequest): Promise<OntologyRecord> {
    const decision = await this.requireDecision(scope, decisionId)
    const status = stringField(decision, 'status') ?? 'unknown'
    if (status !== 'proposed' && status !== 'awaiting-approval') {
      refuse('conflict', `Decision ${decision.id} is ${status}; only a decision awaiting approval can be asked for evidence.`)
    }
    const requestedBy = assertId(requiredText(request.requestedBy, 'A requester id'), 'requester id')
    await this.requireHuman(scope, requestedBy)
    if (request.human !== true) refuse('unauthorized', 'An evidence request must be recorded by a verified human principal.')
    const note = requiredText(request.note, 'An evidence request note')
    const at = this.repository.now().toISOString()
    return this.repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: {
        ...decision.fields,
        audit: [
          ...auditTrail(decision),
          { at, event: 'evidence-requested', actorId: requestedBy, status, detail: note } satisfies AuditEntry,
        ],
      },
    })
  }

  /** Record an observation against an approved, executed or rolled-back decision. */
  async observe(scope: TenantScope, decisionId: string, request: ObservationRequest): Promise<OntologyRecord> {
    const decision = await this.requireDecision(scope, decisionId)
    const status = stringField(decision, 'status') ?? 'unknown'
    if (status !== 'approved' && status !== 'executed' && status !== 'rolled-back') {
      refuse('conflict', `Decision ${decision.id} is ${status}; only an approved, executed or rolled-back decision can be observed.`)
    }
    const observedBy = assertId(requiredText(request.observedBy, 'An observer id'), 'observer id')
    await this.requireHuman(scope, observedBy)
    if (request.human !== true) refuse('unauthorized', 'An observation must be recorded by a verified human principal.')
    const note = requiredText(request.note, 'An observation note')
    if (request.deviation !== undefined && typeof request.deviation !== 'boolean') {
      refuse('invalid-input', 'deviation must be a boolean when given.')
    }

    const at = this.repository.now().toISOString()
    const observations = Array.isArray(decision.fields.observations)
      ? decision.fields.observations.filter(isPlainObject)
      : []
    const deviation = request.deviation === true
    return this.repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: {
        ...decision.fields,
        observations: [...observations, { at, observedBy, note, ...(deviation ? { deviation: true } : {}) }],
        audit: [
          ...auditTrail(decision),
          {
            at,
            event: deviation ? 'deviation-observed' : 'observed',
            actorId: observedBy,
            status,
            detail: note,
          } satisfies AuditEntry,
        ],
      },
    })
  }

  /** Withdraw a rollback proposal and put the original decision back in force. */
  async resume(scope: TenantScope, decisionId: string, request: ResumptionRequest): Promise<OntologyRecord> {
    const decision = await this.requireDecision(scope, decisionId)
    const status = stringField(decision, 'status') ?? 'unknown'
    if (status !== 'rollback-proposed') {
      refuse('conflict', `Decision ${decision.id} is ${status}; only a decision with a proposed rollback can be resumed.`)
    }
    const resumedBy = assertId(requiredText(request.resumedBy, 'A resumer id'), 'resumer id')
    await this.requireHuman(scope, resumedBy)
    if (request.human !== true) refuse('unauthorized', 'A resumption must be recorded by a verified human principal.')

    const at = this.repository.now().toISOString()
    const rollbackId = `rollback-${decision.id}`
    const rollback = await this.repository.get(scope, 'decision', rollbackId)
    if (rollback !== undefined && stringField(rollback, 'proposedBy') === resumedBy) {
      refuse('separation-of-duties', `Entity ${resumedBy} proposed the rollback and cannot also withdraw it.`)
    }
    const resumed = await this.repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: {
        ...decision.fields,
        status: 'approved' satisfies DecisionStatus,
        audit: [
          ...auditTrail(decision),
          { at, event: 'resumed', actorId: resumedBy, status: 'approved' } satisfies AuditEntry,
        ],
      },
    })
    if (rollback !== undefined && stringField(rollback, 'status') === 'proposed') {
      await this.repository.put(scope, {
        id: rollback.id,
        type: 'decision',
        fields: {
          ...rollback.fields,
          status: 'rejected' satisfies DecisionStatus,
          audit: [
            ...auditTrail(rollback),
            { at, event: 'rollback-withdrawn', actorId: resumedBy, status: 'rejected' } satisfies AuditEntry,
          ],
        },
      })
    }
    return resumed
  }

  private async requireDecision(scope: TenantScope, decisionId: string): Promise<OntologyRecord> {
    const id = assertId(decisionId, 'decision id')
    const decision = await this.repository.get(scope, 'decision', id)
    if (decision === undefined) refuse('unknown-record', `Decision ${id} is not in tenant ${scope.tenantId}.`)
    return decision
  }

  private async requireHuman(scope: TenantScope, entityId: string): Promise<OntologyRecord> {
    const entity = await this.repository.get(scope, 'entity', entityId)
    if (entity === undefined) refuse('unknown-record', `Entity ${entityId} is not in tenant ${scope.tenantId}.`)
    if (entity.fields.kind !== 'human') {
      refuse('unauthorized', `Entity ${entityId} is not a human principal; only a human may approve or request a rollback.`)
    }
    return entity
  }

  private async authorizeOrRefuse(
    scope: TenantScope,
    decision: OntologyRecord,
    request: AuthorizationRequest,
    actorId: string,
  ): Promise<AuthorizationOutcome> {
    let outcome: AuthorizationOutcome
    try {
      outcome = await this.authorize(request)
    } catch (error) {
      await this.appendAudit(scope, decision, {
        event: 'approval-refused',
        actorId,
        detail: `kernel authorization failed: ${error instanceof Error ? error.message : String(error)}`,
      })
      refuse('unauthorized', `The kernel could not authorize decision ${decision.id}; refusing approval.`)
    }
    if (
      !isPlainObject(outcome) ||
      typeof outcome.authorized !== 'boolean' ||
      (outcome.recommendation !== 'execute-autonomously' && outcome.recommendation !== 'request-approval' && outcome.recommendation !== 'reject')
    ) {
      await this.appendAudit(scope, decision, {
        event: 'approval-refused',
        actorId,
        detail: 'kernel returned a malformed authorization',
      })
      refuse('unauthorized', `The kernel returned a malformed authorization for decision ${decision.id}; refusing approval.`)
    }
    return outcome
  }

  private async appendAudit(
    scope: TenantScope,
    decision: OntologyRecord,
    entry: { event: string; actorId: string; detail: string },
  ): Promise<void> {
    const at = this.repository.now().toISOString()
    const status = stringField(decision, 'status') ?? 'unknown'
    await this.repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: {
        ...decision.fields,
        audit: [...auditTrail(decision), { at, event: entry.event, actorId: entry.actorId, status, detail: entry.detail }],
      },
    })
  }

  private proposalField(record: OntologyRecord, key: string): string {
    const proposal = record.fields.proposal
    const value = isPlainObject(proposal) ? proposal[key] : undefined
    if (typeof value !== 'string' || value.trim() === '') {
      refuse('invalid-input', `Decision ${record.id} has no recorded ${key} to authorize.`)
    }
    return value
  }

  private idField(record: OntologyRecord, key: string): string[] {
    const value = record.fields[key]
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      refuse('invalid-input', `Decision ${record.id} has a malformed ${key} list.`)
    }
    return value as string[]
  }
}
