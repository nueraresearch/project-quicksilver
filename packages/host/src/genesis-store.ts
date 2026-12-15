import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { experimentDigest, verifyMoneyLedger, type Experiment, type ExperimentStatus, type MoneyEntry, type MoneyEntryInput, type MoneyLedger } from '@quicksilver/kernel/playbooks/economics'

import { checkReviewAppend, ContentReviewConflictError, sameReview, sortReviews, type ContentReviewRecord } from './genesis-reviews.ts'

/**
 * Persistence for Genesis (M5): the money ledger, the run's experiments and
 * its content reviews (manual founder reviews of customer-facing text).
 *
 *   File            <dir>/<tenant>/<runId>/ledger.json, experiments.json and
 *                   reviews.json; every write is atomic (write a temp file,
 *                   then rename). The Sanity store is retired.
 *
 * Rules every store enforces:
 *   - Money entries are append-only. An entry whose seq is already taken by a
 *     different entry, or that does not follow the last entry, is refused
 *     with MoneyLedgerConflictError. Loading verifies the hash chain and throws
 *     MoneyLedgerIntegrityError when it does not verify.
 *   - An experiment's definition and digest are fixed once it leaves draft.
 *     Its start stamp is set once, and its measurements and decisions only
 *     grow. Violations throw ExperimentRecordError. A write that loses a race
 *     to another writer throws ExperimentConflictError.
 *   - Content reviews are append-only: a reviewId is written once, and a
 *     different record under a taken id throws ContentReviewConflictError.
 *     A new decision is a new record.
 */

export interface MoneyLedgerStore {
  /** Entries in order, chain verified. Throws MoneyLedgerIntegrityError when it does not verify. */
  load(runId: string): Promise<MoneyEntry[]>
  /** Refuses (MoneyLedgerConflictError) an entry whose seq is taken or that does not follow the last one. */
  append(runId: string, entry: MoneyEntry): Promise<void>
}

export interface ExperimentStore {
  /** Experiments in the order they were drafted. */
  list(runId: string): Promise<Experiment[]>
  /** Create or update one experiment (keyed by definition.id). */
  put(runId: string, experiment: Experiment): Promise<void>
}

export interface ContentReviewStore {
  /** Reviews of the run, oldest first. */
  list(runId: string): Promise<ContentReviewRecord[]>
  /** Append one review; never rewrites a stored one. */
  append(runId: string, review: ContentReviewRecord): Promise<void>
}

/**
 * A single-tenant caller (a CLI, a test) that does not bind a tenantId gets
 * this partition, matching today's one-tenant-per-process deployment. A
 * multi-tenant host binds each store to its own tenant at construction, the
 * same way `tasks.ts`'s TaskService binds one. Money entries and experiments
 * keep their existing hash-chained shape untouched: the tenant is a storage
 * partition key (like `runId`'s directory), never a hashed field, so moving
 * this fix in or out never changes a ledger's digest.
 */
export const DEFAULT_GENESIS_TENANT = 'default'

export class MoneyLedgerIntegrityError extends Error {
  readonly runId: string
  constructor(runId: string, errors: string[]) {
    super(`The money ledger for run "${runId}" does not verify: ${errors.join(' ')}`)
    this.name = 'MoneyLedgerIntegrityError'
    this.runId = runId
  }
}

export class MoneyLedgerConflictError extends Error {
  readonly seq: number
  constructor(runId: string, seq: number, why: string) {
    super(`Money entry ${seq} of run "${runId}" was refused: ${why} Reload and try again.`)
    this.name = 'MoneyLedgerConflictError'
    this.seq = seq
  }
}

export class ExperimentRecordError extends Error {
  constructor(experimentId: string, reasons: string[]) {
    super(`Experiment "${experimentId}" cannot be stored: ${reasons.join(' ')}`)
    this.name = 'ExperimentRecordError'
  }
}

export class ExperimentConflictError extends Error {
  constructor(experimentId: string) {
    super(`Experiment "${experimentId}" was changed by another writer first. Reload and try again.`)
    this.name = 'ExperimentConflictError'
  }
}

const RUN_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
function checkRunId(runId: string): void {
  if (!RUN_ID.test(runId)) throw new Error(`Invalid run id "${runId}".`)
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const o = value as Record<string, unknown>
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(',')}}`
}

function verified(runId: string, entries: MoneyEntry[]): MoneyEntry[] {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq)
  const v = verifyMoneyLedger({ runId, budgetUsd: 0, entries: sorted })
  if (!v.valid) throw new MoneyLedgerIntegrityError(runId, v.errors)
  return sorted
}

/** Where a new entry must go, given the verified entries so far (throws when it doesn't fit; returns false when it is already there). */
function checkAppend(runId: string, current: MoneyEntry[], entry: MoneyEntry): boolean {
  const existing = current.find((e) => e.seq === entry.seq)
  if (existing) {
    if (existing.hash !== entry.hash) throw new MoneyLedgerConflictError(runId, entry.seq, 'that sequence number is already taken by a different entry.')
    return false
  }
  if (entry.seq !== current.length + 1) throw new MoneyLedgerConflictError(runId, entry.seq, `the next entry is ${current.length + 1}.`)
  const last = current.at(-1)
  if (last && entry.prevHash !== last.hash) throw new MoneyLedgerConflictError(runId, entry.seq, 'it does not follow the last entry.')
  return true
}

/** Why storing `next` over `prev` would break an experiment's fixed record (empty when it is fine). */
export function experimentChangeProblems(prev: Experiment | undefined, next: Experiment): string[] {
  const problems: string[] = []
  if (experimentDigest(next.definition) !== next.digest) problems.push('its digest does not match its definition.')
  if (!prev || prev.status === 'draft') return problems
  if (canonical(prev.definition) !== canonical(next.definition) || prev.digest !== next.digest) problems.push(`its definition and digest are fixed since it left draft (it is ${prev.status}); a changed experiment needs a new id.`)
  if (next.status === 'draft') problems.push('it cannot go back to draft.')
  for (const k of ['startedAt', 'startedBy', 'endsAt'] as const) if (prev[k] !== undefined && prev[k] !== next[k]) problems.push(`${k} is set once.`)
  const extends_ = <T>(a: T[], b: T[]) => b.length >= a.length && a.every((x, i) => canonical(x) === canonical(b[i]))
  if (!extends_(prev.measurements, next.measurements)) problems.push('measurements are only added, never changed.')
  if (!extends_(prev.decisions, next.decisions)) problems.push('decisions are only added, never changed.')
  return problems
}

function checkExperiment(prev: Experiment | undefined, next: Experiment): void {
  const problems = experimentChangeProblems(prev, next)
  if (problems.length) throw new ExperimentRecordError(next.definition.id, problems)
}

/** When the run started: the first experiment start (for stores that keep no run file). */
export function runStartedAt(experiments: Experiment[]): string | null {
  const starts = experiments.map((e) => e.startedAt).filter((s): s is string => !!s).sort()
  return starts[0] ?? null
}

// ── Files ─────────────────────────────────────────────────────────────────

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw e
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, '..'), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  await writeFile(tmp, JSON.stringify(value, null, 1), { mode: 0o600 })
  await rename(tmp, path)
}

/** <dir>/<tenantId>/<runId>/ledger.json holding the whole MoneyLedger, as genesis-cli has always written it (nested one level deeper, under the bound tenant). */
export class FileMoneyLedgerStore implements MoneyLedgerStore {
  private readonly dir: string
  private readonly budgetUsd: number
  private readonly tenantId: string
  /** `budgetUsd` is written into a new ledger file (existing files keep theirs). `tenantId` defaults to DEFAULT_GENESIS_TENANT. */
  constructor(dir: string, options: { budgetUsd?: number; tenantId?: string } = {}) {
    this.dir = dir
    this.budgetUsd = options.budgetUsd ?? 0
    this.tenantId = options.tenantId ?? DEFAULT_GENESIS_TENANT
  }
  private path(runId: string) {
    checkRunId(runId)
    return join(this.dir, this.tenantId, runId, 'ledger.json')
  }
  private async read(runId: string): Promise<MoneyLedger> {
    return readJson<MoneyLedger>(this.path(runId), { runId, budgetUsd: this.budgetUsd, entries: [] })
  }
  async load(runId: string): Promise<MoneyEntry[]> {
    return verified(runId, (await this.read(runId)).entries)
  }
  async append(runId: string, entry: MoneyEntry): Promise<void> {
    const ledger = await this.read(runId)
    const current = verified(runId, ledger.entries)
    if (!checkAppend(runId, current, entry)) return
    await writeJsonAtomic(this.path(runId), { ...ledger, entries: [...current, entry] })
  }
}

/** <dir>/<tenantId>/<runId>/experiments.json holding every experiment of the run, replaced atomically. */
export class FileExperimentStore implements ExperimentStore {
  private readonly dir: string
  private readonly tenantId: string
  constructor(dir: string, tenantId: string = DEFAULT_GENESIS_TENANT) {
    this.dir = dir
    this.tenantId = tenantId
  }
  private path(runId: string) {
    checkRunId(runId)
    return join(this.dir, this.tenantId, runId, 'experiments.json')
  }
  async list(runId: string): Promise<Experiment[]> {
    return readJson<Experiment[]>(this.path(runId), [])
  }
  async put(runId: string, experiment: Experiment): Promise<void> {
    const all = await this.list(runId)
    const i = all.findIndex((e) => e.definition.id === experiment.definition.id)
    checkExperiment(i >= 0 ? all[i] : undefined, experiment)
    if (i >= 0) all[i] = experiment
    else all.push(experiment)
    await writeJsonAtomic(this.path(runId), all)
  }
}

/** <dir>/<tenantId>/<runId>/reviews.json holding every content review of the run, append-only. */
export class FileContentReviewStore implements ContentReviewStore {
  private readonly dir: string
  private readonly tenantId: string
  constructor(dir: string, tenantId: string = DEFAULT_GENESIS_TENANT) {
    this.dir = dir
    this.tenantId = tenantId
  }
  private path(runId: string) {
    checkRunId(runId)
    return join(this.dir, this.tenantId, runId, 'reviews.json')
  }
  async list(runId: string): Promise<ContentReviewRecord[]> {
    return sortReviews(await readJson<ContentReviewRecord[]>(this.path(runId), []))
  }
  async append(runId: string, review: ContentReviewRecord): Promise<void> {
    const all = await readJson<ContentReviewRecord[]>(this.path(runId), [])
    if (!checkReviewAppend(runId, all, review)) return
    await writeJsonAtomic(this.path(runId), [...all, review])
  }
}

// ── Pending payments (P-027) ──────────────────────────────────────────────

/**
 * Payments a verified payment-processor webhook reported, waiting for a human
 * to confirm them into the money ledger (`autoRecordPaymentWebhooks: false`,
 * the default). One row per payment: `id` is the processor's payment
 * reference (a Stripe PaymentIntent id), so the several events Stripe sends
 * for one payment, and its retries, never make two rows. A row is decided
 * once (confirmed or rejected) and never reopened.
 *
 * File-backed only for v1 (<dir>/<tenant>/<runId>/pending-payments.json).
 */
export type PendingPaymentStatus = 'pending' | 'confirmed' | 'rejected'

export interface PendingPaymentEntry {
  /** The processor's payment reference; also the ledger entry's `source.ref`. */
  id: string
  status: PendingPaymentStatus
  provider: 'stripe'
  /** The first event that reported this payment. */
  eventId: string
  eventType: string
  livemode: boolean
  receivedAt: string
  /** What confirming records (always `revenue` from `payment-processor`). */
  input: MoneyEntryInput
  decidedBy?: string
  decidedAt?: string
  note?: string
  /** The ledger entry a confirmation wrote. */
  ledgerSeq?: number
}

export interface PendingPaymentDecision {
  status: 'confirmed' | 'rejected'
  by: string
  at: string
  note?: string
  ledgerSeq?: number
}

export interface PendingPaymentStore {
  /** Rows of the run, oldest first. */
  list(runId: string): Promise<PendingPaymentEntry[]>
  get(runId: string, id: string): Promise<PendingPaymentEntry | undefined>
  /** Add a row unless one with the same id exists (then returns that one, `created: false`). */
  putPending(runId: string, entry: PendingPaymentEntry): Promise<{ created: boolean; entry: PendingPaymentEntry }>
  /** Decide a pending row once. Throws PendingPaymentError (`not-found`, `already-decided`). */
  decide(runId: string, id: string, decision: PendingPaymentDecision): Promise<PendingPaymentEntry>
}

export class PendingPaymentError extends Error {
  readonly code: 'not-found' | 'already-decided'
  constructor(code: 'not-found' | 'already-decided', message: string) {
    super(message)
    this.name = 'PendingPaymentError'
    this.code = code
  }
}

export const PENDING_PAYMENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,199}$/

function applyPendingPut(all: PendingPaymentEntry[], entry: PendingPaymentEntry): { created: boolean; entry: PendingPaymentEntry; all: PendingPaymentEntry[] } {
  if (!PENDING_PAYMENT_ID.test(entry.id) || entry.status !== 'pending') throw new Error('A pending payment needs a valid id and status "pending".')
  const existing = all.find((e) => e.id === entry.id)
  if (existing) return { created: false, entry: existing, all }
  return { created: true, entry, all: [...all, entry] }
}

function applyPendingDecision(runId: string, all: PendingPaymentEntry[], id: string, d: PendingPaymentDecision): { entry: PendingPaymentEntry; all: PendingPaymentEntry[] } {
  const i = all.findIndex((e) => e.id === id)
  if (i < 0) throw new PendingPaymentError('not-found', `No pending payment "${id}" in run "${runId}".`)
  const current = all[i]!
  if (current.status !== 'pending') throw new PendingPaymentError('already-decided', `Payment "${id}" was already ${current.status}.`)
  const entry: PendingPaymentEntry = { ...current, status: d.status, decidedBy: d.by, decidedAt: d.at, ...(d.note ? { note: d.note } : {}), ...(d.ledgerSeq !== undefined ? { ledgerSeq: d.ledgerSeq } : {}) }
  return { entry, all: all.map((e, j) => (j === i ? entry : e)) }
}

/** <dir>/<tenantId>/<runId>/pending-payments.json. Callers serialize writes per run (the host's withLock). */
export class FilePendingPaymentStore implements PendingPaymentStore {
  private readonly dir: string
  private readonly tenantId: string
  constructor(dir: string, tenantId: string = DEFAULT_GENESIS_TENANT) {
    this.dir = dir
    this.tenantId = tenantId
  }
  private path(runId: string) {
    checkRunId(runId)
    return join(this.dir, this.tenantId, runId, 'pending-payments.json')
  }
  async list(runId: string): Promise<PendingPaymentEntry[]> { return readJson<PendingPaymentEntry[]>(this.path(runId), []) }
  async get(runId: string, id: string) { return (await this.list(runId)).find((e) => e.id === id) }
  async putPending(runId: string, entry: PendingPaymentEntry) {
    const r = applyPendingPut(await this.list(runId), entry)
    if (r.created) await writeJsonAtomic(this.path(runId), r.all)
    return { created: r.created, entry: r.entry }
  }
  async decide(runId: string, id: string, decision: PendingPaymentDecision) {
    const r = applyPendingDecision(runId, await this.list(runId), id, decision)
    await writeJsonAtomic(this.path(runId), r.all)
    return r.entry
  }
}

/** In-memory twin for tests and file-less hosts; partitioned by tenant like MemoryGenesisStore. */
export class MemoryPendingPaymentStore implements PendingPaymentStore {
  private readonly tenantId: string
  private readonly data = new Map<string, PendingPaymentEntry[]>()
  constructor(tenantId: string = DEFAULT_GENESIS_TENANT) { this.tenantId = tenantId }
  private key(runId: string) { checkRunId(runId); return `${this.tenantId}\u0000${runId}` }
  async list(runId: string) { return structuredClone(this.data.get(this.key(runId)) ?? []) }
  async get(runId: string, id: string) { return (await this.list(runId)).find((e) => e.id === id) }
  async putPending(runId: string, entry: PendingPaymentEntry) {
    const r = applyPendingPut(await this.list(runId), structuredClone(entry))
    if (r.created) this.data.set(this.key(runId), r.all)
    return { created: r.created, entry: structuredClone(r.entry) }
  }
  async decide(runId: string, id: string, decision: PendingPaymentDecision) {
    const r = applyPendingDecision(runId, await this.list(runId), id, decision)
    this.data.set(this.key(runId), r.all)
    return structuredClone(r.entry)
  }
}

// ── Commerce proposals (P-027, commerce actions) ──────────────────────────

export type CommerceAction = 'create_product' | 'create_price' | 'create_payment_link'
export type CommerceProposalStatus = 'pending' | 'executing' | 'executed' | 'failed' | 'rejected'

export type CommerceProposalInput =
  | { action: 'create_product'; name: string; description?: string }
  /** `product` is a Stripe product id, or `proposal:<id>` of an executed create_product proposal. */
  | { action: 'create_price'; product: string; unitAmountCents: number; nickname?: string }
  /** `price` is a Stripe price id, or `proposal:<id>` of an executed create_price proposal. `offerText` is the exact text a customer will see. */
  | { action: 'create_payment_link'; price: string; quantity: number; offerText: string }

export interface CommerceProposal {
  id: string
  status: CommerceProposalStatus
  input: CommerceProposalInput
  /** The exact customer-facing text the WAES gate reviews; absent when the action shows customers no text. */
  text?: string
  contentDigest?: string
  proposedBy: string
  proposedByKind: string
  proposedAt: string
  /** The commerce mode the proposal was made under (test only in v1). */
  mode: 'test'
  claimedAt?: string
  decidedBy?: string
  decidedAt?: string
  note?: string
  attempts: number
  result?: { stripeId: string; url?: string; livemode: boolean; executedAt: string }
  /** Last failure, as a short class and message; never a secret. */
  error?: string
}

export interface CommerceProposalStore {
  list(runId: string): Promise<CommerceProposal[]>
  get(runId: string, id: string): Promise<CommerceProposal | undefined>
  /** Insert or replace by id. Callers hold the run lock and have already checked the transition. */
  put(runId: string, proposal: CommerceProposal): Promise<void>
}

export const COMMERCE_PROPOSAL_ID = /^cp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function applyCommercePut(all: CommerceProposal[], p: CommerceProposal): CommerceProposal[] {
  if (!COMMERCE_PROPOSAL_ID.test(p.id)) throw new Error('A commerce proposal needs a valid id.')
  const i = all.findIndex((e) => e.id === p.id)
  return i < 0 ? [...all, p] : all.map((e, j) => (j === i ? p : e))
}

/** <dir>/<tenantId>/<runId>/commerce-proposals.json. Callers serialize writes per run (the host's withLock). */
export class FileCommerceProposalStore implements CommerceProposalStore {
  private readonly dir: string
  private readonly tenantId: string
  constructor(dir: string, tenantId: string = DEFAULT_GENESIS_TENANT) {
    this.dir = dir
    this.tenantId = tenantId
  }
  private path(runId: string) {
    checkRunId(runId)
    return join(this.dir, this.tenantId, runId, 'commerce-proposals.json')
  }
  async list(runId: string): Promise<CommerceProposal[]> { return readJson<CommerceProposal[]>(this.path(runId), []) }
  async get(runId: string, id: string) { return (await this.list(runId)).find((e) => e.id === id) }
  async put(runId: string, proposal: CommerceProposal) { await writeJsonAtomic(this.path(runId), applyCommercePut(await this.list(runId), proposal)) }
}

/** In-memory twin for tests and file-less hosts; partitioned by tenant. */
export class MemoryCommerceProposalStore implements CommerceProposalStore {
  private readonly tenantId: string
  private readonly data = new Map<string, CommerceProposal[]>()
  constructor(tenantId: string = DEFAULT_GENESIS_TENANT) { this.tenantId = tenantId }
  private key(runId: string) { checkRunId(runId); return `${this.tenantId}\u0000${runId}` }
  async list(runId: string) { return structuredClone(this.data.get(this.key(runId)) ?? []) }
  async get(runId: string, id: string) { return (await this.list(runId)).find((e) => e.id === id) }
  async put(runId: string, proposal: CommerceProposal) { this.data.set(this.key(runId), applyCommercePut(await this.list(runId), structuredClone(proposal))) }
}

// ── Choosing a store ──────────────────────────────────────────────────────

export interface GenesisStores {
  kind: 'file'
  ledger: MoneyLedgerStore
  experiments: ExperimentStore
  reviews: ContentReviewStore
}

/**
 * QUICKSILVER_GENESIS_STORE=sanity is retired. Genesis records live in the
 * native files under `dir`; any other explicit value is refused rather than
 * silently falling back, so an old deployment cannot believe it still writes
 * to Sanity. Called at host startup before any config check, so a stale
 * selection cannot be hidden by a missing or invalid Genesis config.
 */
export function assertNativeGenesisStore(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const requested = (env.QUICKSILVER_GENESIS_STORE ?? '').trim() || 'file'
  if (requested !== 'file') {
    throw new Error(`QUICKSILVER_GENESIS_STORE=${requested} is not supported: the Sanity Genesis store is retired; Genesis records use the native file store.`)
  }
}

export async function genesisStoresFromEnv(options: { dir: string; budgetUsd: number; tenantId?: string; env?: NodeJS.ProcessEnv }): Promise<GenesisStores> {
  assertNativeGenesisStore(options.env ?? process.env)
  const tenantId = options.tenantId ?? DEFAULT_GENESIS_TENANT
  return { kind: 'file', ledger: new FileMoneyLedgerStore(options.dir, { budgetUsd: options.budgetUsd, tenantId }), experiments: new FileExperimentStore(options.dir, tenantId), reviews: new FileContentReviewStore(options.dir, tenantId) }
}
