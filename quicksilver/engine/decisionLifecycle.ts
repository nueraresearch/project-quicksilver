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

import { isPlainObject, refuse } from '../utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '../utils/types.ts'
import { assertId, type OntologyRepository } from '../repository/index.ts'

export type DecisionKind = 'plan' | 'rollback'

export type DecisionStatus = 'proposed' | 'approved' | 'rejected' | 'executed' | 'rolled-back' | 'rollback-proposed'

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
  actorId: string
  capabilityId: string
  objectiveId?: string
  workflowId?: string
  policyIds?: string[]
  evidenceIds?: string[]
  kind?: DecisionKind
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

export class DecisionLifecycle {
  private readonly repository: OntologyRepository
  private readonly authorize: AuthorizeFn

  constructor(deps: DecisionLifecycleDeps) {
    this.repository = deps.repository
    this.authorize = deps.authorize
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
    for (const policyId of policyIds) {
      if ((await this.repository.get(scope, 'policy', policyId)) === undefined) {
        refuse('unknown-record', `Policy ${policyId} is not in tenant ${scope.tenantId}.`)
      }
    }
    for (const evidenceId of evidenceIds) {
      if ((await this.repository.get(scope, 'evidence', evidenceId)) === undefined) {
        refuse('unknown-record', `Evidence ${evidenceId} is not in tenant ${scope.tenantId}.`)
      }
    }

    const at = this.repository.now().toISOString()
    const record: OntologyRecord['fields'] = {
      title,
      description: proposal.description ?? '',
      status: 'proposed' satisfies DecisionStatus,
      kind,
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
    const rollbackFields: OntologyRecord['fields'] = {
      title: `Rollback: ${stringField(parent, 'title') ?? parent.id}`,
      description: reason,
      status: 'proposed' satisfies DecisionStatus,
      kind: 'rollback' satisfies DecisionKind,
      rollbackOf: parent.id,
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

    const at = this.repository.now().toISOString()
    const parentId = stringField(decision, 'rollbackOf')
    if (stringField(decision, 'kind') === 'rollback') {
      if (parentId === undefined) refuse('invalid-input', `Rollback decision ${decision.id} names no decision to roll back.`)
      const parent = await this.repository.get(scope, 'decision', parentId)
      if (parent === undefined) refuse('unknown-record', `Decision ${parentId} is not in tenant ${scope.tenantId}.`)
      const parentStatus = stringField(parent, 'status') ?? 'unknown'
      if (parentStatus !== 'approved' && parentStatus !== 'executed') {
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
        status: 'executed' satisfies DecisionStatus,
        executedBy,
        executedAt: at,
        audit: [
          ...auditTrail(decision),
          { at, event: 'executed', actorId: executedBy, status: 'executed' } satisfies AuditEntry,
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
