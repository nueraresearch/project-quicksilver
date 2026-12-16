/**
 * The native decision domain is the default store.
 *
 * These cases prove the storage facts the capability matrix claims:
 * - a policy snapshot and process definition are written with the decision;
 * - approval is bound to the exact action/policy fingerprint and the kernel;
 * - a mismatch or a kernel refusal refuses before any approval is stored;
 * - execution records the approved fingerprint and the policy snapshot;
 * - rollback and the local read adapter stay in the native store.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { DecisionLifecycle, decisionActionFingerprint, recordedDeviation, type AuthorizeFn } from '@quicksilver/strapi-plugin-quicksilver/engine/decisionLifecycle.ts'
import { MemoryStore, TenantRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'
import type { OntologyRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'
import type { TenantScope } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

import {
  applyNativeDecisionAction,
  DECISION_LIFECYCLE_PROCESS,
  ensureDecisionProcess,
  executeNativeDecision,
  expectedActionFingerprint,
  nativeLocalCompanyReads,
  observeNativeDecision,
  openNativeDecisionDomain,
  resumeNativeDecision,
  rollbackNativeDecision,
  type NativeDecisionDomain,
} from './native-decision-store.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const TENANT = 'tenant-decisions'
const PROPOSER = 'entity-founder'
const APPROVER = 'entity-operator'
const EXECUTOR = 'entity-executor'
const ROLLBACKER = 'entity-auditor'

interface Fixture {
  repository: OntologyRepository
  lifecycle: DecisionLifecycle
  scope: TenantScope
}

const allow: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })

async function fixture(authorize: AuthorizeFn = allow): Promise<Fixture> {
  const repository = new TenantRepository(new MemoryStore())
  const scope: TenantScope = { tenantId: TENANT, principalId: PROPOSER }
  for (const [id, kind] of [
    [PROPOSER, 'human'],
    [APPROVER, 'human'],
    [EXECUTOR, 'human'],
    [ROLLBACKER, 'human'],
  ] as const) {
    await repository.put(scope, {
      id,
      type: 'entity',
      fields: { kind, name: id, capabilities: ['capability-deploy'] },
    })
  }
  await repository.put(scope, {
    id: 'capability-deploy',
    type: 'capability',
    fields: {
      name: 'Deploy a parameter change',
      baseRiskLevel: 1,
      reversible: true,
      operationalImpact: 1,
      uncertainty: 1,
      customerFacing: false,
      entities: [PROPOSER],
    },
  })
  await repository.put(scope, {
    id: 'policy-deploy',
    type: 'policy',
    fields: { name: 'Deploy policy', effect: 'allow', priority: 10, rules: { scope: 'deploy' }, capabilities: ['capability-deploy'] },
  })
  await repository.put(scope, {
    id: 'evidence-benchmark',
    type: 'evidence',
    fields: { title: 'Downtime benchmark', content: { confidence: 0.95 } },
  })
  const lifecycle = new DecisionLifecycle({ repository, authorize })
  await lifecycle.defineProcess(scope, DECISION_LIFECYCLE_PROCESS)
  return { repository, lifecycle, scope }
}

function domainOf(fixtureValue: Fixture, principalId: string): NativeDecisionDomain {
  return {
    repository: fixtureValue.repository,
    lifecycle: fixtureValue.lifecycle,
    scope: { ...fixtureValue.scope, principalId },
    tenantId: TENANT,
    soleOperator: false,
  }
}

async function proposed(fixtureValue: Fixture, id = 'decision-1') {
  return fixtureValue.lifecycle.propose(fixtureValue.scope, {
    id,
    title: 'Change the controller parameter',
    description: 'Reduce weekly downtime by changing the controller parameter.',
    selectedAction: 'Set controller batch size to 250',
    actorId: PROPOSER,
    capabilityId: 'capability-deploy',
    policyIds: ['policy-deploy'],
    evidenceIds: ['evidence-benchmark'],
    riskLevel: 2,
    requiredApproval: true,
    policyChecks: [{ policy: 'policy-deploy', result: 'pass' }],
    processDefinitionId: DECISION_LIFECYCLE_PROCESS.id,
  })
}

test('the native store writes a policy snapshot, process definition and audit trail with a decision', async () => {
  const domain = openNativeDecisionDomain(
    { principalId: PROPOSER, principalKind: 'human' },
    { ...process.env, QUICKSILVER_NATIVE_DECISION_STORE_DIR: undefined },
  )
  const definition = await ensureDecisionProcess(domain)
  assert.equal(definition.fields.kind, 'decision-process')
  assert.equal(definition.fields.version, 1)

  const policy = await domain.repository.put(domain.scope, {
    id: 'policy-native-snapshot',
    type: 'policy',
    fields: { name: 'Snapshot policy', effect: 'allow', priority: 5, rules: { scope: 'deploy' }, capabilities: ['capability-native-snapshot'] },
  })
  await domain.repository.put(domain.scope, {
    id: 'entity-native-founder',
    type: 'entity',
    fields: { kind: 'human', name: 'Founder', capabilities: ['capability-native-snapshot'] },
  })
  await domain.repository.put(domain.scope, {
    id: 'capability-native-snapshot',
    type: 'capability',
    fields: { name: 'Deploy', baseRiskLevel: 1, reversible: true, entities: ['entity-native-founder'] },
  })
  const record = await domain.lifecycle.propose(domain.scope, {
    id: 'decision-native-snapshot',
    title: 'Native snapshot',
    selectedAction: 'Deploy snapshot',
    actorId: 'entity-native-founder',
    capabilityId: 'capability-native-snapshot',
    policyIds: [policy.id],
    processDefinitionId: DECISION_LIFECYCLE_PROCESS.id,
    policyChecks: [{ policy: policy.id, result: 'pass' }],
  })
  assert.match(String(record.fields.policySnapshotVersion), /^sha256:[0-9a-f]{64}$/)
  const snapshot = record.fields.policySnapshot as Record<string, unknown>
  assert.deepEqual(snapshot.revisions, [{ id: policy.id, revision: policy.updatedAt }])
  assert.deepEqual(snapshot.checks, [{ policy: policy.id, result: 'pass' }])
  assert.deepEqual(record.fields.process, {
    id: DECISION_LIFECYCLE_PROCESS.id,
    name: DECISION_LIFECYCLE_PROCESS.name,
    version: DECISION_LIFECYCLE_PROCESS.version,
  })
  assert.equal((record.fields.audit as unknown[]).length, 1)
})

test('a kernel refusal refuses approval and records approval-refused in the native audit trail', async () => {
  const value = await fixture(() => ({ authorized: false, recommendation: 'reject', reasons: ['policy denies deploy'] }))
  const decision = await proposed(value)
  await assert.rejects(
    value.lifecycle.approve(value.scope, decision.id, { approvedBy: APPROVER, human: true }),
    /kernel did not authorize/,
  )
  const stored = await value.repository.get(value.scope, 'decision', decision.id)
  assert.equal(stored?.fields.status, 'proposed')
  const audit = stored?.fields.audit as Array<{ event: string; detail?: string }>
  assert.equal(audit.at(-1)?.event, 'approval-refused')
  assert.match(audit.at(-1)?.detail ?? '', /policy denies deploy/)
  assert.equal(stored?.fields.approvalRecord, undefined)
})

test('approval refuses a fingerprint that does not cover the stored action and policy snapshot', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  const current = expectedActionFingerprint(decision)
  assert.notEqual(current, null)
  await assert.rejects(
    value.lifecycle.approve(value.scope, decision.id, {
      approvedBy: APPROVER,
      human: true,
      expectedFingerprint: current!,
      expectedPolicySnapshotVersion: 'sha256:different',
    }),
    /policy versions changed/,
  )
  const unapproved = await value.repository.get(value.scope, 'decision', decision.id)
  assert.equal(unapproved?.fields.status, 'proposed')
  assert.equal((unapproved?.fields.audit as unknown[]).length, 2)
})

test('execution refuses a changed decision and a mismatched approval fingerprint', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  const fingerprint = expectedActionFingerprint(decision)
  const approved = await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: decisionActionFingerprint({
      decisionId: decision.id,
      selectedAction: String(decision.fields.selectedAction),
      policySnapshotVersion: String(decision.fields.policySnapshotVersion),
      riskLevel: 2,
      requiredApproval: true,
    }),
  })
  assert.equal(approved.fields.status, 'approved')
  const approvalRecord = approved.fields.approvalRecord as Record<string, unknown>
  assert.match(String(approvalRecord.actionFingerprint), /^sha256:[0-9a-f]{64}$/)

  await assert.rejects(
    value.lifecycle.execute(value.scope, decision.id, {
      executedBy: EXECUTOR,
      human: true,
      expectedFingerprint: 'sha256:not-the-approval',
    }),
    /does not match the stored binding/,
  )

  // Change the action after approval. The stored approval no longer covers it.
  await value.repository.put(value.scope, {
    id: decision.id,
    type: 'decision',
    fields: { ...approved.fields, selectedAction: 'Set controller batch size to 900' },
  })
  await assert.rejects(
    value.lifecycle.execute(value.scope, decision.id, { executedBy: EXECUTOR, human: true }),
    /approval fingerprint no longer covers it/,
  )
  assert.ok(fingerprint !== null)
})

test('execution records the approved fingerprint, policy snapshot and outcome in the native store', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: expectedActionFingerprint(decision)!,
  })
  const executed = await value.lifecycle.execute(value.scope, decision.id, {
    executedBy: EXECUTOR,
    human: true,
  })
  assert.equal(executed.fields.status, 'executed')
  const audit = executed.fields.executionAudit as Record<string, unknown>
  assert.equal(audit.executorId, EXECUTOR)
  assert.equal(audit.policySnapshotVersion, decision.fields.policySnapshotVersion)
  assert.match(String(audit.actionFingerprint), /^sha256:[0-9a-f]{64}$/)
  assert.equal(audit.outcome, 'succeeded')
  assert.ok(typeof audit.startedAt === 'string' && typeof audit.completedAt === 'string')
})

test('the default console actions and reads use the native store end to end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qs-native-decisions-'))
  roots.push(root)
  const env = { ...process.env, QUICKSILVER_NATIVE_DECISION_STORE_DIR: root, NODE_TEST_CONTEXT: '1' }
  const domain = openNativeDecisionDomain({ principalId: PROPOSER, principalKind: 'human' }, env)
  await ensureDecisionProcess(domain)
  const fighter = await fixture()
  for (const record of await fighter.repository.list(fighter.scope, 'entity')) {
    await domain.repository.put(domain.scope, { id: record.id, type: 'entity', fields: record.fields })
  }
  for (const record of await fighter.repository.list(fighter.scope, 'capability')) {
    await domain.repository.put(domain.scope, { id: record.id, type: 'capability', fields: record.fields })
  }
  for (const record of await fighter.repository.list(fighter.scope, 'policy')) {
    await domain.repository.put(domain.scope, { id: record.id, type: 'policy', fields: record.fields })
  }
  for (const record of await fighter.repository.list(fighter.scope, 'evidence')) {
    await domain.repository.put(domain.scope, { id: record.id, type: 'evidence', fields: record.fields })
  }
  const decision = await proposed({ ...fighter, repository: domain.repository, lifecycle: domain.lifecycle, scope: domain.scope }, 'decision-native-e2e')
  const fingerprint = expectedActionFingerprint(decision)!
  const approver = openNativeDecisionDomain({ principalId: APPROVER, principalKind: 'human' }, env)
  const executor = openNativeDecisionDomain({ principalId: EXECUTOR, principalKind: 'human' }, env)

  const approved = await applyNativeDecisionAction(approver, {
    decisionId: decision.id,
    action: 'approve',
    comment: 'Reviewed the deploy plan.',
    expectedActionFingerprint: fingerprint,
  })
  assert.equal(approved.fields.status, 'approved')
  const executed = await executeNativeDecision(executor, decision.id)
  assert.equal(executed.fields.status, 'executed')

  const reads = nativeLocalCompanyReads({ principalId: PROPOSER, principalKind: 'human' })
  // The local adapter opens its own domain from the environment.
  process.env.QUICKSILVER_NATIVE_DECISION_STORE_DIR = root
  try {
    const list = await reads.listDecisions({ statuses: [], limit: 10 })
    assert.equal(list.source, 'native')
    assert.equal(list.decisions.some((row) => row.id === decision.id && row.status === 'executed'), true)
    const detail = await reads.getDecision(decision.id, { id: PROPOSER })
    assert.equal(detail?.source, 'native')
    assert.equal(detail?.status, 'executed')
    assert.match(String(detail?.approvalFingerprint), /^sha256:[0-9a-f]{64}$/)
    assert.deepEqual(detail?.policyChecks, [{ policy: 'policy-deploy', result: 'pass' }])
  } finally {
    delete process.env.QUICKSILVER_NATIVE_DECISION_STORE_DIR
  }
})

test('rollback is proposed natively by a different human and keeps the parent in rollback-proposed', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: expectedActionFingerprint(decision)!,
  })
  await value.lifecycle.execute(value.scope, decision.id, { executedBy: EXECUTOR, human: true })
  const rollback = await value.lifecycle.rollback(value.scope, decision.id, {
    requestedBy: ROLLBACKER,
    human: true,
    reason: 'Downtime moved the wrong way after execution.',
    deviation: { detected: true },
  })
  assert.equal(rollback.fields.kind, 'rollback')
  assert.equal(rollback.fields.status, 'proposed')
  const parent = await value.repository.get(value.scope, 'decision', decision.id)
  assert.equal(parent?.fields.status, 'rollback-proposed')
})

test('the native domain refuses a rollback proposed by the approver (separation of duties intact)', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: expectedActionFingerprint(decision)!,
  })
  await value.lifecycle.observe(value.scope, decision.id, {
    observedBy: EXECUTOR,
    human: true,
    note: 'Downtime rose after the change.',
    deviation: true,
  })
  await assert.rejects(
    rollbackNativeDecision(
      {
        repository: value.repository,
        lifecycle: value.lifecycle,
        scope: { ...value.scope, principalId: APPROVER },
        tenantId: TENANT,
        soleOperator: false,
      },
      decision.id,
      'Approver tried to roll back their own approval.',
    ),
    /cannot also request its rollback/,
  )
})

test('observe records a native metric deviation and unlocks a rollback', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: expectedActionFingerprint(decision)!,
  })
  await value.lifecycle.execute(value.scope, decision.id, { executedBy: EXECUTOR, human: true })
  const observer = domainOf(value, ROLLBACKER)

  // No metric and no explicit deviation: there is nothing to record.
  const before = await value.repository.get(value.scope, 'decision', decision.id)
  const empty = await observeNativeDecision(observer, decision.id)
  assert.equal(empty.observed, null)
  assert.equal(empty.deviationDetected, false)
  assert.deepEqual(empty.record.fields.observations, before?.fields.observations)

  await value.repository.put(value.scope, {
    id: 'metric-downtime',
    type: 'metric',
    fields: { name: 'Weekly downtime', value: 14, baseline: 10, unit: 'hours', direction: 'lower-better' },
  })
  const observed = await observeNativeDecision(observer, decision.id)
  assert.deepEqual(observed.observed, { metric: 'Weekly downtime', unit: 'hours', baseline: 10, value: 14, delta: 4, pctChange: 40 })
  assert.equal(observed.deviationDetected, true)
  assert.match(observed.diagnosis, /High-confidence evidence contradicts the change/)
  assert.equal(observed.recommendedRollback?.summary, 'Roll back the change and inspect the underlying cause.')

  const stored = await value.repository.get(value.scope, 'decision', decision.id)
  assert.equal(stored?.fields.status, 'executed')
  assert.match(recordedDeviation(stored!)?.note ?? '', /moved 40.0% in the wrong direction/)
  const audit = stored?.fields.audit as Array<{ event: string }>
  assert.equal(audit.at(-1)?.event, 'deviation-observed')

  const rollback = await rollbackNativeDecision(observer, decision.id, 'Weekly downtime rose.')
  assert.equal(rollback.fields.status, 'proposed')
  const deviation = rollback.fields.deviation as Record<string, unknown>
  assert.equal(deviation.detected, true)
})

test('a native rollback refuses when no observation recorded a deviation', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: expectedActionFingerprint(decision)!,
  })
  await value.lifecycle.execute(value.scope, decision.id, { executedBy: EXECUTOR, human: true })

  await assert.rejects(
    rollbackNativeDecision(domainOf(value, ROLLBACKER), decision.id, 'No observation yet.'),
    /has no observed deviation/,
  )
  const stored = await value.repository.get(value.scope, 'decision', decision.id)
  assert.equal(stored?.fields.status, 'executed')
})

test('resume re-runs the kernel and auto-approves a decision it calls autonomous', async () => {
  const value = await fixture()
  const decision = await proposed(value)

  const resumed = await resumeNativeDecision(domainOf(value, PROPOSER), decision.id)
  assert.equal(resumed.record.fields.status, 'approved')
  assert.deepEqual(resumed.transition, { id: 'approve', from: 'proposed', to: 'approved' })
  assert.equal(resumed.recommendation, 'execute-autonomously')
  assert.deepEqual(resumed.record.fields.process, {
    id: DECISION_LIFECYCLE_PROCESS.id,
    name: DECISION_LIFECYCLE_PROCESS.name,
    version: DECISION_LIFECYCLE_PROCESS.version,
  })
  const audit = resumed.record.fields.audit as Array<{ event: string }>
  assert.equal(audit.at(-1)?.event, 'auto-approved')
})

test('resume refuses a decision the kernel does not call autonomous', async () => {
  const value = await fixture()
  await value.repository.put(value.scope, {
    id: 'capability-risky',
    type: 'capability',
    fields: {
      name: 'Change production',
      baseRiskLevel: 5,
      reversible: false,
      operationalImpact: 5,
      uncertainty: 5,
      customerFacing: true,
      entities: [PROPOSER],
    },
  })
  const decision = await value.lifecycle.propose(value.scope, {
    id: 'decision-risky',
    title: 'Change production',
    selectedAction: 'Change production',
    actorId: PROPOSER,
    capabilityId: 'capability-risky',
    policyIds: ['policy-deploy'],
    evidenceIds: ['evidence-benchmark'],
    riskLevel: 5,
    requiredApproval: true,
  })

  await assert.rejects(
    resumeNativeDecision(domainOf(value, PROPOSER), decision.id),
    /needs a human approval/,
  )
  const stored = await value.repository.get(value.scope, 'decision', decision.id)
  assert.equal(stored?.fields.status, 'proposed')
})

test('resume refuses a decision that is no longer proposed', async () => {
  const value = await fixture()
  const decision = await proposed(value)
  await value.lifecycle.approve(value.scope, decision.id, {
    approvedBy: APPROVER,
    human: true,
    expectedFingerprint: expectedActionFingerprint(decision)!,
  })

  await assert.rejects(
    resumeNativeDecision(domainOf(value, PROPOSER), decision.id),
    /only a proposed decision can be resumed/,
  )
})

test('every decision-domain path uses native storage and carries no Sanity client, GROQ or token', () => {
  const files = [
    './native-decision-store.ts',
    './native-plan.ts',
    './native-reads.ts',
    './native-company-reads.ts',
    './nqc-approval.ts',
    './decision-audit.ts',
    './decision-fingerprint.ts',
    './decision-actions.ts',
    './process-engine.ts',
    './native-operator-store.ts',
    './native-operator-http.ts',
    '../app/api/plan/route.ts',
    '../app/api/decisions/route.ts',
    '../app/api/decisions/[id]/route.ts',
    '../app/api/decisions/[id]/action/route.ts',
    '../app/api/decisions/[id]/execute/route.ts',
    '../app/api/decisions/[id]/observe/route.ts',
    '../app/api/decisions/[id]/resume/route.ts',
    '../app/api/decisions/[id]/rollback/route.ts',
    '../app/api/decisions/[id]/audit/route.ts',
    '../app/api/operator/queue/route.ts',
    '../app/api/operator/calendar/route.ts',
    '../app/api/operator/reviews/route.ts',
    '../app/api/dashboard/overview/route.ts',
    '../app/api/inbox/route.ts',
    '../app/decisions/page.tsx',
    '../components/decision-detail.tsx',
    '../../../quicksilver/engine/decisionLifecycle.ts',
    '../../../quicksilver/host/server.ts',
    '../../../quicksilver/host/kernel-authorize.ts',
    '../../studio/seed/native.ts',
    '../../studio/seed/decisions.ts',
    '../../studio/scripts/demo-seed-decisions.ts',
    '../../studio/lib/demo-decisions.ts',
  ]
  const forbidden = [
    '@sanity/client',
    '@sanity/',
    "from 'sanity'",
    'getSanityClient',
    'requireStudioSanityClient',
    'sanity-client',
    'SANITY_READ_TOKEN',
    'SANITY_WRITE_TOKEN',
    'SANITY_AUTH_TOKEN',
    'SANITY_DEPLOY_TOKEN',
    'client.fetch(',
    '*[_type',
    'createOrReplace',
    'createIfNotExists',
  ]
  for (const file of files) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const token of forbidden) {
      assert.equal(source.includes(token), false, `${file} still references ${token}`)
    }
  }

  const storeSource = readFileSync(new URL('./native-decision-store.ts', import.meta.url), 'utf8')
  for (const symbol of [
    'FileStore',
    'TenantRepository',
    'DecisionLifecycle',
    'ensureDecisionProcess',
    'applyNativeDecisionAction',
    'executeNativeDecision',
    'observeNativeDecision',
    'resumeNativeDecision',
    'rollbackNativeDecision',
  ]) {
    assert.match(storeSource, new RegExp(symbol), `native-decision-store.ts must keep ${symbol}`)
  }
  for (const route of [
    '../app/api/decisions/[id]/action/route.ts',
    '../app/api/decisions/[id]/execute/route.ts',
    '../app/api/decisions/[id]/observe/route.ts',
    '../app/api/decisions/[id]/resume/route.ts',
    '../app/api/decisions/[id]/rollback/route.ts',
  ]) {
    const source = readFileSync(new URL(route, import.meta.url), 'utf8')
    assert.match(source, /native-decision-store/, `${route} must use the native decision store`)
  }
  for (const route of [
    '../app/api/decisions/route.ts',
    '../app/api/decisions/[id]/route.ts',
    '../app/api/decisions/[id]/audit/route.ts',
  ]) {
    const source = readFileSync(new URL(route, import.meta.url), 'utf8')
    assert.match(source, /companyModelReads/, `${route} must read through the native seam`)
  }
})
