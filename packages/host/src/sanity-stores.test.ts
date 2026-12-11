/** Durable Genesis (M5) stores, against an in-memory Sanity fake. Run with `npm run host:test`. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { appendMoney, draftExperiment, experimentDigest, recordMeasurement, startExperiment, type Experiment, type ExperimentDefinition, type MoneyLedger } from '@quicksilver/kernel/playbooks/economics'

import {
  ExperimentConflictError,
  ExperimentRecordError,
  FileContentReviewStore,
  FileExperimentStore,
  FileMoneyLedgerStore,
  genesisStoresFromEnv,
  MoneyLedgerConflictError,
  MoneyLedgerIntegrityError,
  SanityContentReviewStore,
  SanityExperimentStore,
  SanityMoneyLedgerStore,
  type ContentReviewStore,
  type ExperimentStore,
  type MoneyLedgerStore,
} from './genesis-store.ts'
import { ContentReviewConflictError, createManualReview } from './genesis-reviews.ts'
import { LegacySanityProjectError, sanityConfigFromEnv, type SanityDoc, type SanityMutation, type SanityStoreClient } from './sanity-client.ts'

// ── In-memory Sanity ──────────────────────────────────────────────────────

const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 })

/**
 * Enough of the Content Lake for the stores: documents with revisions,
 * fetch filtered by $type and the other params (field equality), and
 * all-or-nothing transactions with create / createIfNotExists / patch+ifRevisionID.
 */
class FakeSanity implements SanityStoreClient {
  readonly projectId: string
  docs = new Map<string, SanityDoc>()
  private revs = 0
  /** Runs just before a transaction commits (to simulate another writer). */
  beforeMutate?: () => void
  constructor(projectId = 'nuera-test') { this.projectId = projectId }
  private rev() { return `r${++this.revs}` }
  async fetch<T>(_query: string, params: Record<string, unknown>): Promise<T> {
    const { type, ...fields } = params
    return [...this.docs.values()]
      .filter((d) => d._type === type && Object.entries(fields).every(([k, v]) => d[k] === v))
      .map((d) => structuredClone(d)) as T
  }
  async getDocument<T extends { _id: string; _type: string }>(id: string): Promise<T | undefined> {
    const d = this.docs.get(id)
    return d ? (structuredClone(d) as unknown as T) : undefined
  }
  async createIfNotExists<T extends { _id: string; _type: string }>(doc: T): Promise<T> {
    if (!this.docs.has(doc._id)) this.docs.set(doc._id, { ...structuredClone(doc), _rev: this.rev() } as unknown as SanityDoc)
    return structuredClone(this.docs.get(doc._id)) as unknown as T
  }
  async mutate(mutations: SanityMutation[]): Promise<void> {
    this.beforeMutate?.()
    const next = new Map(this.docs)
    for (const m of mutations) {
      if ('create' in m) {
        if (next.has(m.create._id)) throw conflict(`Document ${m.create._id} already exists`)
        next.set(m.create._id, { ...structuredClone(m.create), _rev: this.rev() })
      } else if ('createIfNotExists' in m) {
        if (!next.has(m.createIfNotExists._id)) next.set(m.createIfNotExists._id, { ...structuredClone(m.createIfNotExists), _rev: this.rev() })
      } else {
        const cur = next.get(m.patch.id)
        if (!cur) throw Object.assign(new Error('not found'), { statusCode: 404 })
        if (m.patch.ifRevisionID !== undefined && m.patch.ifRevisionID !== cur._rev) throw conflict('Revision mismatch')
        next.set(m.patch.id, { ...cur, ...structuredClone(m.patch.set ?? {}), _rev: this.rev() })
      }
    }
    this.docs = next
  }
}

// ── Money ledger ──────────────────────────────────────────────────────────

const human = { id: 'entity-founder', kind: 'human' as const }
const T0 = new Date('2026-11-01T12:00:00Z')

const RUN = 'genesis-500'

function entries(n: number, tweak?: (i: number) => Partial<Parameters<typeof appendMoney>[1]>) {
  let ledger: MoneyLedger = { runId: RUN, budgetUsd: 500, entries: [] }
  for (let i = 0; i < n; i++) {
    const at = new Date(T0.getTime() + i * 1000)
    const r = appendMoney(ledger, { kind: i === 2 ? 'compute' : 'spend', amountUsd: 10 + i, category: i === 2 ? 'compute' : 'domains', description: `entry ${i + 1}`, source: { type: 'receipt', ref: `r-${i + 1}` }, spendAuthorization: { decisionId: `decision-${i + 1}`, recommendation: 'execute-autonomously', riskLevel: 1, reasons: [], confirmedBy: human.id, confirmedAt: at.toISOString() }, ...(i === 1 ? { experimentId: 'exp-landing-1' } : {}), ...tweak?.(i) }, human, at)
    assert.ok(r.ok)
    ledger = r.ledger
  }
  return ledger.entries
}

async function ledgerStores(): Promise<Array<[string, MoneyLedgerStore, FakeSanity | string]>> {
  const dir = await mkdtemp(join(tmpdir(), 'genesis-ledger-'))
  const sanity = new FakeSanity()
  return [['file', new FileMoneyLedgerStore(dir, { budgetUsd: 500 }), dir], ['sanity', new SanityMoneyLedgerStore(sanity), sanity]]
}

test('money ledger: append and load round-trip with the chain verified (file and Sanity)', async () => {
  const list = entries(3)
  for (const [kind, store, backing] of await ledgerStores()) {
    for (const e of list) await store.append(RUN, e)
    await store.append(RUN, list[2]!) // a retry of the same entry is a no-op
    assert.deepEqual(await store.load(RUN), list, kind)
    assert.deepEqual(await store.load('another-run'), [], kind)
    if (backing instanceof FakeSanity) assert.deepEqual([...backing.docs.keys()].sort(), ['money-entry.default.genesis-500.00000001', 'money-entry.default.genesis-500.00000002', 'money-entry.default.genesis-500.00000003'])
    else assert.deepEqual(Object.keys(JSON.parse(await readFile(join(backing, 'default', RUN, 'ledger.json'), 'utf8'))).sort(), ['budgetUsd', 'entries', 'runId'], 'the file layout genesis-cli always used, now nested one level deeper under the default tenant')
  }
})

test('money ledger: a seq that is already taken is a conflict, never an overwrite', async () => {
  const mine = entries(2)
  const theirs = entries(2, (i) => (i === 1 ? { amountUsd: 99 } : {}))
  for (const [kind, store] of await ledgerStores()) {
    for (const e of mine) await store.append(RUN, e)
    await assert.rejects(store.append(RUN, theirs[1]!), (e: unknown) => e instanceof MoneyLedgerConflictError && e.seq === 2, kind)
    const gap = entries(4)[3]!
    await assert.rejects(store.append(RUN, gap), MoneyLedgerConflictError, `${kind}: a gap is refused`)
    assert.deepEqual(await store.load(RUN), mine, kind)
  }
})

test('money ledger: an entry edited behind the store\'s back fails verification on load', async () => {
  for (const [kind, store, backing] of await ledgerStores()) {
    for (const e of entries(3)) await store.append(RUN, e)
    if (backing instanceof FakeSanity) {
      const doc = backing.docs.get('money-entry.default.genesis-500.00000002')!
      backing.docs.set(doc._id, { ...doc, amountUsd: 1 })
    } else {
      const path = join(backing, 'default', RUN, 'ledger.json')
      await writeFile(path, (await readFile(path, 'utf8')).replace('"amountUsd": 11', '"amountUsd": 1'))
    }
    await assert.rejects(store.load(RUN), (e: unknown) => e instanceof MoneyLedgerIntegrityError && /Entry 2 was altered/.test(e.message), kind)
  }
})

// ── Experiments ───────────────────────────────────────────────────────────

const def: ExperimentDefinition = {
  id: 'exp-landing-1',
  hypothesis: 'A one-page offer gets 3+ paid signups in 10 days.',
  playbookId: 'genesis',
  metric: { id: 'paid-signups', label: 'Paid signups', direction: 'higher-is-better', kill: 0, hold: 2, scale: 3 },
  budgetUsd: 60,
  durationDays: 10,
  customerFacing: true,
  proposedBy: 'entity-founder',
}

function drafted(d: ExperimentDefinition = def): Experiment {
  const r = draftExperiment(d)
  assert.ok(r.ok)
  return r.experiment
}

async function experimentStores(): Promise<Array<[string, ExperimentStore]>> {
  return [['file', new FileExperimentStore(await mkdtemp(join(tmpdir(), 'genesis-exp-')))], ['sanity', new SanityExperimentStore(new FakeSanity())]]
}

test('experiments: the definition may change in draft, and is fixed once started', async () => {
  for (const [kind, store] of await experimentStores()) {
    await store.put(RUN, drafted())
    await store.put(RUN, drafted({ ...def, budgetUsd: 50 })) // still a draft: redrafting is fine
    await store.put(RUN, drafted({ ...def, id: 'exp-second' }))
    const started = startExperiment(drafted({ ...def, budgetUsd: 50 }), human, T0, { remainingBudgetUsd: 500 })
    assert.ok(started.ok)
    await store.put(RUN, started.experiment)
    const measured = recordMeasurement(started.experiment, 1, human, 'stripe', T0)
    assert.ok(measured.ok)
    await store.put(RUN, measured.experiment)
    assert.deepEqual((await store.list(RUN)).map((e) => [e.definition.id, e.status]), [['exp-landing-1', 'running'], ['exp-second', 'draft']], kind)
    assert.deepEqual((await store.list(RUN))[0], measured.experiment, kind)

    const bigger = { ...def, budgetUsd: 400 }
    await assert.rejects(store.put(RUN, { ...measured.experiment, definition: bigger, digest: experimentDigest(bigger) }), (e: unknown) => e instanceof ExperimentRecordError && /fixed since it left draft/.test(e.message), kind)
    await assert.rejects(store.put(RUN, { ...measured.experiment, definition: bigger }), /digest does not match/, kind)
    await assert.rejects(store.put(RUN, { ...measured.experiment, status: 'draft' }), /back to draft/, kind)
    await assert.rejects(store.put(RUN, { ...measured.experiment, measurements: [] }), /only added/, kind)
    assert.equal((await store.list(RUN))[0]!.definition.budgetUsd, 50, kind)
  }
})

test('experiments: a stale write loses to the revision check in Sanity', async () => {
  const sanity = new FakeSanity()
  const store = new SanityExperimentStore(sanity)
  const exp = drafted()
  await store.put(RUN, exp)
  const started = startExperiment(exp, human, T0, { remainingBudgetUsd: 500 })
  assert.ok(started.ok)
  sanity.beforeMutate = () => {
    sanity.beforeMutate = undefined
    const doc = sanity.docs.get('experiment-record.default.genesis-500.exp-landing-1')!
    sanity.docs.set(doc._id, { ...doc, _rev: 'someone-else' })
  }
  await assert.rejects(store.put(RUN, started.experiment), ExperimentConflictError)
})

// ── Configuration and the legacy project ──────────────────────────────────

test('the legacy challenge project is refused by every Sanity store and by the env config', async () => {
  const legacy = new FakeSanity('d280bqjc')
  assert.throws(() => new SanityMoneyLedgerStore(legacy), LegacySanityProjectError)
  assert.throws(() => new SanityExperimentStore(legacy), LegacySanityProjectError)
  assert.throws(() => new SanityContentReviewStore(legacy), LegacySanityProjectError)
  assert.throws(() => sanityConfigFromEnv({ NEXT_PUBLIC_SANITY_PROJECT_ID: 'd280bqjc', SANITY_AUTH_TOKEN: 'test-token' }), LegacySanityProjectError)
  await assert.rejects(genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: { QUICKSILVER_GENESIS_STORE: 'sanity', NEXT_PUBLIC_SANITY_PROJECT_ID: 'd280bqjc', SANITY_AUTH_TOKEN: 'test-token' } }), LegacySanityProjectError)
})

test('Sanity tokens (A-7): host stores and the evaluation sink write with SANITY_WRITE_TOKEN; a read asks for SANITY_READ_TOKEN', () => {
  const project = { NEXT_PUBLIC_SANITY_PROJECT_ID: 'abc123' }
  const both = { ...project, SANITY_READ_TOKEN: 'viewer-test-token', SANITY_WRITE_TOKEN: 'editor-test-token', SANITY_AUTH_TOKEN: 'combined-test-token' }
  assert.equal(sanityConfigFromEnv(both)?.token, 'editor-test-token', 'the default is a write')
  assert.equal(sanityConfigFromEnv(both, 'write')?.token, 'editor-test-token')
  assert.equal(sanityConfigFromEnv(both, 'read')?.token, 'viewer-test-token')
  assert.equal(sanityConfigFromEnv({ ...project, SANITY_READ_TOKEN: 'viewer-test-token' }, 'write'), undefined, 'a write never borrows the read token')
  assert.equal(sanityConfigFromEnv({ ...project, SANITY_WRITE_TOKEN: 'editor-test-token' }, 'read'), undefined, 'a read never borrows the write token')
  assert.equal(sanityConfigFromEnv({ ...project, SANITY_AUTH_TOKEN: 'combined-test-token' }, 'write')?.token, 'combined-test-token', 'the legacy combined token still works (with a warning)')
  assert.equal(sanityConfigFromEnv({ SANITY_WRITE_TOKEN: 'editor-test-token' }), undefined, 'no project, no Sanity')
  assert.throws(() => sanityConfigFromEnv({ NEXT_PUBLIC_SANITY_PROJECT_ID: 'd280bqjc', SANITY_WRITE_TOKEN: 'editor-test-token' }), LegacySanityProjectError)
  assert.throws(() => sanityConfigFromEnv({ NEXT_PUBLIC_SANITY_PROJECT_ID: 'd280bqjc', SANITY_READ_TOKEN: 'viewer-test-token' }, 'read'), LegacySanityProjectError)
})

test('Genesis stores: files by default, Sanity when asked (and only when configured)', async () => {
  assert.equal((await genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: {} })).kind, 'file')
  await assert.rejects(genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: { QUICKSILVER_GENESIS_STORE: 'sanity' } }), /needs NEXT_PUBLIC_SANITY_PROJECT_ID/)
  assert.equal((await genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: { QUICKSILVER_GENESIS_STORE: 'sanity' }, client: new FakeSanity() })).kind, 'sanity')
})

test('the host adapter appends only new entries and loads what the CLI stores wrote', async () => {
  const { genesisStoresFromEnv, StoresGenesisAdapter } = await import('./genesis-store.ts')
  const dir = await mkdtemp(join(tmpdir(), 'qs-adapter-'))
  const stores = await genesisStoresFromEnv({ dir, budgetUsd: 500, env: {} })
  const adapter = new StoresGenesisAdapter(stores)
  const config = { runId: 'run-a', budgetUsd: 500 } as Parameters<typeof adapter.load>[0]
  let ledger: MoneyLedger = (await adapter.load(config)).ledger
  const human = { id: 'entity-founder', kind: 'human' as const }
  for (const amount of [5, 7]) {
    const at = new Date('2026-11-01T00:00:00Z')
    const r = appendMoney(ledger, { kind: 'spend', amountUsd: amount, category: 'domain', description: `d${amount}`, source: { type: 'receipt', ref: `r${amount}` }, spendAuthorization: { decisionId: `decision-${amount}`, recommendation: 'execute-autonomously', riskLevel: 1, reasons: [], confirmedBy: human.id, confirmedAt: at.toISOString() } }, human, at)
    assert.ok(r.ok)
    if (r.ok) ledger = r.ledger
    await adapter.saveLedger('run-a', ledger)
  }
  const reloaded = await adapter.load(config)
  assert.equal(reloaded.ledger.entries.length, 2)
  assert.deepEqual((await stores.ledger.load('run-a')).map((e) => e.amountUsd), [5, 7])
})

// ── Content reviews ───────────────────────────────────────────────────────

test('content reviews: append-only in files and Sanity; a taken id is never rewritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'genesis-reviews-'))
  const sanity = new FakeSanity()
  const stores: Array<[string, ContentReviewStore]> = [['file', new FileContentReviewStore(dir)], ['sanity', new SanityContentReviewStore(sanity)]]
  const make = (verdict: 'pass' | 'block', at: Date) => {
    const r = createManualReview({ text: 'Weekly feed price digest.', channel: 'email', verdict, note: 'ok', experimentId: 'exp-1' }, human, at)
    assert.ok(r.ok)
    return r.review
  }
  const first = make('pass', T0)
  const second = make('block', new Date(T0.getTime() + 1000))
  for (const [name, store] of stores) {
    await store.append(RUN, second)
    await store.append(RUN, first)
    await store.append(RUN, first) // identical: no-op
    const list = await store.list(RUN)
    assert.deepEqual(list.map((r) => r.verdict), ['pass', 'block'], `${name}: oldest first`)
    assert.deepEqual(list[0], first, `${name}: round-trips exactly`)
    await assert.rejects(store.append(RUN, { ...first, verdict: 'block' }), ContentReviewConflictError, name)
    assert.deepEqual((await store.list(RUN)).map((r) => r.verdict), ['pass', 'block'], `${name}: unchanged after the refused write`)
    await assert.rejects(store.append(RUN, { ...make('pass', T0), reviewerKind: 'service' }), /must be made by a human/, name)
  }
  const doc = sanity.docs.get(`content-review.default.${RUN}.${first.reviewId}`)!
  assert.equal(doc._type, 'contentReview')
  assert.equal(doc.kind, 'manual')
  assert.equal(doc.text, 'Weekly feed price digest.')
})

// ── Tenant isolation (P-107) ───────────────────────────────────────────────

test('Genesis stores: two tenants stay isolated even when they pick the same runId (file and Sanity)', async () => {
  // Money ledger
  const ledgerDir = await mkdtemp(join(tmpdir(), 'genesis-tenant-ledger-'))
  const ledgerSanity = new FakeSanity()
  const ledgerPairs: Array<[string, MoneyLedgerStore, MoneyLedgerStore, FakeSanity | string]> = [
    ['file', new FileMoneyLedgerStore(ledgerDir, { budgetUsd: 500, tenantId: 'tenant-a' }), new FileMoneyLedgerStore(ledgerDir, { budgetUsd: 500, tenantId: 'tenant-b' }), ledgerDir],
    ['sanity', new SanityMoneyLedgerStore(ledgerSanity, 'tenant-a'), new SanityMoneyLedgerStore(ledgerSanity, 'tenant-b'), ledgerSanity],
  ]
  for (const [kind, storeA, storeB, backing] of ledgerPairs) {
    const [entryA] = entries(1, () => ({ description: 'tenant A spend' }))
    const [entryB] = entries(1, () => ({ description: 'tenant B spend' }))
    await storeA.append(RUN, entryA!)
    await storeB.append(RUN, entryB!)
    assert.deepEqual((await storeA.load(RUN)).map((e) => e.description), ['tenant A spend'], kind)
    assert.deepEqual((await storeB.load(RUN)).map((e) => e.description), ['tenant B spend'], kind)
    if (backing instanceof FakeSanity) {
      assert.deepEqual([...backing.docs.keys()].sort(), ['money-entry.tenant-a.genesis-500.00000001', 'money-entry.tenant-b.genesis-500.00000001'])
    } else {
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(backing, 'tenant-a', RUN, 'ledger.json'), 'utf8'))).sort(), ['budgetUsd', 'entries', 'runId'], 'tenant A has its own nested file')
      assert.deepEqual(Object.keys(JSON.parse(await readFile(join(backing, 'tenant-b', RUN, 'ledger.json'), 'utf8'))).sort(), ['budgetUsd', 'entries', 'runId'], 'tenant B has its own nested file, never tenant A\'s')
    }
  }

  // Experiments
  const expDir = await mkdtemp(join(tmpdir(), 'genesis-tenant-exp-'))
  const expSanity = new FakeSanity()
  const expPairs: Array<[string, ExperimentStore, ExperimentStore]> = [
    ['file', new FileExperimentStore(expDir, 'tenant-a'), new FileExperimentStore(expDir, 'tenant-b')],
    ['sanity', new SanityExperimentStore(expSanity, 'tenant-a'), new SanityExperimentStore(expSanity, 'tenant-b')],
  ]
  for (const [kind, storeA, storeB] of expPairs) {
    const a = drafted({ ...def, id: 'shared-exp-id', budgetUsd: 50 })
    const b = drafted({ ...def, id: 'shared-exp-id', budgetUsd: 90 })
    await storeA.put(RUN, a)
    await storeB.put(RUN, b)
    assert.deepEqual((await storeA.list(RUN)).map((e) => e.definition.budgetUsd), [50], kind)
    assert.deepEqual((await storeB.list(RUN)).map((e) => e.definition.budgetUsd), [90], `${kind}: tenant B never sees tenant A's experiment, even with a colliding experiment id`)
  }
  assert.deepEqual([...expSanity.docs.keys()].sort(), ['experiment-record.tenant-a.genesis-500.shared-exp-id', 'experiment-record.tenant-b.genesis-500.shared-exp-id'])

  // Content reviews
  const reviewDir = await mkdtemp(join(tmpdir(), 'genesis-tenant-reviews-'))
  const reviewSanity = new FakeSanity()
  const reviewPairs: Array<[string, ContentReviewStore, ContentReviewStore]> = [
    ['file', new FileContentReviewStore(reviewDir, 'tenant-a'), new FileContentReviewStore(reviewDir, 'tenant-b')],
    ['sanity', new SanityContentReviewStore(reviewSanity, 'tenant-a'), new SanityContentReviewStore(reviewSanity, 'tenant-b')],
  ]
  let lastSharedId = ''
  for (const [kind, storeA, storeB] of reviewPairs) {
    const reviewA = createManualReview({ text: 'Tenant A landing copy.', channel: 'email', verdict: 'pass', note: 'A', experimentId: 'shared-exp-id' }, human, T0)
    const reviewB = createManualReview({ text: 'Tenant B landing copy.', channel: 'email', verdict: 'block', note: 'B', experimentId: 'shared-exp-id' }, human, T0)
    assert.ok(reviewA.ok && reviewB.ok)
    // Both reviews are given the same reviewId, to prove a colliding id in one tenant never collides with another.
    const sharedId = reviewA.review.reviewId
    lastSharedId = sharedId
    const forB = { ...reviewB.review, reviewId: sharedId }
    await storeA.append(RUN, reviewA.review)
    await storeB.append(RUN, forB)
    assert.deepEqual((await storeA.list(RUN)).map((r) => r.text), ['Tenant A landing copy.'], kind)
    assert.deepEqual((await storeB.list(RUN)).map((r) => r.text), ['Tenant B landing copy.'], `${kind}: tenant B never sees tenant A's review, even with a colliding reviewId`)
  }
  assert.deepEqual([...reviewSanity.docs.keys()].sort(), [`content-review.tenant-a.${RUN}.${lastSharedId}`, `content-review.tenant-b.${RUN}.${lastSharedId}`].sort())
})
