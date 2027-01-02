/**
 * Gate 2 authority request replay tombstones and single-use assertion ids.
 *
 * The six human-authority actions are recorded by a keyed HMAC-SHA256 digest
 * of the exact request body. A duplicate body within the 180-day retention
 * window is refused. The digest key is never stored with the tombstone; a key
 * identifier is stored and old verification keys may be supplied during
 * rotation so existing entries remain recognisable.
 *
 * Expiry prunes only tombstones and spent assertion ids. It never deletes,
 * invalidates, or shortens governance decisions, approvals, evidence, audit
 * records, or any other governor record. After 180 days duplicate requests are
 * no longer guaranteed to be recognised. This is the accepted bounded G2 replay
 * guarantee.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

import { isPlainObject, refuse } from '../utils/refusal.ts'

export const TOMBSTONE_RETENTION_DAYS = 180
export const REPLAY_HMAC_KEY_MIN_LENGTH = 32
export const REPLAY_HMAC_KEY_MAX_LENGTH = 512

export const AUTHORITY_ACTIONS = [
  'bootstrap-charter',
  'amend-charter',
  'approve',
  'accept',
  'reject',
  'resolve-quarantine',
] as const

export type AuthorityAction = (typeof AUTHORITY_ACTIONS)[number]

export interface ReplayHmacKey {
  keyId: string
  key: string
  active?: boolean
}

export interface GovernorReplayGuardOptions {
  path: string
  keys: readonly ReplayHmacKey[]
  now?: () => Date
  retentionDays?: number
}

interface TombstoneEntry {
  keyId: string
  action: string
  recordedAt: string
  expiresAt: string
}

interface ReplayFile {
  version: 1
  algorithm: 'hmac-sha256'
  entries: Record<string, TombstoneEntry>
  assertions: Record<string, string>
}

const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/

function emptyFile(): ReplayFile {
  return { version: 1, algorithm: 'hmac-sha256', entries: {}, assertions: {} }
}

function validateKey(key: ReplayHmacKey): void {
  if (typeof key !== 'object' || key === null) refuse('invalid-input', 'A replay HMAC key entry must be an object.')
  if (!KEY_ID_PATTERN.test(key.keyId)) refuse('invalid-input', 'A replay HMAC key id is not valid.')
  if (
    typeof key.key !== 'string' ||
    key.key.length < REPLAY_HMAC_KEY_MIN_LENGTH ||
    key.key.length > REPLAY_HMAC_KEY_MAX_LENGTH
  ) {
    refuse(
      'invalid-input',
      `A replay HMAC key must be ${REPLAY_HMAC_KEY_MIN_LENGTH}-${REPLAY_HMAC_KEY_MAX_LENGTH} characters.`,
    )
  }
}

function validateFile(value: unknown): ReplayFile {
  if (!isPlainObject(value)) refuse('store-failure', 'The replay tombstone store is malformed and fails closed.')
  if (value.version !== 1 || value.algorithm !== 'hmac-sha256') {
    refuse('store-failure', 'The replay tombstone store has an unsupported format and fails closed.')
  }
  if (!isPlainObject(value.entries) || !isPlainObject(value.assertions)) {
    refuse('store-failure', 'The replay tombstone store is malformed and fails closed.')
  }
  const entries: Record<string, TombstoneEntry> = {}
  for (const [digest, raw] of Object.entries(value.entries)) {
    if (!DIGEST_PATTERN.test(digest) || !isPlainObject(raw)) {
      refuse('store-failure', 'The replay tombstone store has a malformed entry and fails closed.')
    }
    if (
      typeof raw.keyId !== 'string' ||
      typeof raw.action !== 'string' ||
      typeof raw.recordedAt !== 'string' ||
      typeof raw.expiresAt !== 'string' ||
      Number.isNaN(Date.parse(raw.recordedAt)) ||
      Number.isNaN(Date.parse(raw.expiresAt))
    ) {
      refuse('store-failure', 'The replay tombstone store has a malformed entry and fails closed.')
    }
    entries[digest] = {
      keyId: raw.keyId,
      action: raw.action,
      recordedAt: raw.recordedAt,
      expiresAt: raw.expiresAt,
    }
  }
  const assertions: Record<string, string> = {}
  for (const [jti, expiresAt] of Object.entries(value.assertions)) {
    if (!KEY_ID_PATTERN.test(jti) || typeof expiresAt !== 'string' || Number.isNaN(Date.parse(expiresAt))) {
      refuse('store-failure', 'The replay tombstone store has a malformed assertion entry and fails closed.')
    }
    assertions[jti] = expiresAt
  }
  return { version: 1, algorithm: 'hmac-sha256', entries, assertions }
}

export class GovernorReplayGuard {
  private readonly path: string
  private readonly keys: ReplayHmacKey[]
  private readonly activeKey: ReplayHmacKey
  private readonly now: () => Date
  private readonly retentionDays: number
  private tail: Promise<void> = Promise.resolve()
  private loaded = false
  private state: ReplayFile = emptyFile()

  constructor(options: GovernorReplayGuardOptions) {
    if (!isPlainObject(options)) refuse('invalid-input', 'Replay guard options are required.')
    if (typeof options.path !== 'string' || options.path.trim() === '') {
      refuse('invalid-input', 'The replay tombstone store path is required.')
    }
    if (!Array.isArray(options.keys) || options.keys.length === 0) {
      refuse('invalid-input', 'At least one replay HMAC key is required.')
    }
    const ids = new Set<string>()
    for (const key of options.keys) {
      validateKey(key)
      if (ids.has(key.keyId)) refuse('invalid-input', 'Replay HMAC key ids must be unique.')
      ids.add(key.keyId)
    }
    const active = options.keys.filter((key) => key.active === true)
    if (active.length !== 1) refuse('invalid-input', 'Exactly one replay HMAC key must be active.')
    const retentionDays = options.retentionDays ?? TOMBSTONE_RETENTION_DAYS
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > TOMBSTONE_RETENTION_DAYS) {
      refuse('invalid-input', `Replay tombstone retention must be 1-${TOMBSTONE_RETENTION_DAYS} days.`)
    }
    this.path = options.path.trim()
    this.keys = options.keys.map((key) => ({ ...key }))
    this.activeKey = active[0]!
    this.now = options.now ?? (() => new Date())
    this.retentionDays = retentionDays
  }

  private async serialized<T>(work: () => Promise<T>): Promise<T> {
    const run = this.tail.then(work, work)
    this.tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    try {
      const text = await readFile(this.path, 'utf8')
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        refuse('store-failure', 'The replay tombstone store is not valid JSON and fails closed.')
      }
      this.state = validateFile(parsed)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.state = emptyFile()
      } else if (error instanceof Error && error.name === 'QuicksilverRefusal') {
        throw error
      } else {
        refuse('store-failure', 'The replay tombstone store could not be read and fails closed.')
      }
    }
    this.loaded = true
  }

  private async persist(): Promise<void> {
    const dir = dirname(this.path)
    await mkdir(dir, { recursive: true })
    const temp = `${this.path}.${process.pid}.${Date.now()}.tmp`
    const handle = await open(temp, 'w', 0o600)
    try {
      await handle.writeFile(`${JSON.stringify(this.state)}\n`, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temp, this.path)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private prune(nowMs: number): void {
    for (const [digest, entry] of Object.entries(this.state.entries)) {
      if (Date.parse(entry.expiresAt) <= nowMs) delete this.state.entries[digest]
    }
    for (const [jti, expiresAt] of Object.entries(this.state.assertions)) {
      if (Date.parse(expiresAt) <= nowMs) delete this.state.assertions[jti]
    }
  }

  private digestWith(key: ReplayHmacKey, body: Buffer): string {
    return createHmac('sha256', key.key).update(body).digest('hex')
  }

  private findEntry(body: Buffer): { digest: string; entry: TombstoneEntry } | undefined {
    for (const key of this.keys) {
      const digest = this.digestWith(key, body)
      const entry = this.state.entries[digest]
      if (entry !== undefined) return { digest, entry }
    }
    return undefined
  }

  /** Load and validate the store without recording anything. */
  async ready(): Promise<void> {
    return this.serialized(async () => {
      await this.ensureLoaded()
    })
  }

  /** True when a live tombstone exists for this exact body. */
  async hasTombstone(body: string | Buffer): Promise<boolean> {
    return this.serialized(async () => {
      await this.ensureLoaded()
      const nowMs = this.now().getTime()
      this.prune(nowMs)
      return this.findEntry(Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')) !== undefined
    })
  }

  /**
   * Record one authority request and refuse a duplicate within the retention
   * window. This must be called before the action runs so a refused action is
   * still single-use.
   */
  async consumeAuthorityRequest(
    rawBody: string | Buffer,
    action: AuthorityAction,
  ): Promise<{ digest: string; expiresAt: string }> {
    if (!(AUTHORITY_ACTIONS as readonly string[]).includes(action)) {
      refuse('invalid-input', `Replay tombstones apply only to the six authority actions, not ${String(action)}.`)
    }
    return this.serialized(async () => {
      await this.ensureLoaded()
      const now = this.now()
      const nowMs = now.getTime()
      this.prune(nowMs)
      const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8')
      const existing = this.findEntry(body)
      if (existing !== undefined) {
        refuse('conflict', `Duplicate authority request refused: this ${action} body was already used.`)
      }
      const digest = this.digestWith(this.activeKey, body)
      const expiresAt = new Date(nowMs + this.retentionDays * 24 * 60 * 60 * 1000).toISOString()
      this.state.entries[digest] = {
        keyId: this.activeKey.keyId,
        action,
        recordedAt: now.toISOString(),
        expiresAt,
      }
      await this.persist()
      return { digest, expiresAt }
    })
  }

  /** Record one assertion id as spent until it expires. */
  async consumeAssertion(jti: string, expiresAtMs: number): Promise<void> {
    if (!KEY_ID_PATTERN.test(jti)) refuse('invalid-input', 'The assertion id is not valid.')
    if (!Number.isFinite(expiresAtMs)) refuse('invalid-input', 'The assertion expiry is not valid.')
    return this.serialized(async () => {
      await this.ensureLoaded()
      const nowMs = this.now().getTime()
      this.prune(nowMs)
      if (Object.prototype.hasOwnProperty.call(this.state.assertions, jti)) {
        refuse('conflict', 'The authority assertion was already used.')
      }
      if (expiresAtMs <= nowMs) refuse('unauthorized', 'The authority assertion is expired.')
      this.state.assertions[jti] = new Date(expiresAtMs).toISOString()
      await this.persist()
    })
  }

  /** Test-only equality helper for keyed digests without exposing storage internals. */
  digestFor(body: string | Buffer, keyId?: string): string {
    const key = keyId === undefined ? this.activeKey : this.keys.find((entry) => entry.keyId === keyId)
    if (key === undefined) refuse('unknown-record', `No replay HMAC key ${String(keyId)} is configured.`)
    const bodyBytes = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
    return this.digestWith(key, bodyBytes)
  }

  /** Compare two digests in constant time for configuration and test checks. */
  static digestsEqual(left: string, right: string): boolean {
    const a = Buffer.from(left, 'utf8')
    const b = Buffer.from(right, 'utf8')
    return a.length === b.length && timingSafeEqual(a, b)
  }
}
