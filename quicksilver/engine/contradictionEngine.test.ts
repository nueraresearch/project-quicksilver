import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { ContradictionEngine } from './contradictionEngine.ts'
import { IDS, seedOntology, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

async function seeded() {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  await seedOntology(repository)
  return { repository, scope: seedScope(), engine: new ContradictionEngine(repository) }
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('an allow and a deny in one scope conflict, and a higher priority names the winner', async () => {
  const { engine, scope } = await seeded()
  const conflicts = await engine.detectPolicyConflicts(scope)
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].scope, 'production.parameter_changes')
  assert.equal(conflicts[0].blocking, false)
  assert.equal(conflicts[0].resolution, 'higher-priority-wins')
  assert.equal(conflicts[0].winningPolicyId, IDS.allowPolicy)
  assert.deepEqual(conflicts[0].policies.map((policy) => policy.id), [IDS.allowPolicy, IDS.denyPolicy])
})

test('equal top priority is an unresolved conflict, and scopes are kept apart', async () => {
  const { repository, engine, scope } = await seeded()
  await repository.put(scope, {
    id: 'policy-equal-deny',
    type: 'policy',
    fields: { name: 'Equal priority deny', effect: 'deny', priority: 7, rules: { scope: 'production.parameter_changes' } },
  })
  await repository.put(scope, {
    id: 'policy-finance-allow',
    type: 'policy',
    fields: { name: 'Finance allow', effect: 'allow', priority: 1, rules: { scope: 'finance.spend' } },
  })

  const conflicts = await engine.detectPolicyConflicts(scope)
  const production = conflicts.find((conflict) => conflict.scope === 'production.parameter_changes')
  assert.equal(production?.blocking, true)
  assert.equal(production?.resolution, 'equal-priority')
  assert.equal(production?.winningPolicyId, undefined)
  assert.equal(conflicts.some((conflict) => conflict.scope === 'finance.spend'), false)
})

test('review alongside allow is not a conflict, but a malformed policy refuses instead of being skipped', async () => {
  const { repository, engine, scope } = await seeded()
  const reviewOnly = seedScope({ tenantId: 'tenant-review-only' })
  await repository.put(reviewOnly, { id: 'policy-allow', type: 'policy', fields: { effect: 'allow', priority: 1, rules: { scope: 'ops' } } })
  await repository.put(reviewOnly, { id: 'policy-review', type: 'policy', fields: { effect: 'review', priority: 2, rules: { scope: 'ops' } } })
  assert.deepEqual(await engine.detectPolicyConflicts(reviewOnly), [])

  await repository.put(scope, { id: 'policy-broken', type: 'policy', fields: { effect: 'maybe', rules: { scope: 'ops' } } })
  await refuses(engine.detectPolicyConflicts(scope), 'invalid-input')
})

test('two measurements that disagree are reported with both sources', async () => {
  const { engine, scope } = await seeded()
  const findings = await engine.checkEvidenceConsistency(scope)
  assert.deepEqual(findings, [
    {
      metricId: IDS.metric,
      reason: 'disagreeing-measurements',
      values: [
        { evidenceId: IDS.measurement, value: 12, observedAt: '2026-08-30T00:00:00.000Z' },
        { evidenceId: IDS.otherMeasurement, value: 18, observedAt: '2026-08-31T00:00:00.000Z' },
      ],
    },
  ])
})

test('evidence that points at a metric outside the tenant refuses rather than being ignored', async () => {
  const { repository, engine, scope } = await seeded()
  await repository.put(scope, { id: 'evidence-orphan', type: 'evidence', fields: { kind: 'measurement', metric: 'metric-missing', content: { value: 4 } } })
  await refuses(engine.checkEvidenceConsistency(scope), 'unknown-record')
  await refuses(engine.detectMetricDrift(scope), 'unknown-record')
})

test('metric drift compares against the latest measurement and never invents a missing one', async () => {
  const { repository, engine, scope } = await seeded()
  await repository.put(scope, { id: 'metric-no-evidence', type: 'metric', fields: { name: 'No evidence', currentValue: 5 } })
  await repository.put(scope, { id: 'metric-no-value', type: 'metric', fields: { name: 'No current value' } })
  await repository.put(scope, { id: 'metric-exact', type: 'metric', fields: { name: 'Exact', currentValue: 18 } })
  await repository.put(scope, {
    id: 'evidence-exact',
    type: 'evidence',
    fields: { kind: 'measurement', metric: 'metric-exact', observedAt: '2026-08-31T00:00:00.000Z', content: { value: 18 } },
  })

  const findings = await engine.detectMetricDrift(scope)
  const byMetric = new Map(findings.map((finding) => [finding.metricId, finding]))

  const drift = byMetric.get(IDS.metric)
  assert.equal(drift?.reason, 'drift')
  assert.equal(drift?.reason === 'drift' ? drift.observedValue : undefined, 18)
  assert.equal(drift?.reason === 'drift' ? drift.evidenceId : undefined, IDS.otherMeasurement)
  assert.equal(drift?.reason === 'drift' ? drift.delta : undefined, -6)

  assert.equal(byMetric.get('metric-no-evidence')?.reason, 'no-evidence')
  assert.equal(byMetric.get('metric-no-value')?.reason, 'no-current-value')
  assert.equal(byMetric.get('metric-exact')?.reason, 'consistent')
})

test('a drift tolerance is explicit, and a negative one is refused', async () => {
  const { engine, scope } = await seeded()
  const tolerated = await engine.detectMetricDrift(scope, { tolerance: 6 })
  const metric = tolerated.find((finding) => finding.metricId === IDS.metric)
  assert.equal(metric?.reason, 'consistent')
  await refuses(engine.detectMetricDrift(scope, { tolerance: -1 }), 'invalid-input')
})
