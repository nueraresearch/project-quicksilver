import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createKernelAuthorizer } from './kernel-authorize.ts'
import { DecisionLifecycle, type AuthorizationRequest } from '../engine/decisionLifecycle.ts'
import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { IDS, TENANT_ID, seedOntology, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

async function setup() {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  await seedOntology(repository)
  return { repository, authorize: createKernelAuthorizer({ repository }) }
}

function request(overrides: Partial<AuthorizationRequest> = {}): AuthorizationRequest {
  return {
    tenantId: TENANT_ID,
    decisionId: 'decision-kernel',
    actorId: IDS.engineeringAgent,
    capabilityId: IDS.capability,
    policyIds: [IDS.allowPolicy, IDS.denyPolicy, IDS.reviewPolicy],
    evidenceIds: [IDS.measurement],
    description: 'Adjust the CNC parameter',
    ...overrides,
  }
}

async function refusal(call: () => unknown): Promise<QuicksilverRefusal> {
  try {
    await call()
  } catch (error) {
    assert.ok(error instanceof QuicksilverRefusal, `expected a QuicksilverRefusal, got ${String(error)}`)
    return error
  }
  assert.fail('expected a refusal, but the call resolved')
}

test('the fixture parameter change is authorized for a human, not autonomously', async () => {
  const { authorize } = await setup()
  const outcome = await authorize(request())

  assert.equal(outcome.authorized, true)
  assert.equal(outcome.recommendation, 'request-approval')
  assert.ok((outcome.reasons ?? []).length > 0, 'the kernel should record why a human must review')
})

test('a low-risk capability with confident evidence can execute autonomously', async () => {
  const { authorize } = await setup()
  const outcome = await authorize(
    request({
      capabilityId: IDS.readOnlyCapability,
      policyIds: [],
      evidenceIds: [IDS.benchmarkEvidence],
      description: 'Read line diagnostics',
    }),
  )

  assert.equal(outcome.authorized, true)
  assert.equal(outcome.recommendation, 'execute-autonomously')
})

test('a capability without risk inputs is treated as maximum risk', async () => {
  const { repository, authorize } = await setup()
  await repository.put(seedScope(), {
    id: 'cap-unrated',
    type: 'capability',
    fields: { name: 'Unrated capability', resource: 'process', action: 'write', entities: ['entity-unrated'] },
  })
  await repository.put(seedScope(), {
    id: 'entity-unrated',
    type: 'entity',
    fields: { name: 'Unrated Agent', kind: 'agent', capabilities: ['cap-unrated'] },
  })

  const outcome = await authorize(
    request({ actorId: 'entity-unrated', capabilityId: 'cap-unrated', policyIds: [], evidenceIds: [IDS.benchmarkEvidence] }),
  )

  assert.equal(outcome.authorized, true)
  assert.equal(outcome.recommendation, 'request-approval')
})

test('an allow policy with a rule the kernel cannot evaluate never loosens', async () => {
  const { repository, authorize } = await setup()
  await repository.put(seedScope(), {
    id: 'policy-emergency-only',
    type: 'policy',
    fields: {
      name: 'Emergency diagnostics only',
      effect: 'allow',
      priority: 9,
      rules: { scope: 'production.diagnostics', emergencyOnly: true },
      capabilities: [IDS.readOnlyCapability],
    },
  })

  const outcome = await authorize(
    request({ capabilityId: IDS.readOnlyCapability, policyIds: ['policy-emergency-only'], evidenceIds: [IDS.benchmarkEvidence] }),
  )

  assert.equal(outcome.authorized, true)
  assert.equal(outcome.recommendation, 'request-approval')
})

test('an actor without the capability is rejected by the kernel', async () => {
  const { authorize } = await setup()
  const outcome = await authorize(
    request({ actorId: IDS.founder, capabilityId: IDS.readOnlyCapability, policyIds: [], evidenceIds: [IDS.benchmarkEvidence] }),
  )

  assert.equal(outcome.authorized, false)
  assert.equal(outcome.recommendation, 'reject')
  assert.ok((outcome.reasons ?? []).some((reason) => reason.includes('does not have capability')))
})

test('an organization is not mapped to a kernel actor', async () => {
  const { repository, authorize } = await setup()
  await repository.put(seedScope(), {
    id: 'entity-org',
    type: 'entity',
    fields: { name: 'Acme Holdings', kind: 'organization', capabilities: [IDS.capability] },
  })

  const error = await refusal(() => authorize(request({ actorId: 'entity-org' })))
  assert.equal(error.code, 'unauthorized')
})

test('unknown actors and evidence refuse instead of being skipped', async () => {
  const { authorize } = await setup()

  const missingActor = await refusal(() => authorize(request({ actorId: 'entity-missing' })))
  assert.equal(missingActor.code, 'unknown-record')

  const missingEvidence = await refusal(() => authorize(request({ evidenceIds: ['evidence-missing'] })))
  assert.equal(missingEvidence.code, 'unknown-record')
})

test('a malformed capability risk level refuses instead of defaulting', async () => {
  const { repository, authorize } = await setup()
  await repository.put(seedScope(), {
    id: 'cap-malformed',
    type: 'capability',
    fields: { name: 'Malformed capability', baseRiskLevel: 9, entities: [IDS.engineeringAgent] },
  })

  const error = await refusal(() => authorize(request({ capabilityId: 'cap-malformed' })))
  assert.equal(error.code, 'invalid-input')
})

test('the lifecycle approves through the kernel adapter and records its recommendation', async () => {
  const { repository, authorize } = await setup()
  const lifecycle = new DecisionLifecycle({ repository, authorize })

  await lifecycle.propose(seedScope(), {
    id: 'decision-adapter-approve',
    title: 'Adjust the CNC parameter',
    description: 'Adjust the CNC parameter',
    actorId: IDS.engineeringAgent,
    capabilityId: IDS.capability,
    policyIds: [IDS.allowPolicy, IDS.denyPolicy, IDS.reviewPolicy],
    evidenceIds: [IDS.measurement],
  })
  const approved = await lifecycle.approve(seedScope({ principalId: IDS.qualityLead }), 'decision-adapter-approve', {
    approvedBy: IDS.qualityLead,
    human: true,
  })

  assert.equal(approved.fields.status, 'approved')
  const authorization = approved.fields.authorization as { recommendation: string; authorized: boolean }
  assert.equal(authorization.authorized, true)
  assert.equal(authorization.recommendation, 'request-approval')
})

test('the lifecycle refuses an approval the kernel rejects, and audits the attempt', async () => {
  const { repository, authorize } = await setup()
  const lifecycle = new DecisionLifecycle({ repository, authorize })

  await lifecycle.propose(seedScope(), {
    id: 'decision-adapter-reject',
    title: 'Read line diagnostics',
    actorId: IDS.founder,
    capabilityId: IDS.readOnlyCapability,
    evidenceIds: [IDS.benchmarkEvidence],
  })
  const error = await refusal(() =>
    lifecycle.approve(seedScope({ principalId: IDS.qualityLead }), 'decision-adapter-reject', {
      approvedBy: IDS.qualityLead,
      human: true,
    }),
  )
  assert.equal(error.code, 'unauthorized')

  const decision = await repository.get(seedScope(), 'decision', 'decision-adapter-reject')
  const audit = decision?.fields.audit as { event: string }[]
  assert.ok(audit.some((entry) => entry.event === 'approval-refused'))
})
