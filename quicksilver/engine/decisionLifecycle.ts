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
}

export interface RollbackRequest {
  requestedBy: string
  human?: boolean
  reason: string
  deviation: { detected: boolean; evidenceId?: string }
}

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
    if (approverId === proposedBy || approverId === submittedBy) {
      refuse('separation-of-duties', `Entity ${approverId} proposed or submitted decision ${decision.id} and cannot approve it.`)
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
        ...(approval.justification === undefined ? {} : { justification: approval.justification }),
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
