/**
 * The host shadow store, exercised over HTTP.
 *
 * These cases prove the host API the console talks to:
 * - a tenant with native operator records reads them back, without a tenant
 *   column leaking into the response;
 * - a tenant with no records gets empty arrays, not an error and not another
 *   tenant's rows;
 * - a tenant can write its own calendar item and review, and the write is
 *   invisible to the other tenant;
 * - the attention feed carries the exact fingerprint and a real staleness check;
 * - the content-type catalog, including its sections, comes from the CMS module;
 * - a non-human principal cannot record an operator item.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileStore as CmsFileStore } from '../cms/file-store.ts'
import { createRepositories } from '../cms/repositories.ts'
import { C1_STORES } from '../cms/catalog.ts'
import { FileStore, MemoryStore, TenantRepository } from '../repository/index.ts'
import type { TenantScope } from '../utils/types.ts'
import { createNativeHost } from './server.ts'
import { digestToken } from './config.ts'

const TENANT = 'tenant-a'
const OTHER_TENANT = 'tenant-b'
const HUMAN = 'entity-founder'
const OTHER_HUMAN = 'entity-other'
const AGENT = 'entity-agent'

const TOKENS = {
  human: `host-shadow-human-${'h'.repeat(20)}`,
  other: `host-shadow-other-${'o'.repeat(20)}`,
  agent: `host-shadow-agent-${'a'.repeat(20)}`,
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

async function operatorStore(root: string) {
  return createRepositories(new CmsFileStore({ root }))
}

async function seedOperatorRecords(root: string) {
  const repositories = await operatorStore(root)
  const actor = { actorId: HUMAN }
  await repositories.CommitmentRepository.create(
    TENANT,
    { title: 'Send the revised plan', direction: 'i-owe', status: 'open', dueAt: '2026-06-01T00:00:00.000Z' },
    { ...actor, id: 'commitment-host' },
  )
  await repositories.ScheduledItemRepository.create(
    TENANT,
    { title: 'Weekly review', kind: 'review-block', startsAt: '2026-06-03T12:00:00.000Z', status: 'upcoming' },
    { ...actor, id: 'scheduled-host' },
  )
  await repositories.OperatorReviewRepository.create(
    TENANT,
    { title: 'Daily review', cadence: 'daily', periodStart: '2026-05-31T00:00:00.000Z', periodEnd: '2026-06-01T00:00:00.000Z', summary: 'One thing needs you.', highlights: [], metrics: {}, generatedAt: '2026-06-01T00:00:00.000Z', generatedBy: HUMAN },
    { ...actor, id: 'review-host' },
  )
}

async function seedDecisions(repository: TenantRepository, scope: TenantScope) {
  const policy = await repository.put(scope, {
    id: 'policy-host-shadow',
    type: 'policy',
    fields: { name: 'Operations policy', effect: 'allow', priority: 10, rules: { scope: 'ops' } },
  })
  await repository.put(scope, {
    id: 'decision-current',
    type: 'decision',
    fields: {
      title: 'Change the controller parameter',
      selectedAction: 'Set batch size to 250',
      status: 'proposed',
      riskLevel: 2,
      requiredApproval: true,
      proposedBy: HUMAN,
      policySnapshotVersion: 'sha256:current',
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
      proposedBy: HUMAN,
      policySnapshotVersion: 'sha256:stale',
      policySnapshot: { revisions: [{ id: policy.id, revision: '2000-01-01T00:00:00.000Z' }] },
    },
  })
}

interface HostFixture {
  url: string
  operatorDir: string
  dataDir: string
  close: () => Promise<void>
}

async function makeHost(options: { seedOperator?: boolean } = {}): Promise<HostFixture> {
  const dataDir = await mkdtemp(join(tmpdir(), 'qs-host-shadow-'))
  const operatorDir = await mkdtemp(join(tmpdir(), 'qs-host-shadow-operator-'))
  const repository = new TenantRepository(new MemoryStore())
  const scope: TenantScope = { tenantId: TENANT, principalId: HUMAN }
  await seedDecisions(repository, scope)
  if (options.seedOperator !== false) await seedOperatorRecords(operatorDir)

  const host = createNativeHost({
    config: {
      dataDir,
      operatorDataDir: operatorDir,
      tokens: [
        { digest: digestToken(TOKENS.human), tenantId: TENANT, principalId: HUMAN, human: true },
        { digest: digestToken(TOKENS.other), tenantId: OTHER_TENANT, principalId: OTHER_HUMAN, human: true },
        { digest: digestToken(TOKENS.agent), tenantId: TENANT, principalId: AGENT },
      ],
    },
    repository,
    operatorDataDir: operatorDir,
  })
  const { url } = await host.listen(0)
  return { url, operatorDir, dataDir, close: () => host.close() }
}

async function get(url: string, path: string, token: string) {
  return fetch(`${url}${path}`, { headers: bearer(token) })
}

async function post(url: string, path: string, token: string, body: unknown) {
  return fetch(`${url}${path}`, {
    method: 'POST',
    headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('a tenant with native operator records reads them back over the host API', async () => {
  const host = await makeHost()
  try {
    const commitments = await get(host.url, '/api/operator/commitments', TOKENS.human)
    assert.equal(commitments.status, 200)
    const commitmentBody = (await commitments.json()) as { commitments: Array<Record<string, unknown>> }
    assert.equal(commitmentBody.commitments.length, 1)
    assert.equal(commitmentBody.commitments[0]?.id, 'commitment-host')
    assert.equal(commitmentBody.commitments[0]?.tenant_id, undefined, 'the tenant column is not part of the response')

    const items = await get(host.url, '/api/operator/scheduled-items', TOKENS.human)
    const itemBody = (await items.json()) as { items: Array<Record<string, unknown>> }
    assert.deepEqual(itemBody.items.map((item) => item.id), ['scheduled-host'])

    const reviews = await get(host.url, '/api/operator/reviews', TOKENS.human)
    const reviewBody = (await reviews.json()) as { reviews: Array<Record<string, unknown>> }
    assert.deepEqual(reviewBody.reviews.map((review) => review.id), ['review-host'])
  } finally {
    await host.close()
  }
})

test('another tenant sees empty, never the first tenant records, and can write its own', async () => {
  const host = await makeHost()
  try {
    const empty = await get(host.url, '/api/operator/commitments', TOKENS.other)
    assert.equal(empty.status, 200)
    assert.deepEqual(((await empty.json()) as { commitments: unknown[] }).commitments, [])

    const created = await post(host.url, '/api/operator/scheduled-items', TOKENS.other, {
      id: 'scheduled-other',
      title: 'Other tenant planning',
      kind: 'meeting',
      startsAt: '2026-06-04T09:00:00.000Z',
      status: 'upcoming',
    })
    assert.equal(created.status, 201)
    const createdBody = (await created.json()) as { items: Array<{ id: string; createdBy?: string; created_by?: string }> }
    assert.equal(createdBody.items[0]?.id, 'scheduled-other')
    assert.equal(createdBody.items[0]?.created_by, OTHER_HUMAN)

    const otherItems = await get(host.url, '/api/operator/scheduled-items', TOKENS.other)
    assert.deepEqual(((await otherItems.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id), ['scheduled-other'])

    const firstTenant = await get(host.url, '/api/operator/scheduled-items', TOKENS.human)
    assert.deepEqual(((await firstTenant.json()) as { items: Array<{ id: string }> }).items.map((item) => item.id), ['scheduled-host'])
  } finally {
    await host.close()
  }
})

test('a tenant with no operator records gets empty arrays, not an error', async () => {
  const host = await makeHost({ seedOperator: false })
  try {
    for (const [path, key] of [
      ['/api/operator/commitments', 'commitments'],
      ['/api/operator/scheduled-items', 'items'],
      ['/api/operator/reviews', 'reviews'],
      ['/api/operator/metrics', 'metrics'],
      ['/api/operator/experiments', 'experiments'],
    ] as const) {
      const response = await get(host.url, path, TOKENS.human)
      assert.equal(response.status, 200, path)
      assert.deepEqual(((await response.json()) as Record<string, unknown[]>)[key], [], path)
    }
  } finally {
    await host.close()
  }
})

test('a review records natively and a non-human principal cannot record one', async () => {
  const host = await makeHost({ seedOperator: false })
  try {
    const review = {
      id: 'review-written',
      title: 'Daily review',
      cadence: 'daily',
      periodStart: '2026-05-31T00:00:00.000Z',
      periodEnd: '2026-06-01T00:00:00.000Z',
      summary: 'Nothing needs you.',
      highlights: [],
      metrics: { pendingDecisionsCount: 0 },
      generatedAt: '2026-06-01T00:00:00.000Z',
      generatedBy: HUMAN,
    }
    const created = await post(host.url, '/api/operator/reviews', TOKENS.human, review)
    assert.equal(created.status, 201)
    const read = await get(host.url, '/api/operator/reviews', TOKENS.human)
    assert.deepEqual(((await read.json()) as { reviews: Array<{ id: string }> }).reviews.map((item) => item.id), ['review-written'])

    const refused = await post(host.url, '/api/operator/reviews', TOKENS.agent, { ...review, id: 'review-agent' })
    assert.equal(refused.status, 403)
  } finally {
    await host.close()
  }
})

test('the attention feed carries the approval fingerprint and a real staleness check', async () => {
  const host = await makeHost()
  try {
    const response = await get(host.url, '/api/decisions/attention', TOKENS.human)
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      decisions: Array<{ id: string; stale: boolean; title: string }>
      fingerprints: Record<string, string>
    }
    assert.deepEqual(body.decisions.map((decision) => decision.id).sort(), ['decision-current', 'decision-stale'])
    assert.equal(body.decisions.find((decision) => decision.id === 'decision-current')?.stale, false)
    assert.equal(body.decisions.find((decision) => decision.id === 'decision-stale')?.stale, true)
    assert.match(body.fingerprints['decision-current'] ?? '', /^sha256:[0-9a-f]{64}$/)
    assert.match(body.fingerprints['decision-stale'] ?? '', /^sha256:[0-9a-f]{64}$/)
  } finally {
    await host.close()
  }
})

test('the content-type catalog and its sections come from the CMS module', async () => {
  const host = await makeHost()
  try {
    const response = await get(host.url, '/api/content-types', TOKENS.human)
    assert.equal(response.status, 200)
    const body = (await response.json()) as {
      contentTypes: Array<{ uid: string }>
      sections: Array<{ id: string; title: string; stores: string[] }>
      excludedStores: string[]
    }
    assert.ok(body.contentTypes.length > 0)
    assert.equal(body.sections.length, 8)
    const grouped = body.sections.flatMap((section) => section.stores)
    assert.deepEqual([...grouped].sort(), C1_STORES.map((store) => store.name).sort())
    assert.deepEqual(body.excludedStores, ['oidcLoginTransaction', 'oidcWebSession'])
  } finally {
    await host.close()
  }
})
