/** Durable native Genesis (M5) stores and fail-closed store selection. Run with `npm run host:test`. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { appendMoney, draftExperiment, experimentDigest, recordMeasurement, startExperiment, type Experiment, type ExperimentDefinition, type MoneyLedger } from '@quicksilver/kernel/playbooks/economics'

import {
  ExperimentRecordError,
  FileContentReviewStore,
  FileExperimentStore,
  assertNativeGenesisStore,
  FileMoneyLedgerStore,
  genesisStoresFromEnv,
  MoneyLedgerConflictError,
  MoneyLedgerIntegrityError,
  type ContentReviewStore,
  type ExperimentStore,
  type MoneyLedgerStore,
} from './genesis-store.ts'
import { ContentReviewConflictError, createManualReview } from './genesis-reviews.ts'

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

async function ledgerStore(): Promise<[FileMoneyLedgerStore, string]> {
  const dir = await mkdtemp(join(tmpdir(), 'genesis-ledger-'))
  return [new FileMoneyLedgerStore(dir, { budgetUsd: 500 }), dir]
}

test('money ledger: append and load round-trip with the chain verified', async () => {
  const [store, dir] = await ledgerStore()
  const list = entries(3)
  for (const e of list) await store.append(RUN, e)
  await store.append(RUN, list[2]!) // a retry of the same entry is a no-op
  assert.deepEqual(await store.load(RUN), list)
  assert.deepEqual(await store.load('another-run'), [])
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(dir, 'default', RUN, 'ledger.json'), 'utf8'))).sort(), ['budgetUsd', 'entries', 'runId'], 'the native file layout is nested under the tenant')
})

test('money ledger: a seq that is already taken is a conflict, never an overwrite', async () => {
  const [store] = await ledgerStore()
  const mine = entries(2)
  const theirs = entries(2, (i) => (i === 1 ? { amountUsd: 99 } : {}))
  for (const e of mine) await store.append(RUN, e)
  await assert.rejects(store.append(RUN, theirs[1]!), (e: unknown) => e instanceof MoneyLedgerConflictError && e.seq === 2)
  const gap = entries(4)[3]!
  await assert.rejects(store.append(RUN, gap), MoneyLedgerConflictError)
  assert.deepEqual(await store.load(RUN), mine)
})

test('money ledger: an entry edited behind the store\'s back fails verification on load', async () => {
  const [store, dir] = await ledgerStore()
  for (const e of entries(3)) await store.append(RUN, e)
  const path = join(dir, 'default', RUN, 'ledger.json')
  await writeFile(path, (await readFile(path, 'utf8')).replace('"amountUsd": 11', '"amountUsd": 1'))
  await assert.rejects(store.load(RUN), (e: unknown) => e instanceof MoneyLedgerIntegrityError && /Entry 2 was altered/.test(e.message))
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

async function experimentStore(): Promise<[FileExperimentStore, string]> {
  const dir = await mkdtemp(join(tmpdir(), 'genesis-exp-'))
  return [new FileExperimentStore(dir), dir]
}

test('experiments: the definition may change in draft, and is fixed once started', async () => {
  const [store] = await experimentStore()
  await store.put(RUN, drafted())
  await store.put(RUN, drafted({ ...def, budgetUsd: 50 })) // still a draft: redrafting is fine
  await store.put(RUN, drafted({ ...def, id: 'exp-second' }))
  const started = startExperiment(drafted({ ...def, budgetUsd: 50 }), human, T0, { remainingBudgetUsd: 500 })
  assert.ok(started.ok)
  await store.put(RUN, started.experiment)
  const measured = recordMeasurement(started.experiment, 1, human, 'stripe', T0)
  assert.ok(measured.ok)
  await store.put(RUN, measured.experiment)
  assert.deepEqual((await store.list(RUN)).map((e) => [e.definition.id, e.status]), [['exp-landing-1', 'running'], ['exp-second', 'draft']])
  assert.deepEqual((await store.list(RUN))[0], measured.experiment)

  const bigger = { ...def, budgetUsd: 400 }
  await assert.rejects(store.put(RUN, { ...measured.experiment, definition: bigger, digest: experimentDigest(bigger) }), (e: unknown) => e instanceof ExperimentRecordError && /fixed since it left draft/.test(e.message))
  await assert.rejects(store.put(RUN, { ...measured.experiment, definition: bigger }), /digest does not match/)
  await assert.rejects(store.put(RUN, { ...measured.experiment, status: 'draft' }), /back to draft/)
  await assert.rejects(store.put(RUN, { ...measured.experiment, measurements: [] }), /only added/)
  assert.equal((await store.list(RUN))[0]!.definition.budgetUsd, 50)
})

// ── Configuration and Sanity retirement ───────────────────────────────────

test('Genesis stores: files by default and any non-file selection is refused', async () => {
  assert.equal((await genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: {} })).kind, 'file')
  assert.equal((await genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: { QUICKSILVER_GENESIS_STORE: 'file' } })).kind, 'file')
  assert.doesNotThrow(() => assertNativeGenesisStore({}))
  assert.doesNotThrow(() => assertNativeGenesisStore({ QUICKSILVER_GENESIS_STORE: 'file' }))
  await assert.rejects(
    genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: { QUICKSILVER_GENESIS_STORE: 'sanity', NEXT_PUBLIC_SANITY_PROJECT_ID: 'abc123', SANITY_WRITE_TOKEN: 'editor-test-token' } }),
    /Sanity Genesis store is retired/,
  )
  await assert.rejects(genesisStoresFromEnv({ dir: tmpdir(), budgetUsd: 500, env: { QUICKSILVER_GENESIS_STORE: 'other' } }), /not supported/)
  assert.throws(() => assertNativeGenesisStore({ QUICKSILVER_GENESIS_STORE: 'sanity' }), /Sanity Genesis store is retired/)
})

// ── Content reviews ───────────────────────────────────────────────────────

test('content reviews: append-only in the native store; a taken id is never rewritten', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'genesis-reviews-'))
  const store: ContentReviewStore = new FileContentReviewStore(dir)
  const make = (verdict: 'pass' | 'block', at: Date) => {
    const r = createManualReview({ text: 'Weekly feed price digest.', channel: 'email', verdict, note: 'ok', experimentId: 'exp-1' }, human, at)
    assert.ok(r.ok)
    return r.review
  }
  const first = make('pass', T0)
  const second = make('block', new Date(T0.getTime() + 1000))
  await store.append(RUN, second)
  await store.append(RUN, first)
  await store.append(RUN, first) // identical: no-op
  const list = await store.list(RUN)
  assert.deepEqual(list.map((r) => r.verdict), ['pass', 'block'], 'oldest first')
  assert.deepEqual(list[0], first, 'round-trips exactly')
  await assert.rejects(store.append(RUN, { ...first, verdict: 'block' }), ContentReviewConflictError)
  assert.deepEqual((await store.list(RUN)).map((r) => r.verdict), ['pass', 'block'], 'unchanged after the refused write')
  await assert.rejects(store.append(RUN, { ...make('pass', T0), reviewerKind: 'service' }), /must be made by a human/)
  const stored = JSON.parse(await readFile(join(dir, 'default', RUN, 'reviews.json'), 'utf8')) as Array<{ kind: string; text: string }>
  assert.equal(stored[0]?.kind, 'manual')
  assert.equal(stored[0]?.text, 'Weekly feed price digest.')
})

// ── Tenant isolation (P-107) ───────────────────────────────────────────────

test('Genesis stores: two tenants stay isolated even when they pick the same runId', async () => {
  // Money ledger
  const ledgerDir = await mkdtemp(join(tmpdir(), 'genesis-tenant-ledger-'))
  const ledgerA = new FileMoneyLedgerStore(ledgerDir, { budgetUsd: 500, tenantId: 'tenant-a' })
  const ledgerB = new FileMoneyLedgerStore(ledgerDir, { budgetUsd: 500, tenantId: 'tenant-b' })
  const [entryA] = entries(1, () => ({ description: 'tenant A spend' }))
  const [entryB] = entries(1, () => ({ description: 'tenant B spend' }))
  await ledgerA.append(RUN, entryA!)
  await ledgerB.append(RUN, entryB!)
  assert.deepEqual((await ledgerA.load(RUN)).map((e) => e.description), ['tenant A spend'])
  assert.deepEqual((await ledgerB.load(RUN)).map((e) => e.description), ['tenant B spend'])
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(ledgerDir, 'tenant-a', RUN, 'ledger.json'), 'utf8'))).sort(), ['budgetUsd', 'entries', 'runId'], 'tenant A has its own nested file')
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(ledgerDir, 'tenant-b', RUN, 'ledger.json'), 'utf8'))).sort(), ['budgetUsd', 'entries', 'runId'], 'tenant B has its own nested file, never tenant A\'s')

  // Experiments
  const expDir = await mkdtemp(join(tmpdir(), 'genesis-tenant-exp-'))
  const expPairs: Array<[string, ExperimentStore, ExperimentStore]> = [
    ['file', new FileExperimentStore(expDir, 'tenant-a'), new FileExperimentStore(expDir, 'tenant-b')],
  ]
  for (const [kind, storeA, storeB] of expPairs) {
    const a = drafted({ ...def, id: 'shared-exp-id', budgetUsd: 50 })
    const b = drafted({ ...def, id: 'shared-exp-id', budgetUsd: 90 })
    await storeA.put(RUN, a)
    await storeB.put(RUN, b)
    assert.deepEqual((await storeA.list(RUN)).map((e) => e.definition.budgetUsd), [50], kind)
    assert.deepEqual((await storeB.list(RUN)).map((e) => e.definition.budgetUsd), [90], `${kind}: tenant B never sees tenant A's experiment, even with a colliding experiment id`)
  }

  // Content reviews
  const reviewDir = await mkdtemp(join(tmpdir(), 'genesis-tenant-reviews-'))
  const reviewAStore = new FileContentReviewStore(reviewDir, 'tenant-a')
  const reviewBStore = new FileContentReviewStore(reviewDir, 'tenant-b')
  const reviewA = createManualReview({ text: 'Tenant A landing copy.', channel: 'email', verdict: 'pass', note: 'A', experimentId: 'shared-exp-id' }, human, T0)
  const reviewB = createManualReview({ text: 'Tenant B landing copy.', channel: 'email', verdict: 'block', note: 'B', experimentId: 'shared-exp-id' }, human, T0)
  assert.ok(reviewA.ok && reviewB.ok)
  // Both reviews are given the same reviewId, to prove a colliding id in one tenant never collides with another.
  const sharedId = reviewA.review.reviewId
  await reviewAStore.append(RUN, reviewA.review)
  await reviewBStore.append(RUN, { ...reviewB.review, reviewId: sharedId })
  assert.deepEqual((await reviewAStore.list(RUN)).map((r) => r.text), ['Tenant A landing copy.'])
  assert.deepEqual((await reviewBStore.list(RUN)).map((r) => r.text), ['Tenant B landing copy.'], 'tenant B never sees tenant A\'s review, even with a colliding reviewId')
})

test('the host package has no Sanity client helper or client dependency', async () => {
  const src = dirname(fileURLToPath(import.meta.url))
  const removedHelper = ['sanity', 'client.ts'].join('-')
  const removedPackage = ['@sanity', 'client'].join('/')
  assert.equal(existsSync(join(src, removedHelper)), false, 'the host Sanity client helper is deleted')
  const pkg = JSON.parse(await readFile(join(src, '..', 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
  assert.equal(removedPackage in (pkg.dependencies ?? {}), false, '@quicksilver/host does not depend on the removed client package')
  const forbidden = new RegExp(`${removedPackage.replace('/', '\\/')}|from ['"][^'"]*${['sanity', 'client'].join('-')}`)
  for (const file of ['genesis-store.ts', 'evaluation-store.ts', 'department-executor.ts', 'main.ts', 'operate-cli.ts']) {
    const text = await readFile(join(src, file), 'utf8')
    assert.doesNotMatch(text, forbidden, `${file} has no Sanity client import`)
  }
})
