/**
 * The tenant-scoped repository for the native Quicksilver backend.
 *
 * The repository is the only path to stored records. It validates the scope
 * and every id before a store is touched, stamps the tenant on writes (a
 * caller cannot choose another tenant), refuses a record a store returns for
 * a different tenant, and keeps an existing `audit` array append-only.
 *
 * `MemoryStore` is for tests and single-process use. `FileStore` writes one
 * JSON file per record under `<root>/<tenant>/<type>/<id>.json` with owner-only
 * permissions and an atomic rename, so a partial write never becomes a record.
 */

import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { errorMessage, isPlainObject, refuse, QuicksilverRefusal } from '../utils/refusal.ts'
import {
  ONTOLOGY_TYPES,
  RECORD_ID_PATTERN,
  TENANT_ID_PATTERN,
  type NewOntologyRecord,
  type OntologyRecord,
  type OntologyType,
  type TenantScope,
} from '../utils/types.ts'

/** The raw persistence port. It is always reached through `TenantRepository`. */
export interface RepositoryStore {
  read(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined>
  readAll(scope: TenantScope, type: OntologyType): Promise<OntologyRecord[]>
  write(scope: TenantScope, record: OntologyRecord): Promise<void>
  /** Remove one record. True when it existed, false when it was already absent. */
  remove(scope: TenantScope, type: OntologyType, id: string): Promise<boolean>
  /** The tenant that holds this record, or null. Used only to refuse a cross-tenant id. */
  tenantOf(type: OntologyType, id: string): Promise<string | null>
}

export interface OntologyRepository {
  get(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined>
  list(scope: TenantScope, type: OntologyType): Promise<OntologyRecord[]>
  put(scope: TenantScope, record: NewOntologyRecord): Promise<OntologyRecord>
  /** Remove one record inside the caller's tenant. False when it was already absent. */
  delete(scope: TenantScope, type: OntologyType, id: string): Promise<boolean>
  /** Like `get`, but an id another tenant owns refuses with `tenant-mismatch`. */
  getOwned(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined>
  /** The single clock every timestamp in this module comes from. */
  now(): Date
}

function assertScope(scope: TenantScope): TenantScope {
  const tenantId = typeof scope?.tenantId === 'string' ? scope.tenantId.trim() : ''
  const principalId = typeof scope?.principalId === 'string' ? scope.principalId.trim() : ''
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    refuse('invalid-input', 'A tenant id is required: 2-63 characters, starting with a letter or digit, with no path separators.')
  }
  if (principalId === '') refuse('unauthorized', 'An authenticated principal is required for every operation.')
  return { tenantId, principalId }
}

function assertType(type: string): asserts type is OntologyType {
  if (!(ONTOLOGY_TYPES as readonly string[]).includes(type)) refuse('invalid-input', `Unknown ontology type "${type}".`)
}

export function assertId(id: string, what = 'record id'): string {
  const value = typeof id === 'string' ? id.trim() : ''
  if (!RECORD_ID_PATTERN.test(value)) {
    refuse('invalid-input', `The ${what} is required: 2-127 characters, starting with a letter or digit.`)
  }
  return value
}

const copy = <T>(value: T): T => structuredClone(value)
const byId = (a: OntologyRecord, b: OntologyRecord): number => a.id.localeCompare(b.id)

function assertOwned(scope: TenantScope, record: OntologyRecord): OntologyRecord {
  if (record.tenantId !== scope.tenantId) {
    refuse('tenant-mismatch', `A ${record.type} record outside tenant ${scope.tenantId} cannot be returned.`)
  }
  return record
}

/** An audit trail may grow, never shrink and never be rewritten. */
function assertAuditAppendOnly(previous: OntologyRecord, next: OntologyRecord): void {
  const before = previous.fields.audit
  if (!Array.isArray(before)) return
  const after = next.fields.audit
  if (!Array.isArray(after) || after.length < before.length) {
    refuse('conflict', `The audit trail on ${previous.type} ${previous.id} cannot be shortened or removed.`)
  }
  for (let index = 0; index < before.length; index++) {
    if (JSON.stringify(before[index]) !== JSON.stringify(after[index])) {
      refuse('conflict', `The audit trail on ${previous.type} ${previous.id} is append-only; entry ${index} cannot change.`)
    }
  }
}

export class TenantRepository implements OntologyRepository {
  private readonly store: RepositoryStore
  private readonly clock: () => Date

  constructor(store: RepositoryStore, options: { now?: () => Date } = {}) {
    this.store = store
    this.clock = options.now ?? (() => new Date())
  }

  now(): Date {
    return new Date(this.clock().getTime())
  }

  async get(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    const owned = assertScope(scope)
    assertType(type)
    const record = await this.store.read(owned, type, assertId(id))
    if (record === undefined) return undefined
    return copy(assertOwned(owned, record))
  }

  /**
   * Get a record, and refuse when the id is held by another tenant.
   *
   * `get` returns undefined for an id that is not in the caller's tenant. That
   * is correct for an absent record but wrong for a record another tenant owns:
   * a cross-tenant read must fail closed with `tenant-mismatch`, not look like a
   * missing row the caller can retry as if it never existed.
   */
  async getOwned(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    const owned = assertScope(scope)
    assertType(type)
    const record = await this.get(owned, type, id)
    if (record !== undefined) return record
    const holder = await this.store.tenantOf(type, assertId(id))
    if (holder !== null) {
      refuse('tenant-mismatch', `A ${type} record with id ${id} belongs to tenant ${holder}, not ${owned.tenantId}.`)
    }
    return undefined
  }

  async list(scope: TenantScope, type: OntologyType): Promise<OntologyRecord[]> {
    const owned = assertScope(scope)
    assertType(type)
    const records = (await this.store.readAll(owned, type)).map((record) => copy(assertOwned(owned, record)))
    return records.sort(byId)
  }

  async delete(scope: TenantScope, type: OntologyType, id: string): Promise<boolean> {
    const owned = assertScope(scope)
    assertType(type)
    return this.store.remove(owned, type, assertId(id))
  }

  async put(scope: TenantScope, input: NewOntologyRecord): Promise<OntologyRecord> {
    const owned = assertScope(scope)
    assertType(input.type)
    const id = assertId(input.id)
    if (!isPlainObject(input.fields)) refuse('invalid-input', `Fields for ${input.type} ${id} must be an object.`)

    const previous = await this.get(owned, input.type, id)
    const at = this.now().toISOString()
    const record: OntologyRecord = {
      id,
      type: input.type,
      tenantId: owned.tenantId,
      fields: copy(input.fields),
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
    }
    if (previous) assertAuditAppendOnly(previous, record)
    await this.store.write(owned, record)
    return copy(record)
  }
}

export class MemoryStore implements RepositoryStore {
  private readonly records = new Map<string, OntologyRecord>()

  private key(scope: TenantScope, type: OntologyType, id: string): string {
    return `${scope.tenantId}\u0000${type}\u0000${id}`
  }

  async read(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    const record = this.records.get(this.key(scope, type, id))
    return record === undefined ? undefined : copy(record)
  }

  async readAll(scope: TenantScope, type: OntologyType): Promise<OntologyRecord[]> {
    const prefix = `${scope.tenantId}\u0000${type}\u0000`
    return [...this.records.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, record]) => copy(record))
  }

  async write(scope: TenantScope, record: OntologyRecord): Promise<void> {
    this.records.set(this.key(scope, record.type, record.id), copy(record))
  }

  async remove(scope: TenantScope, type: OntologyType, id: string): Promise<boolean> {
    return this.records.delete(this.key(scope, type, id))
  }

  async tenantOf(type: OntologyType, id: string): Promise<string | null> {
    for (const [key, record] of this.records) {
      if (record.type === type && record.id === id) return record.tenantId
    }
    return null
  }
}

export class FileStore implements RepositoryStore {
  private readonly root: string

  constructor(root: string) {
    if (typeof root !== 'string' || root.trim() === '') refuse('invalid-input', 'A storage directory is required for the file store.')
    this.root = root
  }

  private directory(scope: TenantScope, type: OntologyType): string {
    return join(this.root, assertScope(scope).tenantId, type)
  }

  private file(scope: TenantScope, type: OntologyType, id: string): string {
    return join(this.directory(scope, type), `${assertId(id)}.json`)
  }

  async read(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    const file = this.file(scope, type, id)
    try {
      return parseStoredRecord(await readFile(file, 'utf8'), scope, type, id)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      if (error instanceof QuicksilverRefusal) throw error
      refuse('store-failure', `Could not read ${type} ${id}: ${errorMessage(error)}`)
    }
  }

  async readAll(scope: TenantScope, type: OntologyType): Promise<OntologyRecord[]> {
    const directory = this.directory(scope, type)
    let names: string[]
    try {
      names = await readdir(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      refuse('store-failure', `Could not list ${type} records: ${errorMessage(error)}`)
    }
    const records: OntologyRecord[] = []
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue
      const id = name.slice(0, -'.json'.length)
      try {
        records.push(parseStoredRecord(await readFile(join(directory, name), 'utf8'), scope, type, id))
      } catch (error) {
        if (error instanceof QuicksilverRefusal) throw error
        refuse('store-failure', `Could not read ${type} ${id}: ${errorMessage(error)}`)
      }
    }
    return records
  }

  async remove(scope: TenantScope, type: OntologyType, id: string): Promise<boolean> {
    const file = this.file(scope, type, id)
    try {
      await unlink(file)
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      refuse('store-failure', `Could not delete ${type} ${id}: ${errorMessage(error)}`)
    }
  }

  async tenantOf(type: OntologyType, id: string): Promise<string | null> {
    let names: string[]
    try {
      names = await readdir(this.root)
    } catch {
      return null
    }
    for (const name of names.sort()) {
      if (!TENANT_ID_PATTERN.test(name)) continue
      try {
        const info = await stat(join(this.root, name, type, `${assertId(id)}.json`))
        if (info.isFile()) return name
      } catch {
        continue
      }
    }
    return null
  }

  async write(scope: TenantScope, record: OntologyRecord): Promise<void> {
    const directory = this.directory(scope, record.type)
    const file = this.file(scope, record.type, record.id)
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      await rename(temporary, file)
    } catch (error) {
      refuse('store-failure', `Could not write ${record.type} ${record.id}: ${errorMessage(error)}`)
    }
  }
}

function parseStoredRecord(text: string, scope: TenantScope, type: OntologyType, id: string): OntologyRecord {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    refuse('store-failure', `Stored ${type} ${id} is not valid JSON; refusing to guess at it.`)
  }
  if (!isPlainObject(value)) refuse('store-failure', `Stored ${type} ${id} is not a record.`)
  if (value.id !== id || value.type !== type) refuse('store-failure', `Stored ${type} ${id} does not match its file name or type.`)
  if (typeof value.tenantId !== 'string') refuse('store-failure', `Stored ${type} ${id} has no tenant.`)
  if (value.tenantId !== scope.tenantId) refuse('tenant-mismatch', `Stored ${type} ${id} belongs to another tenant.`)
  if (!isPlainObject(value.fields)) refuse('store-failure', `Stored ${type} ${id} has no fields object.`)
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') {
    refuse('store-failure', `Stored ${type} ${id} has no timestamps.`)
  }
  return { id, type, tenantId: value.tenantId, fields: value.fields, createdAt: value.createdAt, updatedAt: value.updatedAt }
}
