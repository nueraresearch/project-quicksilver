import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import {
  DecisionLifecycle,
  type AuthorizationOutcome,
  type AuthorizationRequest,
  type AuthorizeFn,
  type DecisionProposal,
} from './decisionLifecycle.ts'
import { IDS, seedOntology, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

const proposal: DecisionProposal = {
  id: 'decision-cnc',
  title: 'Adjust the CNC parameter',
  description: 'Drift on line 2',
  actorId: IDS.engineeringAgent,
  capabilityId: IDS.capability,
  objectiveId: IDS.objective,
  workflowId: IDS.workflow,
  policyIds: [IDS.denyPolicy],
  evidenceIds: [IDS.measurement],
}

async function setup(handler?: AuthorizeFn) {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  await seedOntology(repository)
  const calls: AuthorizationRequest[] = []
  const authorize: AuthorizeFn = handler ?? ((request) => {
    calls.push(request)
    return { authorized: true, recommendation: 'request-approval', reasons: ['policy ops-17 requires a human'] }
  })
  const lifecycle = new DecisionLifecycle({ repository, authorize })
  return { repository, lifecycle, scope: seedScope(), calls }
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

async function approvedDecision() {
  const context = await setup()
  await context.lifecycle.propose(context.scope, proposal)
  await context.lifecycle.approve(context.scope, proposal.id, { approvedBy: IDS.operationsLead, human: true })
  return context
}

test('a proposal is recorded as proposed, with who proposed and who submitted it', async () => {
  const { lifecycle, repository, scope } = await setup()
  const decision = await lifecycle.propose(scope, proposal)
  assert.equal(decision.tenantId, scope.tenantId)
  assert.equal(decision.fields.status, 'proposed')
  assert.equal(decision.fields.kind, 'plan')
  assert.equal(decision.fields.proposedBy, IDS.engineeringAgent)
  assert.equal(decision.fields.submittedBy, scope.principalId)
  assert.deepEqual((await repository.get(scope, 'decision', proposal.id))?.fields.audit, [
    { at: at.toISOString(), event: 'proposed', actorId: scope.principalId, status: 'proposed' },
  ])
})

test('a proposal naming an actor or capability outside the tenant refuses and stores nothing', async () => {
  const { lifecycle, repository, scope } = await setup()
  await refuses(lifecycle.propose(scope, { ...proposal, actorId: 'entity-missing' }), 'unknown-record')
  await refuses(lifecycle.propose(scope, { ...proposal, capabilityId: 'cap-missing' }), 'unknown-record')
  await refuses(lifecycle.propose(scope, { ...proposal, policyIds: ['policy-missing'] }), 'unknown-record')
  assert.equal(await repository.get(scope, 'decision', proposal.id), undefined)
})

test('approval needs the kernel, and the kernel sees the recorded action, policies and evidence', async () => {
  const { lifecycle, scope, calls } = await setup()
  await lifecycle.propose(scope, proposal)
  const approved = await lifecycle.approve(scope, proposal.id, { approvedBy: IDS.operationsLead, human: true, justification: 'Reviewed the drift' })

  assert.equal(approved.fields.status, 'approved')
  assert.equal(approved.fields.approvedBy, IDS.operationsLead)
  assert.deepEqual(approved.fields.approval, { at: at.toISOString(), approvedBy: IDS.operationsLead, justification: 'Reviewed the drift' })
  assert.equal((approved.fields.authorization as Record<string, unknown>).recommendation, 'request-approval')
  assert.deepEqual(calls, [
    {
      tenantId: scope.tenantId,
      decisionId: proposal.id,
      actorId: IDS.engineeringAgent,
      capabilityId: IDS.capability,
      policyIds: [IDS.denyPolicy],
      evidenceIds: [IDS.measurement],
      description: 'Drift on line 2',
    },
  ])
})

test('a kernel rejection refuses the approval, leaves the decision proposed and records why', async () => {
  const outcome: AuthorizationOutcome = { authorized: false, recommendation: 'reject', reasons: ['capability not granted'] }
  const { lifecycle, repository, scope } = await setup(() => outcome)
  await lifecycle.propose(scope, proposal)
  await refuses(lifecycle.approve(scope, proposal.id, { approvedBy: IDS.operationsLead, human: true }), 'unauthorized')

  const stored = await repository.get(scope, 'decision', proposal.id)
  assert.equal(stored?.fields.status, 'proposed')
  assert.deepEqual((stored?.fields.audit as unknown[]).at(-1), {
    at: at.toISOString(),
    event: 'approval-refused',
    actorId: IDS.operationsLead,
    status: 'proposed',
    detail: 'kernel recommendation reject: capability not granted',
  })
})

test('a kernel that throws or answers in the wrong shape refuses approval instead of guessing', async () => {
  const throwing = await setup(() => {
    throw new Error('provider unavailable')
  })
  await throwing.lifecycle.propose(throwing.scope, proposal)
  await refuses(throwing.lifecycle.approve(throwing.scope, proposal.id, { approvedBy: IDS.operationsLead, human: true }), 'unauthorized')

  const malformed = await setup((() => ({ authorized: 'yes', recommendation: 'request-approval' })) as unknown as AuthorizeFn)
  await malformed.lifecycle.propose(malformed.scope, proposal)
  await refuses(malformed.lifecycle.approve(malformed.scope, proposal.id, { approvedBy: IDS.operationsLead, human: true }), 'unauthorized')
})

test('only a verified human can approve, and a human cannot approve a decision they proposed or submitted', async () => {
  const first = await setup()
  await first.lifecycle.propose(first.scope, proposal)
  await refuses(first.lifecycle.approve(first.scope, proposal.id, { approvedBy: IDS.engineeringAgent, human: true }), 'unauthorized')
  await refuses(first.lifecycle.approve(first.scope, proposal.id, { approvedBy: IDS.operationsLead }), 'unauthorized')

  const submitted = await setup()
  const founderScope = seedScope({ principalId: IDS.operationsLead })
  await submitted.lifecycle.propose(founderScope, { ...proposal, actorId: IDS.founder })
  await refuses(submitted.lifecycle.approve(founderScope, proposal.id, { approvedBy: IDS.founder, human: true }), 'separation-of-duties')
  await refuses(submitted.lifecycle.approve(founderScope, proposal.id, { approvedBy: IDS.operationsLead, human: true }), 'separation-of-duties')
  const approved = await submitted.lifecycle.approve(founderScope, proposal.id, { approvedBy: IDS.qualityLead, human: true })
  assert.equal(approved.fields.status, 'approved')
})

test('a decision can only be approved once', async () => {
  const { lifecycle, scope } = await approvedDecision()
  await refuses(lifecycle.approve(scope, proposal.id, { approvedBy: IDS.qualityLead, human: true }), 'conflict')
})

test('rollback is proposed only after a detected deviation, by a different human, and records the chain', async () => {
  const { lifecycle, repository, scope } = await approvedDecision()
  const rollback = await lifecycle.rollback(scope, proposal.id, {
    requestedBy: IDS.qualityLead,
    human: true,
    reason: 'Downtime rose after the change',
    deviation: { detected: true, evidenceId: IDS.otherMeasurement },
  })

  assert.equal(rollback.id, `rollback-${proposal.id}`)
  assert.equal(rollback.fields.status, 'proposed')
  assert.equal(rollback.fields.kind, 'rollback')
  assert.equal(rollback.fields.rollbackOf, proposal.id)
  assert.equal(rollback.fields.requiredApproval, true)
  assert.equal(typeof rollback.fields.selectedAction, 'string')
  assert.equal(typeof rollback.fields.policySnapshotVersion, 'string')
  assert.deepEqual(rollback.fields.deviation, { detected: true, evidenceId: IDS.otherMeasurement, reason: 'Downtime rose after the change' })

  const parent = await repository.get(scope, 'decision', proposal.id)
  assert.equal(parent?.fields.status, 'rollback-proposed')
  assert.equal(rollback.fields.policySnapshotVersion, parent?.fields.policySnapshotVersion)
  const audit = parent?.fields.audit as Array<Record<string, unknown>>
  assert.equal(audit.length, 3)
  assert.equal(audit[2].event, 'rollback-proposed')
  assert.equal(audit[2].detail, rollback.id)
})

test('an approved rollback executes: the parent ends rolled-back and the rollback decision ends executed', async () => {
  const { lifecycle, repository, scope } = await approvedDecision()
  const rollbackId = `rollback-${proposal.id}`
  await lifecycle.execute(scope, proposal.id, { executedBy: IDS.operationsLead, human: true })
  await lifecycle.observe(scope, proposal.id, {
    observedBy: IDS.operationsLead,
    human: true,
    note: 'Downtime rose after the change.',
    deviation: true,
  })
  await lifecycle.rollback(scope, proposal.id, {
    requestedBy: IDS.qualityLead,
    human: true,
    reason: 'Downtime rose after the change',
    deviation: { detected: true, evidenceId: IDS.otherMeasurement },
  })

  // The parent is now rollback-proposed; the rollback still needs its own approval.
  assert.equal((await repository.get(scope, 'decision', proposal.id))?.fields.status, 'rollback-proposed')
  const approved = await lifecycle.approve(scope, rollbackId, { approvedBy: IDS.operationsLead, human: true })
  assert.equal(approved.fields.status, 'approved')

  const rollback = await lifecycle.execute(scope, rollbackId, { executedBy: IDS.operationsLead, human: true })
  assert.equal(rollback.fields.status, 'executed')
  assert.equal(rollback.fields.executedBy, IDS.operationsLead)
  const rollbackAudit = rollback.fields.audit as Array<Record<string, unknown>>
  assert.equal(rollbackAudit.at(-1)?.event, 'executed')
  assert.equal((rollback.fields.executionAudit as Record<string, unknown>).outcome, 'succeeded')

  const parent = await repository.get(scope, 'decision', proposal.id)
  assert.equal(parent?.fields.status, 'rolled-back')
  assert.equal(parent?.fields.rolledBackAt, at.toISOString())
  const parentAudit = parent?.fields.audit as Array<Record<string, unknown>>
  assert.deepEqual(parentAudit.at(-1), {
    at: at.toISOString(),
    event: 'rolled-back',
    actorId: IDS.operationsLead,
    status: 'rolled-back',
    detail: rollbackId,
  })

  // A rollback closes its parent once.
  await refuses(lifecycle.execute(scope, rollbackId, { executedBy: IDS.operationsLead, human: true }), 'conflict')
})

test('an approved rollback refuses to close a parent that is not in a rollback state', async () => {
  const { lifecycle, repository, scope } = await setup()
  await lifecycle.propose(scope, proposal)
  await lifecycle.reject(scope, proposal.id, { rejectedBy: IDS.qualityLead, human: true, reason: 'Not needed.' })

  // A rollback record written outside the lifecycle, to reach a parent state the
  // rollback path itself would never produce. The approval must still not let it
  // close a rejected decision.
  const rollbackId = `rollback-${proposal.id}`
  await repository.put(scope, {
    id: rollbackId,
    type: 'decision',
    fields: {
      title: 'Rollback: rejected proposal',
      description: 'Reaches a parent state the rollback path refuses to create.',
      status: 'proposed',
      kind: 'rollback',
      rollbackOf: proposal.id,
      proposal: {
        actorId: IDS.engineeringAgent,
        capabilityId: IDS.capability,
        policyIds: [IDS.denyPolicy],
        evidenceIds: [IDS.measurement],
      },
      proposedBy: IDS.engineeringAgent,
      submittedBy: scope.principalId,
      policyIds: [IDS.denyPolicy],
      evidenceIds: [IDS.measurement],
      audit: [],
    },
  })
  await lifecycle.approve(scope, rollbackId, { approvedBy: IDS.operationsLead, human: true })

  await refuses(lifecycle.execute(scope, rollbackId, { executedBy: IDS.operationsLead, human: true }), 'conflict')
  assert.equal((await repository.get(scope, 'decision', proposal.id))?.fields.status, 'rejected')
  assert.equal((await repository.get(scope, 'decision', rollbackId))?.fields.status, 'approved')
})

test('rollback refusals: no deviation, the approver asking, a non-human, a proposed decision, a second rollback', async () => {
  const { lifecycle, scope } = await approvedDecision()
  const request = { requestedBy: IDS.qualityLead, human: true, reason: 'Deviation observed', deviation: { detected: false } }
  await refuses(lifecycle.rollback(scope, proposal.id, request), 'invalid-input')

  await refuses(
    lifecycle.rollback(scope, proposal.id, {
      requestedBy: IDS.operationsLead,
      human: true,
      reason: 'Deviation observed',
      deviation: { detected: true },
    }),
    'separation-of-duties',
  )
  await refuses(
    lifecycle.rollback(scope, proposal.id, {
      requestedBy: IDS.engineeringAgent,
      human: true,
      reason: 'Deviation observed',
      deviation: { detected: true },
    }),
    'unauthorized',
  )

  const fresh = await setup()
  await fresh.lifecycle.propose(fresh.scope, proposal)
  await refuses(
    fresh.lifecycle.rollback(fresh.scope, proposal.id, {
      requestedBy: IDS.qualityLead,
      human: true,
      reason: 'Too early',
      deviation: { detected: true },
    }),
    'conflict',
  )

  await lifecycle.rollback(scope, proposal.id, {
    requestedBy: IDS.qualityLead,
    human: true,
    reason: 'Downtime rose after the change',
    deviation: { detected: true },
  })
  await refuses(
    lifecycle.rollback(scope, proposal.id, {
      requestedBy: IDS.qualityLead,
      human: true,
      reason: 'Again',
      deviation: { detected: true },
    }),
    'conflict',
  )
})
