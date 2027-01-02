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
 * permissions and a native durable-write protocol:
 *
 *   1. a unique random temporary name in the same directory,
 *   2. open, write the complete record JSON, fsync the file, close,
 *   3. rename over the final file,
 *   4. fsync the containing directory,
 *   5. fsync every parent in the chain of a newly created directory.
 *
 * Success is returned only after every step succeeds. Best-effort cleanup
 * removes only the temporary file and never the old final record. A failed
 * directory fsync after rename is reported as uncertain durability and refuses
 * with `store-failure`; callers must not treat it as success.
 *
 * Startup probe: `FileStore` checks that the configured filesystem supports
 * the operations above with real fsync and rename calls, and fails closed when
 * it does not. The probe does not prove hardware power-loss durability.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { mkdir, open, readFile, readdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'

import { errorMessage, isPlainObject, refuse, QuicksilverRefusal } from '../utils/refusal.ts'
import {
  ONTOLOGY_TYPES,
  RECORD_ID_PATTERN,
  TENANT_ID_PATTERN,
  type AppliedWriteToken,
  type NewOntologyRecord,
  type OntologyRecord,
  type OntologyType,
  type TenantScope,
} from '../utils/types.ts'

/** Stable JSON used for the fields digest of a write token. */
function stableJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry === undefined ? null : entry)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
}

export function fieldsDigestOf(fields: Record<string, unknown>): string {
  return `sha256:${createHash('sha256').update(stableJson(fields), 'utf8').digest('hex')}`
}

export function isValidAppliedWriteToken(value: unknown): value is AppliedWriteToken {
  if (!isPlainObject(value)) return false
  return (
    typeof value.attemptId === 'string' &&
    value.attemptId.trim() !== '' &&
    typeof value.index === 'number' &&
    Number.isInteger(value.index) &&
    value.index >= 0 &&
    typeof value.fieldsDigest === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(value.fieldsDigest)
  )
}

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

/** Remove the internal recovery token before a record leaves the repository. */
function stripInternal(record: OntologyRecord): OntologyRecord {
  const { appliedWrite: _appliedWrite, ...visible } = record
  return visible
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

function assertCallerFields(fields: Record<string, unknown>): void {
  for (const reserved of ['appliedWrite', 'recordRev']) {
    if (Object.prototype.hasOwnProperty.call(fields, reserved)) {
      refuse('invalid-input', `A caller field named ${reserved} is refused; it is top-level storage metadata.`)
    }
  }
}

function revisionOf(record: OntologyRecord | undefined): number {
  if (record === undefined) return 0
  return typeof record.recordRev === 'number' && Number.isInteger(record.recordRev) && record.recordRev >= 1
    ? record.recordRev
    : 1
}

const GOVERNOR_TENANT = 'governor'

export class TenantRepository implements OntologyRepository {
  private readonly store: RepositoryStore
  private readonly clock: () => Date
  private readonly requireGovernorWriteToken: boolean

  constructor(
    store: RepositoryStore,
    options: { now?: () => Date; requireGovernorWriteToken?: boolean } = {},
  ) {
    this.store = store
    this.clock = options.now ?? (() => new Date())
    this.requireGovernorWriteToken = options.requireGovernorWriteToken === true
  }

  now(): Date {
    return new Date(this.clock().getTime())
  }

  async get(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    const owned = assertScope(scope)
    assertType(type)
    const record = await this.store.read(owned, type, assertId(id))
    if (record === undefined) return undefined
    return copy(stripInternal(assertOwned(owned, record)))
  }

  /**
   * Internal recovery read: returns the stored record including its top-level
   * recovery token and revision. Never use this on an API response path.
   */
  async readForRecovery(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    const owned = assertScope(scope)
    assertType(type)
    const record = await this.store.read(owned, type, assertId(id))
    if (record === undefined) return undefined
    const ownedRecord = assertOwned(owned, record)
    if (ownedRecord.appliedWrite !== undefined && !isValidAppliedWriteToken(ownedRecord.appliedWrite)) {
      refuse('store-failure', `Stored ${type} ${id} has a malformed appliedWrite token.`)
    }
    return copy(ownedRecord)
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
    const records = (await this.store.readAll(owned, type)).map((record) => copy(stripInternal(assertOwned(owned, record))))
    return records.sort(byId)
  }

  async delete(scope: TenantScope, type: OntologyType, id: string): Promise<boolean> {
    const owned = assertScope(scope)
    assertType(type)
    const recordId = assertId(id)
    const previous = await this.store.read(owned, type, recordId)
    if (previous !== undefined && owned.tenantId === GOVERNOR_TENANT && previous.appliedWrite !== undefined) {
      refuse('conflict', `Governor record ${type} ${id} carries a write token; an ordinary route cannot delete it.`)
    }
    return this.store.remove(owned, type, recordId)
  }

  async put(scope: TenantScope, input: NewOntologyRecord): Promise<OntologyRecord> {
    return this.write(scope, input, undefined)
  }

  /**
   * Write one governor record with a per-write recovery token. Requires the
   * governor tenant and a valid token whose fields digest matches the record.
   */
  async putGoverned(
    scope: TenantScope,
    input: NewOntologyRecord,
    options: { token: AppliedWriteToken; expectedRev?: number },
  ): Promise<OntologyRecord> {
    const owned = assertScope(scope)
    if (owned.tenantId !== GOVERNOR_TENANT) {
      refuse('invalid-input', 'Governed writes are allowed only in the governor tenant.')
    }
    if (!isPlainObject(options) || !isValidAppliedWriteToken(options.token)) {
      refuse('invalid-input', 'A governor write requires a valid write token.')
    }
    if (options.token.fieldsDigest !== fieldsDigestOf(input.fields)) {
      refuse('invalid-input', 'The write token digest does not match the record fields.')
    }
    return this.write(owned, input, { token: options.token, ...(options.expectedRev === undefined ? {} : { expectedRev: options.expectedRev }) })
  }

  private async write(
    scope: TenantScope,
    input: NewOntologyRecord,
    governed: { token: AppliedWriteToken; expectedRev?: number } | undefined,
  ): Promise<OntologyRecord> {
    const owned = assertScope(scope)
    assertType(input.type)
    const id = assertId(input.id)
    if (!isPlainObject(input.fields)) refuse('invalid-input', `Fields for ${input.type} ${id} must be an object.`)
    assertCallerFields(input.fields)
    if (governed === undefined && this.requireGovernorWriteToken && owned.tenantId === GOVERNOR_TENANT) {
      refuse('invalid-input', 'A governor-tenant write requires a per-write recovery token.')
    }

    const previous = await this.store.read(owned, input.type, id)
    if (previous !== undefined) assertOwned(owned, previous)
    if (owned.tenantId === GOVERNOR_TENANT && previous?.appliedWrite !== undefined && governed === undefined) {
      refuse('conflict', `Governor record ${input.type} ${id} carries a write token; an ordinary route cannot overwrite it.`)
    }

    const expectedRev = governed?.expectedRev ?? input.expectedRev
    if (expectedRev !== undefined) {
      if (typeof expectedRev !== 'number' || !Number.isInteger(expectedRev) || expectedRev < 0) {
        refuse('invalid-input', 'expectedRev must be a non-negative integer.')
      }
      const current = revisionOf(previous)
      if (current !== expectedRev) {
        refuse('conflict', `Revision conflict for ${input.type} ${id}: expected ${expectedRev}, found ${current}.`)
      }
    }

    const at = this.now().toISOString()
    const record: OntologyRecord = {
      id,
      type: input.type,
      tenantId: owned.tenantId,
      fields: copy(input.fields),
      createdAt: previous?.createdAt ?? at,
      updatedAt: at,
      recordRev: revisionOf(previous) + 1,
    }
    if (governed !== undefined) record.appliedWrite = { ...governed.token }
    if (previous) assertAuditAppendOnly(previous, record)
    await this.store.write(owned, record)
    return copy(stripInternal(record))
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

export type DurableWriteOperation =
  | 'mkdir'
  | 'write-file'
  | 'fsync-file'
  | 'close-file'
  | 'rename'
  | 'directory-fsync'
  | 'new-directory-fsync'

export type DurableWriteFaultInjector = (
  operation: DurableWriteOperation,
  context: { path: string; target?: string; directory?: string },
) => void | Error | undefined

export interface FileStoreOptions {
  /** Test hook. It is installed after the startup probe succeeds. */
  faults?: DurableWriteFaultInjector
  /** Disable the probe only for explicit unit tests of the probe itself. */
  skipProbe?: boolean
}

/** A durable-write refusal. `durabilityUncertain` is true when rename happened and the directory fsync failed. */
export class DurableWriteError extends QuicksilverRefusal {
  readonly stage: DurableWriteOperation
  readonly durabilityUncertain: boolean

  constructor(message: string, stage: DurableWriteOperation, durabilityUncertain: boolean) {
    super('store-failure', message)
    this.name = 'DurableWriteError'
    this.stage = stage
    this.durabilityUncertain = durabilityUncertain
  }
}

function fsyncDirectorySync(path: string): void {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

async function fsyncDirectory(path: string): Promise<void> {
  const handle = await open(path, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Startup probe: runtime support and real fsync/rename calls on the configured
 * filesystem. Failure is fail-closed with `store-failure`; there is no fallback.
 */
export function probeDurableFilesystemSync(root: string): void {
  if (process.platform === 'win32') {
    refuse('store-failure', 'Durable storage is unsupported on this platform: directory fsync is unavailable.')
  }
  // Probe the configured directory if it exists. If it does not exist yet,
  // probe the nearest existing ancestor without creating the root: a read-only
  // open of an absent root must not create it.
  let probeRoot = root
  let inspected = false
  let candidate = root
  while (!inspected) {
    try {
      const info = statSync(candidate)
      if (!info.isDirectory()) {
        refuse('store-failure', `Durable storage startup probe failed on ${root}: the path is not a directory.`)
      }
      probeRoot = candidate
      inspected = true
    } catch (error) {
      if (error instanceof QuicksilverRefusal) throw error
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        refuse('store-failure', `Durable storage startup probe failed on ${root}: ${errorMessage(error)}`)
      }
      const parent = dirname(candidate)
      if (parent === candidate) {
        refuse('store-failure', `Durable storage startup probe failed on ${root}: no existing parent directory.`)
      }
      candidate = parent
    }
  }
  const temporary = join(probeRoot, `.durable-probe-${randomUUID()}.tmp`)
  const final = join(probeRoot, `.durable-probe-${randomUUID()}.final`)
  let fd: number | undefined
  let renamed = false
  try {
    fd = openSync(temporary, 'wx', 0o600)
    writeSync(fd, JSON.stringify({ probe: true }), undefined, 'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(temporary, final)
    renamed = true
    fsyncDirectorySync(probeRoot)
    unlinkSync(final)
    renamed = false
    fsyncDirectorySync(probeRoot)
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // The probe is failing closed regardless.
      }
    }
    try {
      unlinkSync(renamed ? final : temporary)
    } catch {
      // Best effort only; the probe still fails closed.
    }
    if (error instanceof QuicksilverRefusal) throw error
    refuse(
      'store-failure',
      `Durable storage startup probe failed on ${root}: ${errorMessage(error)}. No non-durable fallback is used.`,
    )
  }
}

export class FileStore implements RepositoryStore {
  private readonly root: string
  private faultInjector: DurableWriteFaultInjector | undefined
  private probeFailure: QuicksilverRefusal | undefined

  constructor(root: string, options: FileStoreOptions = {}) {
    if (typeof root !== 'string' || root.trim() === '') refuse('invalid-input', 'A storage directory is required for the file store.')
    this.root = root
    if (options.skipProbe !== true) {
      try {
        probeDurableFilesystemSync(root)
      } catch (error) {
        // Keep the refusal for every operation instead of throwing from a
        // constructor that callers may run inside a larger promise chain.
        this.probeFailure =
          error instanceof QuicksilverRefusal
            ? error
            : new QuicksilverRefusal('store-failure', `Durable storage startup probe failed on ${root}: ${errorMessage(error)}.`)
      }
    }
    this.faultInjector = options.faults
  }

  /** Refuse when the startup probe failed. */
  assertReady(): void {
    if (this.probeFailure !== undefined) throw this.probeFailure
  }

  /** Install or clear a test fault injector after the startup probe. */
  setFaultInjector(injector: DurableWriteFaultInjector | undefined): void {
    this.faultInjector = injector
  }

  private inject(operation: DurableWriteOperation, context: { path: string; target?: string; directory?: string }): void {
    if (this.faultInjector === undefined) return
    const result = this.faultInjector(operation, context)
    if (result instanceof Error) throw result
  }

  private directory(scope: TenantScope, type: OntologyType): string {
    return join(this.root, assertScope(scope).tenantId, type)
  }

  private file(scope: TenantScope, type: OntologyType, id: string): string {
    return join(this.directory(scope, type), `${assertId(id)}.json`)
  }

  async read(scope: TenantScope, type: OntologyType, id: string): Promise<OntologyRecord | undefined> {
    this.assertReady()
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
    this.assertReady()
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
    this.assertReady()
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
    this.assertReady()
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

  /**
   * Create the tenant/type chain one level at a time. Every newly created
   * directory and its parent are fsynced before a record is written inside it.
   */
  private async ensureDirectoryChain(directory: string): Promise<void> {
    // The root itself may not exist on a first write. Create it durably before
    // the tenant/type chain.
    try {
      await mkdir(this.root, { mode: 0o700 })
      await fsyncDirectory(dirname(this.root))
      await fsyncDirectory(this.root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const relativePath = relative(this.root, directory)
    const segments = relativePath === '' ? [] : relativePath.split(sep)
    let current = this.root
    const created: string[] = []
    for (const segment of segments) {
      const next = join(current, segment)
      try {
        await mkdir(next, { mode: 0o700 })
        created.push(next)
        this.inject('mkdir', { path: next, directory: current })
        await fsyncDirectory(current)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      current = next
    }
    for (const createdDirectory of created) {
      this.inject('new-directory-fsync', { path: createdDirectory, directory: directory })
      await fsyncDirectory(createdDirectory)
    }
  }

  async write(scope: TenantScope, record: OntologyRecord): Promise<void> {
    this.assertReady()
    const directory = this.directory(scope, record.type)
    const file = this.file(scope, record.type, record.id)
    const temporary = `${file}.${randomUUID()}.tmp`
    let temporaryExists = false
    let stage: DurableWriteOperation = 'mkdir'
    let durabilityUncertain = false
    try {
      await this.ensureDirectoryChain(directory)
      stage = 'write-file'
      const handle = await open(temporary, 'wx', 0o600)
      temporaryExists = true
      try {
        this.inject('write-file', { path: temporary })
        await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8')
        stage = 'fsync-file'
        this.inject('fsync-file', { path: temporary })
        await handle.sync()
      } finally {
        stage = 'close-file'
        this.inject('close-file', { path: temporary })
        await handle.close()
      }
      stage = 'rename'
      this.inject('rename', { path: temporary, target: file })
      await rename(temporary, file)
      temporaryExists = false
      durabilityUncertain = true
      stage = 'directory-fsync'
      this.inject('directory-fsync', { path: directory, target: file })
      await fsyncDirectory(directory)
      durabilityUncertain = false
    } catch (error) {
      if (temporaryExists) {
        try {
          await unlink(temporary)
        } catch {
          // Best effort: never remove or alter the old final record.
        }
      }
      if (error instanceof DurableWriteError) throw error
      if (error instanceof QuicksilverRefusal) throw error
      throw new DurableWriteError(
        `Could not write ${record.type} ${record.id} at ${stage}: ${errorMessage(error)}${durabilityUncertain ? '; durability is uncertain' : ''}`,
        stage,
        durabilityUncertain,
      )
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
  let recordRev = 1
  if (value.recordRev !== undefined) {
    if (typeof value.recordRev !== 'number' || !Number.isInteger(value.recordRev) || value.recordRev < 1) {
      refuse('store-failure', `Stored ${type} ${id} has a malformed recordRev.`)
    }
    recordRev = value.recordRev
  }
  const record: OntologyRecord = {
    id,
    type,
    tenantId: value.tenantId,
    fields: value.fields,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    recordRev,
  }
  if (value.appliedWrite !== undefined) {
    if (!isValidAppliedWriteToken(value.appliedWrite)) {
      refuse('store-failure', `Stored ${type} ${id} has a malformed appliedWrite token.`)
    }
    record.appliedWrite = {
      attemptId: value.appliedWrite.attemptId,
      index: value.appliedWrite.index,
      fieldsDigest: value.appliedWrite.fieldsDigest,
    }
  }
  return record
}
