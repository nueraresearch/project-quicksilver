/**
 * The console's operator read models through the native host API.
 *
 * These cases start a real host, point the console at it with a per-person
 * assertion key, and prove:
 * - a tenant with native C1 records and native decisions sees them in the
 *   queue, calendar, reviews, dashboard and attention list, with no local data
 *   directory configured (the local directory is a deliberately empty temp dir,
 *   so a local read would return nothing);
 * - a tenant with no records reads empty arrays and a review preview, not an
 *   error and not the first tenant's rows;
 * - a scheduled item and a review written through the console's host path are
 *   durable and invisible to the other tenant;
 * - the approval fingerprint is the host's, and the staleness check is real.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { createNativeHost } from '@quicksilver/strapi-plugin-quicksilver/host/server.ts'
import { digestToken } from '@quicksilver/strapi-plugin-quicksilver/host/config.ts'
import { FileStore as CmsFileStore } from '@quicksilver/strapi-plugin-quicksilver/cms/file-store.ts'
import { createRepositories } from '@quicksilver/strapi-plugin-quicksilver/cms/repositories.ts'
import { MemoryStore, TenantRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'

import { operatorReads } from './operator-reads.ts'

const TENANT = 'tenant-host-path'
const OTHER_TENANT = 'tenant-host-path-other'
const HUMAN = 'entity-founder-host'
const OTHER_HUMAN = 'entity-other-host'
const ASSERTION_KEY = `host-path-assertion-${'k'.repeat(32)}`
const TOKEN = {
  human: `host-path-human-${'h'.repeat(20)}`,
  other: `host-path-other-${'o'.repeat(20)}`,
}

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function dir(prefix: string): string {
  const created = mkdtempSync(join(tmpdir(), prefix))
  roots.push(created)
  return created
}

async function seedOperatorRecords(root: string) {
  const repositories = createRepositories(new CmsFileStore({ root }))
  const actor = { actorId: HUMAN }
  await repositories.CommitmentRepository.create(TENANT, {
    title: 'Send the revised plan',
    direction: 'i-owe',
    status: 'open',
    dueAt: '2026-06-02T00:00:00.000Z',
  }, { ...actor, id: 'commitment-host-path' })
  await repositories.ScheduledItemRepository.create(TENANT, {
    title: 'Weekly review',
    kind: 'review-block',
    startsAt: '2026-06-01T12:00:00.000Z',
    status: 'upcoming',
  }, { ...actor, id: 'scheduled-host-path' })
  await repositories.OperatorReviewRepository.create(TENANT, {
    title: 'Daily review',
    cadence: 'daily',
    periodStart: '2026-05-31T00:00:00.000Z',
    periodEnd: '2026-06-01T00:00:00.000Z',
    summary: 'One thing needs you.',
    highlights: [],
    metrics: { pendingDecisionsCount: 1 },
    generatedAt: '2026-06-01T00:00:00.000Z',
    generatedBy: HUMAN,
  }, { ...actor, id: 'review-host-path' })
  await repositories.MetricRepository.create(TENANT, {
    name: 'Net revenue',
    value: 12500,
    unit: 'usd',
    direction: 'higher-better',
  }, { ...actor, id: 'metric-host-path' })
  await repositories.ExperimentRepository.create(TENANT, {
    experimentId: 'exp-host-path',
    hypothesis: 'A shorter onboarding lifts activation.',
    status: 'running',
    budgetUsd: 500,
  }, { ...actor, id: 'experiment-host-path' })
}

async function makeHost() {
  const dataDir = dir('qs-host-path-')
  const operatorDir = dir('qs-host-path-operator-')
  const localDir = dir('qs-host-path-local-')
  await seedOperatorRecords(operatorDir)

  const repository = new TenantRepository(new MemoryStore())
  const scope = { tenantId: TENANT, principalId: HUMAN }
  const policy = await repository.put(scope, {
    id: 'policy-host-path',
    type: 'policy',
    fields: { name: 'Operations policy', effect: 'allow', priority: 10, rules: { scope: 'ops' } },
  })
  await repository.put(scope, {
    id: 'decision-host-path',
    type: 'decision',
    fields: {
      title: 'Change the controller parameter',
      selectedAction: 'Set batch size to 250',
      status: 'proposed',
      riskLevel: 2,
      requiredApproval: true,
      proposedBy: HUMAN,
      policySnapshotVersion: 'sha256:host-path',
      policySnapshot: { revisions: [{ id: policy.id, revision: policy.updatedAt }] },
    },
  })
  await repository.put(scope, {
    id: 'decision-stale-path',
    type: 'decision',
    fields: {
      title: 'Retire the legacy queue',
      selectedAction: 'Delete the legacy queue',
      status: 'proposed',
      riskLevel: 3,
      requiredApproval: true,
      proposedBy: HUMAN,
      policySnapshotVersion: 'sha256:host-path-stale',
      policySnapshot: { revisions: [{ id: policy.id, revision: '2000-01-01T00:00:00.000Z' }] },
    },
  })

  const host = createNativeHost({
    config: {
      dataDir,
      operatorDataDir: operatorDir,
      assertionKey: ASSERTION_KEY,
      tokens: [
        { digest: digestToken(TOKEN.human), tenantId: TENANT, principalId: HUMAN, human: true },
        { digest: digestToken(TOKEN.other), tenantId: OTHER_TENANT, principalId: OTHER_HUMAN, human: true },
      ],
    },
    repository,
  })
  const { url } = await host.listen(0)
  const env = {
    QUICKSILVER_NATIVE_API_URL: url,
    QUICKSILVER_NATIVE_ASSERTION_KEY: ASSERTION_KEY,
    QUICKSILVER_TENANT_ID: TENANT,
    // Deliberately empty: the host path must not read or write here.
    QUICKSILVER_NATIVE_OPERATOR_STORE_DIR: localDir,
    QUICKSILVER_NATIVE_DATA_DIR: localDir,
  }
  return { host, env, localDir }
}

test('the read models come from the host for a tenant with native records', async () => {
  const { host, env, localDir } = await makeHost()
  try {
    const result = operatorReads({ principalId: HUMAN, principalKind: 'human' }, env)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.reads.transport, 'host')

    const queue = await result.reads.queue(Date.parse('2026-06-01T12:00:00.000Z'))
    assert.deepEqual(queue.buckets.needsDecision.map((decision) => decision.id).sort(), ['decision-host-path', 'decision-stale-path'])
    assert.deepEqual(queue.buckets.needsAction.map((commitment) => commitment.id), ['commitment-host-path'])
    assert.equal(queue.counts.total > 0, true)

    const calendar = await result.reads.calendar({ from: '2026-06-01T00:00:00.000Z', to: '2026-06-02T00:00:00.000Z' })
    assert.deepEqual(calendar.items.map((item) => item.id), ['scheduled-host-path'])

    const reviews = await result.reads.reviews()
    assert.deepEqual(reviews.map((review) => review.id), ['review-host-path'])

    const overview = await result.reads.overview()
    assert.equal(overview.decisionCounts.total, 2)
    assert.equal(overview.decisionCounts.awaitingApproval, 2)
    assert.deepEqual(overview.metrics.map((metric) => metric.name), ['Net revenue'])
    assert.deepEqual(overview.experiments.map((experiment) => experiment.id), ['exp-host-path'])

    const attention = await result.reads.attention()
    assert.deepEqual(attention.decisions.map((decision) => decision.id).sort(), ['decision-host-path', 'decision-stale-path'])
    assert.equal(attention.decisions.find((decision) => decision.id === 'decision-host-path')?.stale, false)
    assert.equal(attention.decisions.find((decision) => decision.id === 'decision-stale-path')?.stale, true)
    assert.match(attention.fingerprints['decision-host-path'] ?? '', /^sha256:[0-9a-f]{64}$/)

    assert.deepEqual(readdirSync(localDir), [], 'the console wrote to its local store instead of the host')
  } finally {
    await host.close()
  }
})

test('a tenant with no records reads empty and a preview, not the other tenant rows', async () => {
  const { host, env } = await makeHost()
  try {
    const otherEnv = { ...env, QUICKSILVER_TENANT_ID: OTHER_TENANT }
    const result = operatorReads({ principalId: OTHER_HUMAN, principalKind: 'human' }, otherEnv)
    assert.equal(result.ok, true)
    if (!result.ok) return

    const queue = await result.reads.queue(Date.parse('2026-06-01T12:00:00.000Z'))
    assert.equal(queue.counts.total, 0)
    assert.deepEqual(await result.reads.calendar({}), { items: [], count: 0 })
    const reviews = await result.reads.reviews()
    assert.equal(reviews.length, 1)
    assert.equal(reviews[0]?.id, 'preview-daily')

    const overview = await result.reads.overview()
    assert.equal(overview.decisionCounts.total, 0)
    assert.deepEqual(overview.metrics, [])
    assert.deepEqual(overview.experiments, [])

    assert.deepEqual(await result.reads.attention(), { decisions: [], fingerprints: {} })
  } finally {
    await host.close()
  }
})

test('a scheduled item and a review written through the host stay with their tenant', async () => {
  const { host, env, localDir } = await makeHost()
  try {
    const result = operatorReads({ principalId: HUMAN, principalKind: 'human' }, env)
    assert.equal(result.ok, true)
    if (!result.ok) return

    const created = await result.reads.schedule({
      id: 'scheduled-through-host',
      title: 'Planning block',
      kind: 'meeting',
      startsAt: '2026-06-05T09:00:00.000Z',
      status: 'upcoming',
      createdBy: HUMAN,
      createdAt: '2026-06-01T00:00:00.000Z',
    })
    assert.equal(created.id, 'scheduled-through-host')
    assert.equal(created.createdBy, HUMAN)

    const review = await result.reads.createReview('weekly')
    assert.ok(review.id)
    assert.match(review.id, /^review-\d+$/)
    const reviewId = review.id

    const ownCalendar = await result.reads.calendar({ from: '2026-06-05T00:00:00.000Z', to: '2026-06-06T00:00:00.000Z' })
    assert.deepEqual(ownCalendar.items.map((item) => item.id), ['scheduled-through-host'])
    const ownReviews = await result.reads.reviews()
    assert.equal(ownReviews[0]?.id, reviewId)

    const other = operatorReads(
      { principalId: OTHER_HUMAN, principalKind: 'human' },
      { ...env, QUICKSILVER_TENANT_ID: OTHER_TENANT },
    )
    assert.equal(other.ok, true)
    if (!other.ok) return
    assert.deepEqual(await other.reads.calendar({ from: '2026-06-05T00:00:00.000Z', to: '2026-06-06T00:00:00.000Z' }), { items: [], count: 0 })
    assert.equal((await other.reads.reviews())[0]?.id, 'preview-daily')

    assert.deepEqual(readdirSync(localDir), [], 'the console wrote to its local store instead of the host')
  } finally {
    await host.close()
  }
})

test('host dashboard totals, ordering and attention limits match the native read models as data grows', async () => {
  const dataDir = dir('qs-host-path-growth-')
  const operatorDir = dir('qs-host-path-growth-operator-')
  const localDir = dir('qs-host-path-growth-local-')
  const repositories = createRepositories(new CmsFileStore({ root: operatorDir }))
  const actor = { actorId: HUMAN }
  for (let index = 0; index < 12; index++) {
    const id = String(index).padStart(2, '0')
    await repositories.MetricRepository.create(
      TENANT,
      { name: `Metric ${id}`, value: index, unit: 'count', updatedAt: new Date(Date.parse('2026-06-01T00:00:00.000Z') + index * 60_000).toISOString() },
      { ...actor, id: `metric-growth-${id}` },
    )
    await repositories.ExperimentRepository.create(
      TENANT,
      { experimentId: `exp-growth-${id}`, hypothesis: `Hypothesis ${id}`, status: 'running', startedAt: new Date(Date.parse('2026-06-01T00:00:00.000Z') + index * 60_000).toISOString() },
      { ...actor, id: `experiment-growth-${id}` },
    )
  }

  let tick = 0
  const repository = new TenantRepository(new MemoryStore(), { now: () => new Date(Date.parse('2026-06-01T00:00:00.000Z') + tick++ * 1_000) })
  const scope = { tenantId: TENANT, principalId: HUMAN }
  for (let index = 0; index < 65; index++) {
    const id = String(index).padStart(2, '0')
    await repository.put(scope, {
      id: `decision-growth-${id}`,
      type: 'decision',
      fields: { title: `Decision ${id}`, selectedAction: `act ${id}`, status: 'proposed', riskLevel: 2, requiredApproval: true },
    })
  }

  const host = createNativeHost({
    config: {
      dataDir,
      operatorDataDir: operatorDir,
      assertionKey: ASSERTION_KEY,
      tokens: [{ digest: digestToken(TOKEN.human), tenantId: TENANT, principalId: HUMAN, human: true }],
    },
    repository,
    operatorDataDir: operatorDir,
  })
  const { url } = await host.listen(0)
  try {
    const result = operatorReads({ principalId: HUMAN, principalKind: 'human' }, {
      QUICKSILVER_NATIVE_API_URL: url,
      QUICKSILVER_NATIVE_ASSERTION_KEY: ASSERTION_KEY,
      QUICKSILVER_TENANT_ID: TENANT,
      QUICKSILVER_NATIVE_OPERATOR_STORE_DIR: localDir,
      QUICKSILVER_NATIVE_DATA_DIR: localDir,
    })
    assert.equal(result.ok, true)
    if (!result.ok) return

    const overview = await result.reads.overview()
    assert.equal(overview.decisionCounts.total, 65, 'host overview counts every decision, not one 50-row page')
    assert.equal(overview.decisionCounts.awaitingApproval, 65)
    assert.deepEqual(overview.recentDecisions.map((decision) => decision.id), Array.from({ length: 8 }, (_, index) => `decision-growth-${String(64 - index).padStart(2, '0')}`))
    assert.deepEqual(overview.metrics.map((metric) => metric.id), Array.from({ length: 8 }, (_, index) => `metric-growth-${String(11 - index).padStart(2, '0')}`))
    assert.deepEqual(overview.experiments.map((experiment) => experiment.id), Array.from({ length: 8 }, (_, index) => `exp-growth-${String(11 - index).padStart(2, '0')}`))

    const attention = await result.reads.attention()
    assert.equal(attention.decisions.length, 60)
    assert.equal(attention.decisions[0]?.id, 'decision-growth-64')
    assert.equal(attention.decisions.at(-1)?.id, 'decision-growth-05')
  } finally {
    await host.close()
  }
})
