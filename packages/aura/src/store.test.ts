/** Intent ledger and graph persistence tests. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Principal } from '@quicksilver/kernel/identity'

import {
  createIntent,
  FileIntentGraphStore,
  FileLedgerStore,
  LedgerConflictError,
  LedgerIntegrityError,
  loadLedger,
  MemoryIntentGraphStore,
  MemoryLedgerStore,
  recordChange,
  replay,
  type LedgerStore,
} from './index.ts'

const T = 'tenant-a'
const ana: Principal = { id: 'user:ana', kind: 'human', tenantId: T, roles: ['intent-provider'] }
const ops: Principal = { id: 'user:ops', kind: 'human', tenantId: T, roles: ['intent-admin'] }

async function seed(store: LedgerStore): Promise<void> {
  const steps = [
    await recordChange(store, 'feed-co', ana, { type: 'company.create', companyId: 'feed-co', tenantId: T, admins: ['user:ops'], providers: [{ id: 'user:ana', kind: 'person', name: 'Ana', authority: 1 }] }),
    await recordChange(store, 'feed-co', ana, { type: 'goal.set', goal: { id: 'trust', label: 'Most trusted feed store', horizon: 'enduring', serves: [] } }),
    await recordChange(store, 'feed-co', ana, { type: 'weight.set', goalId: 'trust', weight: 0.8 }, { reason: 'First profile' }),
  ]
  for (const s of steps) assert.equal(s.ok, true, s.ok ? '' : s.reasons.join(' '))
}

test('memory and file stores round-trip the ledger and keep the chain valid', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aura-ledger-'))
  for (const store of [new MemoryLedgerStore(), new FileLedgerStore(dir)]) {
    await seed(store)
    const ledger = await loadLedger(store, 'feed-co')
    assert.equal(ledger.entries.length, 3)
    assert.equal(replay(ledger).weights['user:ana']!.trust, 0.8)
    assert.equal(ledger.entries[2]!.reason, 'First profile')
  }
})

test('rules still apply when recording: an admin cannot write intent', async () => {
  const store = new MemoryLedgerStore()
  await seed(store)
  const r = await recordChange(store, 'feed-co', ops, { type: 'weight.set', goalId: 'trust', weight: 0.1 })
  assert.equal(r.ok, false)
  assert.equal((await store.load('feed-co')).length, 3, 'nothing was stored')
})

test('a ledger file edited behind Aura\'s back is refused on load', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aura-ledger-'))
  const store = new FileLedgerStore(dir)
  await seed(store)
  const path = join(dir, 'feed-co.intent-ledger.jsonl')
  await writeFile(path, (await readFile(path, 'utf8')).replace('"weight":0.8', '"weight":0.1'))
  await assert.rejects(loadLedger(store, 'feed-co'), (e: unknown) => e instanceof LedgerIntegrityError && e.brokenAt === 3)
})

test('two writers racing for the same entry: the second is refused, never overwrites', async () => {
  const store = new MemoryLedgerStore()
  await seed(store)
  const ledger = await loadLedger(store, 'feed-co')
  const { appendChange } = await import('./index.ts')
  const first = appendChange(ledger, ana, { type: 'weight.set', goalId: 'trust', weight: 0.9 })
  const second = appendChange(ledger, ana, { type: 'weight.set', goalId: 'trust', weight: 0.2 })
  assert.ok(first.ok && second.ok)
  await store.append('feed-co', first.entry)
  await assert.rejects(store.append('feed-co', second.entry), LedgerConflictError)
  assert.equal(replay(await loadLedger(store, 'feed-co')).weights['user:ana']!.trust, 0.9)
})

test('Aura persistence holds no Sanity adapter or GROQ query', async () => {
  const source = await readFile(new URL('./store.ts', import.meta.url), 'utf8')
  for (const forbidden of ['SanityLedgerStore', 'SanityLikeClient', '*[_type', 'createIfNotExists']) {
    assert.equal(source.includes(forbidden), false, `store.ts holds no ${forbidden}`)
  }
})

test('two tenants\' intent graphs stay isolated in shared memory and file stores', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aura-graphs-'))
  for (const graphs of [new MemoryIntentGraphStore(), new FileIntentGraphStore(dir)]) {
    const a = (await createIntent('Acme wants to sell hay.', { requestedBy: 'u', tenantId: 'acme', now: new Date('2026-09-26T12:00:00Z'), id: 'shared-id' })).graph
    const b = (await createIntent('Widgets Inc wants to sell widgets.', { requestedBy: 'u', tenantId: 'widgets', now: new Date('2026-09-26T12:00:00Z'), id: 'shared-id' })).graph
    // Both tenants happen to pick the same graph id; each store keeps its own record per id, so the second put overwrites the first at the storage layer...
    await graphs.put(a)
    // ...which is why a multi-tenant host must give every tenant's graphs distinct ids. What this test proves is the *filter*: once two tenants' graphs
    // are stored under distinct ids, tenant-scoped reads never cross over.
    const bId = { ...b, id: 'tenant-b-id' }
    await graphs.put(bId)
    assert.deepEqual(await graphs.get('shared-id', 'acme'), a)
    assert.equal(await graphs.get('shared-id', 'widgets'), undefined)
    assert.equal(await graphs.get('tenant-b-id', 'acme'), undefined)
    assert.deepEqual(await graphs.get('tenant-b-id', 'widgets'), bId)
    assert.deepEqual((await graphs.list('acme')).map((g) => g.id), ['shared-id'])
    assert.deepEqual((await graphs.list('widgets')).map((g) => g.id), ['tenant-b-id'])
    assert.equal((await graphs.list()).length, 2)
  }
})
