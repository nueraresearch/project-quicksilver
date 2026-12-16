import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createNativeHost } from './server.ts'
import { digestToken } from './config.ts'
import { createHostShadowStore } from './shadow-store.ts'

const TENANT = 'tenant-shadow'
const OTHER = 'tenant-shadow-other'
const HUMAN = 'entity-shadow-human'
const OTHER_HUMAN = 'entity-shadow-other'
const AGENT = 'entity-shadow-agent'
const TOKENS = {
  human: `shadow-human-${'h'.repeat(24)}`,
  other: `shadow-other-${'o'.repeat(24)}`,
  agent: `shadow-agent-${'a'.repeat(24)}`,
}

const source = {
  intentId: 'intent-shadow',
  department: 'finance',
  description: 'Reconcile the month-end cash position before close.',
  kernel: { recommendation: 'request-approval', riskLevel: 3 },
  prediction: { accept: 0.72, observations: 4, model: 'accept-v2' },
  features: { amount: 1200, reversible: 1 },
}

async function hostFixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'qs-shadow-data-'))
  const operatorDir = await mkdtemp(join(tmpdir(), 'qs-shadow-store-'))
  const host = createNativeHost({
    config: {
      dataDir,
      operatorDataDir: operatorDir,
      tokens: [
        { digest: digestToken(TOKENS.human), tenantId: TENANT, principalId: HUMAN, human: true },
        { digest: digestToken(TOKENS.other), tenantId: OTHER, principalId: OTHER_HUMAN, human: true },
        { digest: digestToken(TOKENS.agent), tenantId: TENANT, principalId: AGENT },
      ],
    },
    operatorDataDir: operatorDir,
  })
  const { url } = await host.listen(0)
  return {
    url,
    operatorDir,
    close: async () => {
      await host.close()
      await rm(dataDir, { recursive: true, force: true })
      await rm(operatorDir, { recursive: true, force: true })
    },
  }
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` }
}

async function post(url: string, path: string, token: string, body: unknown) {
  return fetch(`${url}${path}`, {
    method: 'POST',
    headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('a human owns the overlay while the source record stays read-only and stale writes are refused', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-store-'))
  try {
    const store = createHostShadowStore(root)
    const created = await store.create(TENANT, source, HUMAN, 'shadow-rec-1')
    assert.equal(created.id, 'shadow-rec-1')
    assert.equal(created.revision, 0)
    assert.equal(created.sourceRevision, 1)
    assert.equal(created.verdict, null)
    assert.equal(created.kernel.riskLevel, 3)

    await assert.rejects(
      () => store.updateOverlay(TENANT, 'shadow-rec-1', { expectedRevision: 0, department: 'sales' }, HUMAN),
      (error: unknown) => (error as { code?: string }).code === 'invalid-input',
      'a source field is not writable',
    )
    await assert.rejects(
      () => store.updateOverlay(TENANT, 'shadow-rec-1', { expectedRevision: 0, tenant_id: OTHER }, HUMAN),
      (error: unknown) => (error as { code?: string }).code === 'invalid-input',
      'the tenant is not a body field',
    )
    await assert.rejects(
      () => store.create(TENANT, { ...source, tenant_id: OTHER }, HUMAN, 'shadow-rec-bad'),
      (error: unknown) => (error as { code?: string }).code === 'invalid-input',
      'a source create cannot choose its tenant',
    )

    const judged = await store.updateOverlay(TENANT, 'shadow-rec-1', {
      expectedRevision: 0,
      verdict: 'accepted',
      note: 'Approved after checking the ledger.',
    }, HUMAN)
    assert.equal(judged.revision, 1)
    assert.equal(judged.verdict, 'accepted')
    assert.equal(judged.note, 'Approved after checking the ledger.')
    assert.equal(judged.description, source.description, 'the source description is unchanged')

    await assert.rejects(
      () => store.updateOverlay(TENANT, 'shadow-rec-1', { expectedRevision: 0, verdict: 'rejected' }, HUMAN),
      (error: unknown) => (error as { code?: string }).code === 'conflict',
      'a stale revision cannot rewrite the overlay',
    )

    const scored = await store.updateOverlay(TENANT, 'shadow-rec-1', { expectedRevision: 1, outcome: 'good' }, HUMAN)
    assert.equal(scored.revision, 2)
    assert.equal(scored.outcome, 'good')
    assert.equal(scored.overlayUpdatedBy, HUMAN)

    await assert.rejects(
      () => store.updateOverlay(TENANT, 'shadow-rec-1', { expectedRevision: 2, verdict: null }, HUMAN),
      (error: unknown) => (error as { code?: string }).code === 'invalid-input',
      'the outcome must be cleared before the verdict',
    )

    const otherTenant = await store.list(OTHER)
    assert.deepEqual(otherTenant, [])
    // A record the other tenant owns is refused as a cross-tenant read, not
    // reported as missing: a 404 would let the caller retry an id it can never read.
    await assert.rejects(
      () => store.get(OTHER, 'shadow-rec-1'),
      (error: unknown) => (error as { code?: string }).code === 'tenant-mismatch',
    )
    await assert.rejects(
      () => store.create(OTHER, source, OTHER_HUMAN, 'shadow-rec-1'),
      (error: unknown) => (error as { code?: string }).code === 'tenant-mismatch',
      'another tenant cannot create a record with an id already held by a foreign tenant',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the store clock defaults proposedAt and repeated overlay updates upsert one row', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-clock-'))
  try {
    let tick = Date.parse('2026-06-01T09:00:00.000Z')
    const store = createHostShadowStore(root, { clock: { now: () => new Date(tick++).toISOString() } })
    const created = await store.create(TENANT, {
      intentId: source.intentId,
      department: source.department,
      description: source.description,
      kernel: source.kernel,
    }, HUMAN, 'shadow-clock-1')
    assert.equal(created.proposedAt, '2026-06-01T09:00:00.000Z', 'an omitted proposedAt uses the store clock')
    assert.equal(created.sourceCreatedAt, '2026-06-01T09:00:00.001Z')

    const noted = await store.updateOverlay(TENANT, 'shadow-clock-1', { expectedRevision: 0, note: 'Waiting for the ledger.' }, HUMAN)
    assert.equal(noted.revision, 1)
    assert.equal(noted.verdict, null)
    assert.equal(noted.outcome, null)
    assert.equal(noted.note, 'Waiting for the ledger.')

    const judged = await store.updateOverlay(TENANT, 'shadow-clock-1', { expectedRevision: 1, verdict: 'accepted' }, HUMAN)
    assert.equal(judged.revision, 2)
    assert.equal(judged.note, 'Waiting for the ledger.', 'the existing note is kept by an overlay update')

    const scored = await store.updateOverlay(TENANT, 'shadow-clock-1', { expectedRevision: 2, outcome: 'good' }, OTHER_HUMAN)
    assert.equal(scored.revision, 3)
    assert.equal(scored.outcome, 'good')
    assert.equal(scored.overlayUpdatedBy, OTHER_HUMAN)

    const snapshot = JSON.parse(await readFile(join(root, 'snapshot.json'), 'utf8')) as { tables: Record<string, Array<Record<string, unknown>>> }
    const overlays = snapshot.tables.qs_shadow_overlays.filter((row) => row.recommendation_id === 'shadow-clock-1')
    assert.equal(overlays.length, 1, 'repeated overlay updates keep one row per recommendation')
    assert.equal(overlays[0]?.id, 'shadow_overlay_0001', 'the overlay keeps its generated id')
    assert.equal(overlays[0]?.created_by, HUMAN, 'the first author is preserved')
    assert.equal(overlays[0]?.updated_by, OTHER_HUMAN)
    assert.equal(overlays[0]?.revision, 3)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the host shadow store fails closed on any legacy Sanity store selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-retired-'))
  const legacySwitch = ['QUICKSILVER', 'SHADOW', 'STORE'].join('_')
  try {
    assert.throws(() => createHostShadowStore(root, { env: { [legacySwitch]: 'sanity' } }), /sanity is retired/)
    assert.throws(() => createHostShadowStore(root, { env: { QUICKSILVER_SEED_SOURCE: 'sanity' } }), /sanity is retired/)
    assert.doesNotThrow(() => createHostShadowStore(root, { env: { [legacySwitch]: 'native' } }))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the host shadow API derives the tenant from the credential and refuses agents and stale writes', async () => {
  const host = await hostFixture()
  try {
    const created = await post(host.url, '/api/shadow', TOKENS.human, { id: 'shadow-http-1', fields: source })
    assert.equal(created.status, 201)
    const createdBody = (await created.json()) as { record: Record<string, unknown> }
    assert.equal(createdBody.record.id, 'shadow-http-1')
    assert.equal(createdBody.record.tenant_id, undefined)

    const list = await fetch(`${host.url}/api/shadow`, { headers: bearer(TOKENS.human) })
    assert.equal(list.status, 200)
    const listBody = (await list.json()) as { records: Array<Record<string, unknown>> }
    assert.deepEqual(listBody.records.map((record) => record.id), ['shadow-http-1'])

    const otherList = await fetch(`${host.url}/api/shadow`, { headers: bearer(TOKENS.other) })
    assert.deepEqual(((await otherList.json()) as { records: unknown[] }).records, [])
    const otherGet = await fetch(`${host.url}/api/shadow/shadow-http-1`, { headers: bearer(TOKENS.other) })
    assert.equal(otherGet.status, 403)
    assert.equal(((await otherGet.json()) as { code?: string }).code, 'tenant-mismatch')

    const overlay = await post(host.url, '/api/shadow/shadow-http-1', TOKENS.human, {
      expectedRevision: 0,
      verdict: 'modified',
      note: 'Keep the close date.',
    })
    assert.equal(overlay.status, 200)
    const overlayBody = (await overlay.json()) as { record: Record<string, unknown> }
    assert.equal(overlayBody.record.verdict, 'modified')
    assert.equal(overlayBody.record.revision, 1)

    const stale = await post(host.url, '/api/shadow/shadow-http-1', TOKENS.human, { expectedRevision: 0, verdict: 'rejected' })
    assert.equal(stale.status, 409)

    const sourceWrite = await post(host.url, '/api/shadow/shadow-http-1', TOKENS.human, {
      expectedRevision: 1,
      description: 'Rewrite the source record',
    })
    assert.equal(sourceWrite.status, 400)

    const agentRead = await fetch(`${host.url}/api/shadow`, { headers: bearer(TOKENS.agent) })
    assert.equal(agentRead.status, 403)
    const agentWrite = await post(host.url, '/api/shadow', TOKENS.agent, { fields: source })
    assert.equal(agentWrite.status, 403)
    const anonymous = await fetch(`${host.url}/api/shadow`)
    assert.equal(anonymous.status, 401)
  } finally {
    await host.close()
  }
})
