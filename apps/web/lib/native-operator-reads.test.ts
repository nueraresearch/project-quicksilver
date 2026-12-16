/**
 * The operator read models are native, tenant-scoped and durable.
 *
 * These cases prove:
 * - the queue's four buckets come from native decisions, commitments and
 *   scheduled items, including the native `proposed` state;
 * - a calendar item and a review persist across a reopen and stay invisible to
 *   another tenant;
 * - the inbox's decision inputs are native, with the exact approval fingerprint
 *   and a real staleness check against the stored policy snapshot;
 * - the dashboard's counts, metrics and experiments are native;
 * - the entity directory joins the full native entity record;
 * - a missing principal and an unconfigured Sanity source refuse rather than
 *   returning an empty view.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { FileStore as CmsFileStore } from '@quicksilver/strapi-plugin-quicksilver/cms/file-store.ts'
import { createRepositories } from '@quicksilver/strapi-plugin-quicksilver/cms/repositories.ts'
import { FileStore as OntologyFileStore, TenantRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'

import { nativeLocalCompanyReads, openNativeDecisionDomain } from './native-decision-store.ts'
import { openNativeOperatorStore } from './native-operator-store.ts'
import { nativeOperatorReads, operatorReads, operatorRefusal } from './operator-reads.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const TENANT = 'tenant-operator'
const OTHER_TENANT = 'tenant-other'
const NOW = Date.parse('2026-06-01T12:00:00.000Z')

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qs-native-operator-'))
  roots.push(dir)
  return dir
}

function envFor(dir: string, overrides: Record<string, string | undefined> = {}) {
  return {
    ...process.env,
    QUICKSILVER_NATIVE_DATA_DIR: dir,
    QUICKSILVER_NATIVE_DECISION_STORE_DIR: undefined,
    QUICKSILVER_NATIVE_OPERATOR_STORE_DIR: undefined,
    QUICKSILVER_TENANT_ID: TENANT,
    QUICKSILVER_READ_SOURCE: undefined,
    QUICKSILVER_DECISION_SOURCE: undefined,
    QUICKSILVER_OPERATOR_SOURCE: undefined,
    QUICKSILVER_OPERATOR_STORE: undefined,
    QS_SANITY_MOCK: undefined,
    ...overrides,
  }
}

function cms(dir: string) {
  const store = new CmsFileStore({ root: dir })
  return { store, repositories: createRepositories(store) }
}

function ontology(dir: string) {
  return new TenantRepository(new OntologyFileStore(dir))
}

async function seedOperatorRecords(dir: string) {
  const { repositories } = cms(dir)
  const actor = { actorId: 'entity-operator' }
  await repositories.CommitmentRepository.create(
    TENANT,
    { title: 'Send the revised plan', direction: 'i-owe', status: 'open', dueAt: new Date(NOW - 86_400_000).toISOString(), createdAt: new Date(NOW - 5 * 86_400_000).toISOString() },
    { ...actor, id: 'commitment-overdue' },
  )
  await repositories.CommitmentRepository.create(
    TENANT,
    { title: 'Vendor returns pricing', direction: 'they-owe', status: 'open', checkBackAt: new Date(NOW - 3_600_000).toISOString(), createdAt: new Date(NOW - 2 * 86_400_000).toISOString() },
    { ...actor, id: 'commitment-waiting' },
  )
  await repositories.CommitmentRepository.create(
    TENANT,
    { title: 'Renew the certificate', direction: 'i-owe', status: 'open', dueAt: new Date(NOW + 2 * 86_400_000).toISOString() },
    { ...actor, id: 'commitment-soon' },
  )
  await repositories.ScheduledItemRepository.create(
    TENANT,
    { title: 'Weekly review', kind: 'review-block', startsAt: new Date(NOW + 3 * 86_400_000).toISOString(), status: 'upcoming' },
    { ...actor, id: 'scheduled-weekly' },
  )
  await repositories.MetricRepository.create(TENANT, { name: 'Cycle time', value: 4, unit: 'days', baseline: 6, direction: 'lower-better' }, { ...actor, id: 'metric-cycle' })
  await repositories.ExperimentRepository.create(TENANT, { experimentId: 'experiment-pricing', hypothesis: 'Shorter trials convert better.', status: 'running', budgetUsd: 250 }, { ...actor, id: 'experiment-row-1' })
}

async function seedDecisions(dir: string) {
  const repository = ontology(dir)
  const scope = { tenantId: TENANT, principalId: 'entity-operator' }
  const policy = await repository.put(scope, {
    id: 'policy-ops',
    type: 'policy',
    fields: { name: 'Operations policy', effect: 'allow', priority: 10, rules: { scope: 'ops' } },
  })
  await repository.put(scope, {
    id: 'decision-current',
    type: 'decision',
    fields: {
      title: 'Change the controller parameter',
      description: 'Reduce downtime.',
      selectedAction: 'Set batch size to 250',
      status: 'proposed',
      riskLevel: 2,
      requiredApproval: true,
      proposedBy: 'entity-founder',
      policySnapshotVersion: 'sha256:snapshot-current',
      policySnapshot: { revisions: [{ id: policy.id, revision: policy.updatedAt }] },
    },
  })
  await repository.put(scope, {
    id: 'decision-stale',
    type: 'decision',
    fields: {
      title: 'Retire the legacy queue',
      selectedAction: 'Delete the legacy queue',
      status: 'proposed',
      riskLevel: 3,
      requiredApproval: true,
      proposedBy: 'entity-founder',
      policySnapshotVersion: 'sha256:snapshot-stale',
      policySnapshot: { revisions: [{ id: policy.id, revision: '2000-01-01T00:00:00.000Z' }] },
    },
  })
  await repository.put(scope, {
    id: 'decision-executed',
    type: 'decision',
    fields: { title: 'Already done', status: 'executed', riskLevel: 1, requiredApproval: false },
  })
}

test('the native queue builds all four buckets from native records', async () => {
  const dir = root()
  await seedOperatorRecords(dir)
  await seedDecisions(dir)

  const queue = await nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, envFor(dir)).queue(NOW)

  assert.equal(queue.buckets.needsDecision.length, 2)
  assert.ok(queue.buckets.needsDecision.some((decision) => decision.id === 'decision-current'))
  assert.ok(!queue.buckets.needsDecision.some((decision) => decision.id === 'decision-executed'))
  assert.equal(queue.buckets.needsAction.length, 2)
  assert.equal(queue.buckets.needsAction[0]?.id, 'commitment-overdue')
  assert.equal(queue.buckets.waitingOnOthers.length, 1)
  assert.equal(queue.buckets.waitingOnOthers[0]?.direction, 'they-owe')
  assert.ok(queue.buckets.upcoming.some((item) => item.direction === 'scheduled' && /weekly review/i.test(item.title)))
  assert.ok(queue.buckets.upcoming.some((item) => item.id === 'commitment-soon'))
  assert.equal(queue.counts.total, 5)
})

test('another tenant sees the empty state on every surface, never the first tenant records', async () => {
  const dir = root()
  await seedOperatorRecords(dir)
  await seedDecisions(dir)

  const empty = nativeOperatorReads(
    { principalId: 'entity-other', principalKind: 'human' },
    envFor(dir, { QUICKSILVER_TENANT_ID: OTHER_TENANT }),
  )
  const [queue, calendar, reviews, overview, attention] = await Promise.all([
    empty.queue(NOW),
    empty.calendar({}),
    empty.reviews(),
    empty.overview(),
    empty.attention(),
  ])

  assert.equal(queue.buckets.needsDecision.length, 0)
  assert.equal(queue.buckets.needsAction.length, 0)
  assert.equal(queue.buckets.waitingOnOthers.length, 0)
  assert.equal(queue.counts.total, 0)
  // The empty tenant keeps each surface's documented empty state, not a
  // different shape: an empty calendar, no dashboard counts, no inbox cards,
  // and the same live review preview the populated tenant would see first.
  assert.deepEqual(calendar, { items: [], count: 0 })
  assert.equal(overview.decisionCounts.total, 0)
  assert.deepEqual(overview.recentDecisions, [])
  assert.deepEqual(overview.metrics, [])
  assert.deepEqual(attention.decisions, [])
  assert.deepEqual(attention.fingerprints, {})
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0]?.id, 'preview-daily')
})

test('an unopenable native store refuses every surface instead of an empty view', async () => {
  const dir = root()
  const notADirectory = join(dir, 'operator-store')
  writeFileSync(notADirectory, 'not a data directory')

  const reads = nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, envFor(notADirectory))
  const surfaces = {
    queue: () => reads.queue(NOW),
    calendar: () => reads.calendar({}),
    reviews: () => reads.reviews(),
    overview: () => reads.overview(),
    attention: () => reads.attention(),
  }
  for (const [name, run] of Object.entries(surfaces)) {
    await assert.rejects(run, `${name} fails closed when the native store cannot be opened`)
  }

  // The routes turn that read failure into one refusal shape and never into a
  // 200 with empty lists.
  const refusal = operatorRefusal('native', new Error('ENOTDIR'))
  assert.equal(refusal.status, 503)
  assert.deepEqual(refusal.body, {
    error: 'Could not load the operator records from the native store.',
    code: 'native-unavailable',
  })
  for (const path of [
    '../app/api/operator/queue/route.ts',
    '../app/api/operator/calendar/route.ts',
    '../app/api/operator/reviews/route.ts',
    '../app/api/dashboard/overview/route.ts',
  ]) {
    const route = readFileSync(new URL(path, import.meta.url), 'utf8')
    assert.match(route, /operatorRefusal\(/, `${path} maps a store failure to the refusal`)
  }
})

test('a calendar item and a review persist natively across a reopen', async () => {
  const dir = root()
  const env = envFor(dir)
  const reads = nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, env)

  const startsAt = new Date(NOW + 86_400_000).toISOString()
  const stored = await reads.schedule({
    id: 'scheduled-persisted',
    title: 'Board check-in',
    kind: 'meeting',
    startsAt,
    endsAt: null,
    allDay: false,
    recurrence: null,
    linkedCommitmentId: null,
    linkedDecisionId: null,
    linkedContactId: null,
    notes: 'Agenda in the shared doc.',
    status: 'upcoming',
    createdBy: 'entity-operator',
    createdAt: new Date(NOW).toISOString(),
  })
  assert.equal(stored.id, 'scheduled-persisted')
  assert.equal(stored.createdBy, 'entity-operator')

  const review = await reads.createReview('daily')
  assert.match(String(review.id), /^review-\d+$/)

  // A new store instance over the same directory is what a later request sees.
  const reopened = nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, env)
  const calendar = await reopened.calendar({})
  assert.deepEqual(calendar.items.map((item) => item.id), ['scheduled-persisted'])
  assert.equal(calendar.count, 1)

  const reviews = await reopened.reviews()
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0]?.id, review.id)
  assert.equal(reviews[0]?.generatedBy, 'system:review-engine')

  const other = await nativeOperatorReads(
    { principalId: 'entity-other', principalKind: 'human' },
    envFor(dir, { QUICKSILVER_TENANT_ID: OTHER_TENANT }),
  ).calendar({})
  assert.equal(other.items.length, 0)
})

test('the inbox decision inputs carry the native fingerprint and a real staleness check', async () => {
  const dir = root()
  await seedDecisions(dir)

  const attention = await nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, envFor(dir)).attention()
  const current = attention.decisions.find((decision) => decision.id === 'decision-current')
  const stale = attention.decisions.find((decision) => decision.id === 'decision-stale')

  assert.equal(current?.stale, false)
  assert.equal(stale?.stale, true)
  assert.match(String(attention.fingerprints['decision-current']), /^sha256:[0-9a-f]{64}$/)
  assert.equal(attention.decisions.some((decision) => decision.id === 'decision-executed'), false)
})

test('the dashboard summarizes native decisions, metrics and experiments', async () => {
  const dir = root()
  await seedOperatorRecords(dir)
  await seedDecisions(dir)

  const overview = await nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, envFor(dir)).overview()
  assert.equal(overview.decisionCounts.total, 3)
  assert.equal(overview.decisionCounts.awaitingApproval, 2)
  assert.equal(overview.decisionCounts.executed, 1)
  assert.deepEqual(overview.recentDecisions.map((decision) => decision.id).sort(), ['decision-current', 'decision-executed', 'decision-stale'])
  assert.equal(overview.metrics[0]?.id, 'metric-cycle')
  assert.equal(overview.metrics[0]?.name, 'Cycle time')
  assert.equal(overview.experiments[0]?.id, 'experiment-pricing')
  assert.equal(overview.experiments[0]?.budgetUsd, 250)
})

test('the entity directory joins the full native entity record', async () => {
  const dir = root()
  const repository = ontology(dir)
  const scope = { tenantId: TENANT, principalId: 'entity-operator' }
  await repository.put(scope, { id: 'department-ops', type: 'department', fields: { name: 'Operations' } })
  await repository.put(scope, { id: 'entity-boss', type: 'entity', fields: { name: 'Boss', kind: 'human' } })
  await repository.put(scope, { id: 'capability-deploy', type: 'capability', fields: { name: 'Deploy', baseRiskLevel: 2, entities: ['entity-operator'] } })
  await repository.put(scope, {
    id: 'entity-operator',
    type: 'entity',
    fields: {
      name: 'Operator',
      kind: 'human',
      departments: ['department-ops'],
      reportsTo: 'entity-boss',
      capabilities: ['capability-deploy'],
      availability: 'on-call',
      riskProfile: 3,
      costProfile: 'medium',
    },
  })

  process.env.QUICKSILVER_NATIVE_DECISION_STORE_DIR = dir
  process.env.QUICKSILVER_TENANT_ID = TENANT
  try {
    const company = await nativeLocalCompanyReads({ principalId: 'entity-operator', principalKind: 'human' }).listCompany()
    const entity = company.entities.find((row) => row.id === 'entity-operator')
    assert.equal(entity?.department, 'Operations')
    assert.equal(entity?.reportsTo?.name, 'Boss')
    assert.deepEqual(entity?.capabilities, [{ id: 'capability-deploy', name: 'Deploy' }])
    assert.equal(entity?.availability, 'on-call')
    assert.equal(entity?.riskProfile, 3)
    assert.equal(entity?.costProfile, 'medium')
  } finally {
    delete process.env.QUICKSILVER_NATIVE_DECISION_STORE_DIR
    delete process.env.QUICKSILVER_TENANT_ID
  }
})

test('a missing principal and a named Sanity source refuse', async () => {
  const dir = root()
  await assert.rejects(
    () => nativeOperatorReads({ principalId: '  ', principalKind: 'human' }, envFor(dir)).queue(NOW),
    /authenticated principal/i,
  )

  for (const selector of ['QUICKSILVER_READ_SOURCE', 'QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_OPERATOR_SOURCE', 'QUICKSILVER_OPERATOR_STORE']) {
    const configured = operatorReads(
      { principalId: 'entity-operator', principalKind: 'human' },
      envFor(dir, { [selector]: 'sanity' }),
    )
    assert.equal(configured.ok, false, selector)
    if (!configured.ok) {
      assert.equal(configured.status, 503, selector)
      assert.equal(configured.body.code, 'sanity-read-retired', selector)
      assert.match(configured.body.error, /sanity is retired|adapter has been retired/i, selector)
    }
  }

  const native = operatorReads({ principalId: 'entity-operator', principalKind: 'human' }, envFor(dir))
  assert.equal(native.ok, true)
  if (native.ok) assert.equal(native.reads.source, 'native')
})

test('legacy Sanity selectors fail closed on the direct decision and operator stores', () => {
  const dir = root()
  for (const selector of ['QUICKSILVER_READ_SOURCE', 'QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_OPERATOR_SOURCE', 'QUICKSILVER_OPERATOR_STORE']) {
    const env = envFor(dir, { [selector]: 'sanity' })
    assert.throws(
      () => openNativeOperatorStore({ principalId: 'entity-operator', principalKind: 'human' }, env),
      /sanity is retired/,
      `${selector} closes the operator store`,
    )
    assert.throws(
      () => openNativeDecisionDomain({ principalId: 'entity-operator', principalKind: 'human' }, env),
      /sanity is retired/,
      `${selector} closes the decision store`,
    )
  }
})

test('dashboard totals, recent rows, metrics, experiments and attention keep their limits and ordering as native data grows', async () => {
  const dir = root()
  const { repositories } = cms(dir)
  const actor = { actorId: 'entity-operator' }

  let tick = 0
  const seed = new TenantRepository(new OntologyFileStore(dir), { now: () => new Date(NOW + tick++ * 1_000) })
  const scope = { tenantId: TENANT, principalId: 'entity-operator' }
  for (let index = 0; index < 65; index++) {
    const id = String(index).padStart(2, '0')
    await seed.put(scope, {
      id: `decision-${id}`,
      type: 'decision',
      fields: { title: `Decision ${id}`, selectedAction: `act ${id}`, status: 'proposed', riskLevel: 2, requiredApproval: true },
    })
  }
  for (let index = 0; index < 12; index++) {
    const id = String(index).padStart(2, '0')
    await repositories.MetricRepository.create(
      TENANT,
      { name: `Metric ${id}`, value: index, unit: 'count', updatedAt: new Date(NOW + index * 60_000).toISOString() },
      { ...actor, id: `metric-${id}` },
    )
    await repositories.ExperimentRepository.create(
      TENANT,
      { experimentId: `exp-${id}`, hypothesis: `Hypothesis ${id}`, status: 'running', startedAt: new Date(NOW + index * 60_000).toISOString() },
      { ...actor, id: `experiment-${id}` },
    )
  }

  const reads = nativeOperatorReads({ principalId: 'entity-operator', principalKind: 'human' }, envFor(dir))
  const [overview, attention, queue] = await Promise.all([reads.overview(), reads.attention(), reads.queue(NOW)])

  assert.equal(overview.decisionCounts.total, 65, 'decision counts cover every decision, not only the recent page')
  assert.equal(overview.decisionCounts.awaitingApproval, 65)
  assert.deepEqual(overview.recentDecisions.map((decision) => decision.id), Array.from({ length: 8 }, (_, index) => `decision-${String(64 - index).padStart(2, '0')}`))
  assert.deepEqual(overview.metrics.map((metric) => metric.id), Array.from({ length: 8 }, (_, index) => `metric-${String(11 - index).padStart(2, '0')}`))
  assert.deepEqual(overview.experiments.map((experiment) => experiment.id), Array.from({ length: 8 }, (_, index) => `exp-${String(11 - index).padStart(2, '0')}`))
  assert.equal(attention.decisions.length, 60, 'attention keeps the host path 60-decision window')
  assert.equal(attention.decisions[0]?.id, 'decision-64')
  assert.equal(attention.decisions.at(-1)?.id, 'decision-05')
  assert.equal(queue.buckets.needsDecision.length, 50, 'the queue keeps its 50-decision window')
  assert.equal(queue.buckets.needsDecision[0]?.id, 'decision-64')
})

test('every operator surface reads the native store, and the routes never reach Sanity', async () => {
  const dir = root()
  await seedOperatorRecords(dir)
  await seedDecisions(dir)
  const env = envFor(dir)
  const source = operatorReads({ principalId: 'entity-operator', principalKind: 'human' }, env)
  assert.equal(source.ok, true)
  if (!source.ok) return
  assert.equal(source.reads.source, 'native')
  assert.equal(source.reads.transport, 'local')

  const [queue, calendar, reviews, overview, attention] = await Promise.all([
    source.reads.queue(NOW),
    source.reads.calendar({}),
    source.reads.reviews(),
    source.reads.overview(),
    source.reads.attention(),
  ])
  assert.equal(queue.counts.needsDecision, 2)
  assert.equal(calendar.count, 1)
  assert.equal(calendar.items[0]?.id, 'scheduled-weekly')
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0]?.id, 'preview-daily')
  assert.equal(overview.decisionCounts.total, 3)
  assert.equal(overview.metrics[0]?.id, 'metric-cycle')
  assert.deepEqual(attention.decisions.map((decision) => decision.id).sort(), ['decision-current', 'decision-stale'])

  // The refusal writes nothing: the same surface still reads the same rows.
  const retired = operatorReads({ principalId: 'entity-operator', principalKind: 'human' }, { ...env, QUICKSILVER_READ_SOURCE: 'sanity' })
  assert.equal(retired.ok, false)
  if (!retired.ok) assert.equal(retired.body.code, 'sanity-read-retired')
  assert.equal((await source.reads.calendar({})).count, 1)

  for (const path of [
    '../app/api/operator/queue/route.ts',
    '../app/api/operator/calendar/route.ts',
    '../app/api/operator/reviews/route.ts',
    '../app/api/dashboard/overview/route.ts',
    '../app/api/dashboard/finance/route.ts',
    '../app/api/inbox/route.ts',
  ]) {
    const route = readFileSync(new URL(path, import.meta.url), 'utf8')
    assert.doesNotMatch(route, /sanity-client|sanity-operator-reads/, `${path} does not reach Sanity`)
    for (const forbidden of ['@sanity/client', '@sanity/', "from 'sanity'", 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'client.fetch(', '*[_type', 'createOrReplace', 'createIfNotExists', 'SANITY_READ_TOKEN', 'SANITY_WRITE_TOKEN', 'SANITY_AUTH_TOKEN', 'SANITY_DEPLOY_TOKEN']) {
      assert.equal(route.includes(forbidden), false, `${path} holds no ${forbidden}`)
    }
  }
  // The served pages are read models too: they read the routes, never a store.
  for (const path of [
    '../app/operator/queue/page.tsx',
    '../app/operator/calendar/page.tsx',
    '../app/operator/review/page.tsx',
    '../app/page.tsx',
  ]) {
    const page = readFileSync(new URL(path, import.meta.url), 'utf8')
    for (const forbidden of ['@sanity/client', '@sanity/', "from 'sanity'", 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'client.fetch(', '*[_type', 'createOrReplace', 'createIfNotExists', 'SANITY_READ_TOKEN', 'SANITY_WRITE_TOKEN', 'SANITY_AUTH_TOKEN', 'SANITY_DEPLOY_TOKEN']) {
      assert.equal(page.includes(forbidden), false, `${path} holds no ${forbidden}`)
    }
  }

  // The libs behind those routes hold no Sanity client either, so a route
  // cannot reach one through a helper.
  for (const path of [
    './operator-reads.ts',
    './operator-queue.ts',
    './native-operator-store.ts',
    './native-operator-http.ts',
    './business-dashboard.ts',
    './attention.ts',
    './native-finance-store.ts',
    './native-decision-store.ts',
    './native-entity-store.ts',
    './company-reads.ts',
    './native-reads.ts',
  ]) {
    const lib = readFileSync(new URL(path, import.meta.url), 'utf8')
    for (const forbidden of ['@sanity/client', '@sanity/', "from 'sanity'", 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'client.fetch(', '*[_type', 'createOrReplace', 'createIfNotExists', 'SANITY_READ_TOKEN', 'SANITY_WRITE_TOKEN', 'SANITY_AUTH_TOKEN', 'SANITY_DEPLOY_TOKEN']) {
      assert.equal(lib.includes(forbidden), false, `${path} holds no ${forbidden}`)
    }
  }

  // And the Sanity boundary ledger names none of them, so none can be added back.
  const allowlist = JSON.parse(readFileSync(new URL('./sanity-boundary.allowlist.json', import.meta.url), 'utf8')) as { entries: Array<{ path: string }> }
  for (const entry of allowlist.entries) {
    assert.doesNotMatch(entry.path, /operator|inbox|dashboard|attention|business-dashboard|finance/, `${entry.path} is not an operator read model`)
  }
})
