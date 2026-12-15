import { appendFile, mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { KeyObject } from 'node:crypto'

import type { Principal } from '@quicksilver/kernel/identity'

import { appendChange, verifyLedger, type AppendOptions, type IntentChange, type IntentLedger, type LedgerEntry } from './ledger.ts'
import type { IntentGraph } from './types.ts'

/**
 * Persistence for the intent ledger and intent graphs.
 *
 * Every store is append-only: an entry, once written, is never replaced.
 * Loading verifies the hash chain (and signatures, when a public key is
 * configured), so a store that was edited behind Aura's back is refused
 * rather than trusted.
 *
 * Stores:
 *   - MemoryLedgerStore: tests and short-lived runs.
 *   - FileLedgerStore:   one JSON-lines file per company (the local host).
 */

export interface LedgerStore {
  load(companyId: string): Promise<LedgerEntry[]>
  /** Must fail rather than overwrite if an entry with this seq already exists with different content. */
  append(companyId: string, entry: LedgerEntry): Promise<void>
}

export class LedgerIntegrityError extends Error {
  readonly companyId: string
  readonly brokenAt: number
  constructor(companyId: string, brokenAt: number, reason: string) {
    super(`Intent ledger for "${companyId}" failed verification at entry ${brokenAt}: ${reason}`)
    this.name = 'LedgerIntegrityError'
    this.companyId = companyId
    this.brokenAt = brokenAt
  }
}

export class LedgerConflictError extends Error {
  readonly seq: number
  constructor(companyId: string, seq: number) {
    super(`Entry ${seq} of the intent ledger for "${companyId}" was written by someone else first. Reload and try again.`)
    this.name = 'LedgerConflictError'
    this.seq = seq
  }
}

/** Load a company's ledger and refuse it if the chain (or a signature) does not verify. */
export async function loadLedger(store: LedgerStore, companyId: string, publicKey?: KeyObject): Promise<IntentLedger> {
  const entries = (await store.load(companyId)).sort((a, b) => a.seq - b.seq)
  const ledger = { entries }
  const check = verifyLedger(ledger, publicKey)
  if (!check.valid) throw new LedgerIntegrityError(companyId, check.brokenAt, check.reason)
  return ledger
}

export type RecordResult =
  | { ok: true; ledger: IntentLedger; entry: LedgerEntry }
  | { ok: false; reasons: string[] }

/**
 * Load, check the change against the provider rules, append, and persist.
 * The company id for a new company comes from the change itself.
 */
export async function recordChange(
  store: LedgerStore,
  companyId: string,
  actor: Principal,
  change: IntentChange,
  options: AppendOptions & { publicKey?: KeyObject } = {},
): Promise<RecordResult> {
  if (change.type === 'company.create' && change.companyId !== companyId) return { ok: false, reasons: ['The company id does not match the ledger being written.'] }
  const ledger = await loadLedger(store, companyId, options.publicKey)
  const result = appendChange(ledger, actor, change, options)
  if (!result.ok) return result
  await store.append(companyId, result.entry)
  return { ok: true, ledger: result.ledger, entry: result.entry }
}

export class MemoryLedgerStore implements LedgerStore {
  private readonly data = new Map<string, LedgerEntry[]>()
  async load(companyId: string): Promise<LedgerEntry[]> {
    return structuredClone(this.data.get(companyId) ?? [])
  }
  async append(companyId: string, entry: LedgerEntry): Promise<void> {
    const list = this.data.get(companyId) ?? []
    const existing = list.find((e) => e.seq === entry.seq)
    if (existing) {
      if (existing.hash !== entry.hash) throw new LedgerConflictError(companyId, entry.seq)
      return
    }
    this.data.set(companyId, [...list, structuredClone(entry)])
  }
}

const COMPANY_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/

function checkCompanyId(companyId: string): void {
  if (!COMPANY_ID.test(companyId)) throw new Error(`Invalid company id "${companyId}". Use letters, digits, "-" or "_".`)
}

/** One JSON-lines file per company, appended to and never rewritten. */
export class FileLedgerStore implements LedgerStore {
  private readonly dir: string
  constructor(dir: string) {
    this.dir = dir
  }
  private path(companyId: string): string {
    checkCompanyId(companyId)
    return join(this.dir, `${companyId}.intent-ledger.jsonl`)
  }
  async load(companyId: string): Promise<LedgerEntry[]> {
    let text: string
    try {
      text = await readFile(this.path(companyId), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as LedgerEntry)
  }
  async append(companyId: string, entry: LedgerEntry): Promise<void> {
    const current = await this.load(companyId)
    const existing = current.find((e) => e.seq === entry.seq)
    if (existing) {
      if (existing.hash !== entry.hash) throw new LedgerConflictError(companyId, entry.seq)
      return
    }
    if (entry.seq !== current.length + 1) throw new LedgerConflictError(companyId, entry.seq)
    const path = this.path(companyId)
    await mkdir(dirname(path), { recursive: true })
    await appendFile(path, `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 })
  }
}

// ---------------------------------------------------------------------------
// Intent graph stores (latest version of each graph; its history travels inside it)

export interface IntentGraphStore {
  /**
   * `tenantId`, when given, scopes the read: a graph that belongs to a
   * different tenant is treated as not found, exactly as tasks.ts scopes
   * `TaskStore.get`. Omitting it keeps today's single-tenant behavior (every
   * graph in the store).
   */
  get(id: string, tenantId?: string): Promise<IntentGraph | undefined>
  /** `graph.tenantId` must be a valid tenant id; the store never infers or defaults it. */
  put(graph: IntentGraph): Promise<void>
  list(tenantId?: string): Promise<IntentGraph[]>
}

const GRAPH_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const GRAPH_TENANT_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

export class MemoryIntentGraphStore implements IntentGraphStore {
  private readonly graphs = new Map<string, IntentGraph>()
  async get(id: string, tenantId?: string) {
    const g = this.graphs.get(id)
    return g && (tenantId === undefined || g.tenantId === tenantId) ? structuredClone(g) : undefined
  }
  async put(graph: IntentGraph) {
    if (!GRAPH_ID.test(graph.id)) throw new Error(`Invalid graph id "${graph.id}".`)
    if (!GRAPH_TENANT_ID.test(graph.tenantId)) throw new Error(`Invalid tenantId "${graph.tenantId}" for graph "${graph.id}".`)
    this.graphs.set(graph.id, structuredClone(graph))
  }
  async list(tenantId?: string) { return [...this.graphs.values()].filter((g) => tenantId === undefined || g.tenantId === tenantId).map((g) => structuredClone(g)) }
}

/** One JSON file per graph, replaced atomically (write then rename). */
export class FileIntentGraphStore implements IntentGraphStore {
  private readonly dir: string
  constructor(dir: string) {
    this.dir = dir
  }
  private path(id: string): string {
    if (!GRAPH_ID.test(id)) throw new Error(`Invalid graph id "${id}".`)
    return join(this.dir, `${id}.intent-graph.json`)
  }
  async get(id: string, tenantId?: string): Promise<IntentGraph | undefined> {
    let graph: IntentGraph
    try {
      graph = JSON.parse(await readFile(this.path(id), 'utf8')) as IntentGraph
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
    return tenantId === undefined || graph.tenantId === tenantId ? graph : undefined
  }
  async put(graph: IntentGraph): Promise<void> {
    if (!GRAPH_TENANT_ID.test(graph.tenantId)) throw new Error(`Invalid tenantId "${graph.tenantId}" for graph "${graph.id}".`)
    const path = this.path(graph.id)
    await mkdir(this.dir, { recursive: true })
    const tmp = `${path}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(graph), { encoding: 'utf8', mode: 0o600 })
    await rename(tmp, path)
  }
  async list(tenantId?: string): Promise<IntentGraph[]> {
    let names: string[]
    try {
      names = await readdir(this.dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    }
    const out: IntentGraph[] = []
    for (const n of names.filter((f) => f.endsWith('.intent-graph.json'))) {
      const graph = JSON.parse(await readFile(join(this.dir, n), 'utf8')) as IntentGraph
      if (tenantId === undefined || graph.tenantId === tenantId) out.push(graph)
    }
    return out
  }
}
