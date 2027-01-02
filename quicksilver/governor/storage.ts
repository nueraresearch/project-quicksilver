/**
 * Governor storage foundation (Phase 2, storage stage).
 *
 * This module implements the accepted durable-storage primitives only:
 *
 * - single-host process lock over the governor state directory (`flock`),
 * - an in-process FIFO serialization point,
 * - per-write recovery tokens on governor records (`TenantRepository.putGoverned`),
 * - a durable protocol/recovery log separate from the business audit log,
 * - commit-time receipts and recovery classification from durable state only.
 *
 * It does not implement authentication, assertion signing, replay protection,
 * tombstones, static credential policy, or later lifecycle integration.
 *
 * The startup filesystem probe proves that the runtime can perform the needed
 * fsync and rename calls on this filesystem. It does not prove hardware
 * power-loss durability.
 */

import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import {
  DurableWriteError,
  FileStore,
  TenantRepository,
  fieldsDigestOf,
  probeDurableFilesystemSync,
  type DurableWriteFaultInjector,
} from '../repository/index.ts'
import { errorMessage, isPlainObject, QuicksilverRefusal, refuse, type RefusalCode } from '../utils/refusal.ts'
import type { NewOntologyRecord, OntologyRecord, TenantScope } from '../utils/types.ts'
import {
  GovernorAuditLog,
  appendIntegrityFailureRecord,
  type AuditIntegrityScope,
  type GovernorAuditEntry,
  type GovernorAuditEventInput,
  type GovernorAuditVerification,
  type StoredAuditEnvelope,
} from './audit.ts'
import { canonicalJson, sha256Hex } from './canonical.ts'
import { GOVERNOR_PRINCIPALS, GOVERNOR_TENANT_ID } from './types.ts'

export const GOVERNOR_STATE_SCOPE: TenantScope = {
  tenantId: GOVERNOR_TENANT_ID,
  principalId: GOVERNOR_PRINCIPALS.lifecycle,
}

// ---------------------------------------------------------------------------
// Process lock (parent-owned descriptor, flock applied by a helper)
// ---------------------------------------------------------------------------

export interface GovernorProcessLock {
  readonly path: string
  /** PID of the short-lived util-linux `flock` helper that applied the lock. */
  readonly helperPid: number | undefined
  release(): Promise<void>
  /** True only while the parent still owns the open descriptor carrying the lock. */
  isHeld(): boolean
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

/**
 * Acquire a non-blocking exclusive kernel `flock` over the governor state
 * directory. Node has no native `flock` binding, so the parent opens the lock
 * file and keeps that descriptor open. The short-lived util-linux `flock`
 * helper receives the descriptor as child fd 3 and locks that inherited open
 * file description (`flock -n -x -E 42 3`), then exits. The lock therefore
 * belongs to the parent's descriptor, not to the helper process: helper exit
 * or death cannot release it. Ownership ends only when the parent closes the
 * descriptor (normal release) or the parent process exits or crashes. The
 * lock file is created once and never unlinked or replaced. Only Linux is
 * accepted by the platform gate; other platforms fail closed with no
 * PID/socket fallback. Ownership checks also verify that the lock file path
 * still resolves to the open locked descriptor's device and inode, so an
 * external replacement or deletion of the path is detected and fails closed.
 */
export async function acquireGovernorProcessLock(lockPath: string): Promise<GovernorProcessLock> {
  if (typeof lockPath !== 'string' || lockPath.trim() === '') refuse('invalid-input', 'A governor lock path is required.')
  if (process.platform !== 'linux') {
    refuse('store-failure', `Single-host governor storage locking is supported only on linux; unsupported on ${process.platform}; no fallback is used.`)
  }
  const check = spawnSync('flock', ['--version'], { encoding: 'utf8' })
  if (check.error !== undefined || check.status !== 0) {
    refuse('store-failure', 'The kernel flock helper is unavailable; governor storage fails closed with no fallback.')
  }
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  // Create, but never unlink or replace, the lock file. Keep this descriptor
  // open for the whole lock lifetime: the flock is attached to its open file
  // description, which the parent owns.
  const lockFd = openSync(lockPath, 'a', 0o600)
  let lockDev: number
  let lockIno: number
  try {
    const descriptor = fstatSync(lockFd)
    lockDev = descriptor.dev
    lockIno = descriptor.ino
  } catch (error) {
    try {
      closeSync(lockFd)
    } catch {
      // The lock was never acquired.
    }
    refuse('store-failure', `The governor lock file descriptor could not be checked: ${errorMessage(error)}`)
  }
  // Pass the open descriptor as child fd 3. `flock 3` applies LOCK_EX|LOCK_NB to
  // the same open file description the parent holds and exits. Readiness is
  // the helper's exit status, never a timer. Do not treat a helper crash after
  // it applied the lock as failure to own it: on failure we close the parent
  // descriptor, which releases any lock held on that description.
  const helper = spawnSync('flock', ['-n', '-x', '-E', '42', '3'], {
    stdio: ['ignore', 'ignore', 'ignore', lockFd],
  })
  if (helper.error !== undefined) {
    try {
      closeSync(lockFd)
    } catch {
      // Best effort on the failure path.
    }
    refuse('store-failure', `The governor lock helper could not start: ${helper.error.message}`)
  }
  if (helper.signal !== null) {
    try {
      closeSync(lockFd)
    } catch {
      // Best effort on the failure path.
    }
    refuse('store-failure', `The governor lock helper was terminated by signal ${helper.signal} before ownership was confirmed.`)
  }
  if (helper.status === 42) {
    try {
      closeSync(lockFd)
    } catch {
      // Best effort on the failure path.
    }
    refuse('conflict', `The governor state directory is already locked by another process: ${lockPath}`)
  }
  if (helper.status !== 0) {
    try {
      closeSync(lockFd)
    } catch {
      // Best effort on the failure path.
    }
    refuse('store-failure', `The governor lock helper exited with status ${String(helper.status)}.`)
  }

  // Verify that the lock file path still resolves to the same device and
  // inode as the open locked descriptor. A missing path, permission or stat
  // failure, or a different file at the path returns false and fails closed.
  const pathMatchesDescriptor = (): boolean => {
    try {
      const current = statSync(lockPath)
      return current.dev === lockDev && current.ino === lockIno
    } catch {
      return false
    }
  }
  // Confirm path identity before returning success on acquisition.
  if (!pathMatchesDescriptor()) {
    try {
      closeSync(lockFd)
    } catch {
      // Best effort on the failure path.
    }
    refuse('store-failure', `Governor process lock ownership was lost: the lock file path no longer refers to the locked file after acquisition: ${lockPath}`)
  }

  let held = true
  const ownsDescriptor = (): boolean => {
    if (!held) return false
    try {
      const descriptor = fstatSync(lockFd)
      if (descriptor.dev !== lockDev || descriptor.ino !== lockIno) return false
    } catch {
      return false
    }
    return pathMatchesDescriptor()
  }
  return {
    path: lockPath,
    helperPid: helper.pid,
    isHeld: ownsDescriptor,
    async release(): Promise<void> {
      if (!held) return
      // Close the descriptor only if it still refers to the locked file. A
      // descriptor closed or lost outside this lock object may have been
      // reused by the runtime; never close an unrelated descriptor.
      let ownsLockFile = false
      try {
        const descriptor = fstatSync(lockFd)
        ownsLockFile = descriptor.dev === lockDev && descriptor.ino === lockIno
      } catch {
        ownsLockFile = false
      }
      const pathIntact = pathMatchesDescriptor()
      // Mark not held before closing. Closing the parent's last descriptor to
      // this open file description releases the kernel lock.
      held = false
      if (ownsLockFile) {
        try {
          closeSync(lockFd)
        } catch {
          // The descriptor was already lost; the lock is not held.
        }
      }
      // Never report a successful close when the path no longer refers to the
      // locked file. The descriptor is closed above; the loss stays permanent.
      if (!pathIntact) {
        refuse('store-failure', `Governor process lock ownership was lost: the lock file path no longer refers to the locked file: ${lockPath}`)
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Recovery protocol log
// ---------------------------------------------------------------------------

export type RecoveryClassification =
  | 'operation-abandoned'
  | 'operation-partial'
  | 'operation-committed-recovered'
  | 'operation-inconsistent'
  | 'operation-unresolved'
  | 'operation-commit-reconciled'
  | 'storage-recovery-integrity-failure'

export type RecoveryLogKind =
  | 'operation-attempt'
  | 'audit-only'
  | 'operation-writes-applied'
  | 'operation-commit'
  | 'operation-completed'
  | 'classification'

export interface RecoveryLogEntry {
  seq: number
  at: string
  kind: RecoveryLogKind
  attemptId: string
  event?: string
  details: Record<string, unknown>
  prevHash: string
  hash: string
}

export interface RecoveryLogState {
  valid: boolean
  entries: RecoveryLogEntry[]
  errors: string[]
  partialTail: boolean
  logAheadAdopted: boolean
}

export const RECOVERY_LOG_GENESIS = '0'.repeat(64)

function recoveryEntryHash(body: Omit<RecoveryLogEntry, 'hash'>): string {
  return sha256Hex(canonicalJson(body))
}

function parseRecoveryEntry(line: string, lineNumber: number, errors: string[]): RecoveryLogEntry | undefined {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    errors.push(`Recovery log line ${lineNumber} is not valid JSON.`)
    return undefined
  }
  if (
    !isPlainObject(value) ||
    typeof value.seq !== 'number' ||
    !Number.isInteger(value.seq) ||
    typeof value.at !== 'string' ||
    typeof value.kind !== 'string' ||
    typeof value.attemptId !== 'string' ||
    typeof value.prevHash !== 'string' ||
    typeof value.hash !== 'string' ||
    !isPlainObject(value.details) ||
    (value.event !== undefined && typeof value.event !== 'string')
  ) {
    errors.push(`Recovery log line ${lineNumber} is not a valid governor recovery entry.`)
    return undefined
  }
  return {
    seq: value.seq,
    at: value.at,
    kind: value.kind as RecoveryLogKind,
    attemptId: value.attemptId,
    ...(value.event === undefined ? {} : { event: value.event }),
    details: value.details,
    prevHash: value.prevHash,
    hash: value.hash,
  }
}

function rewriteDurable(path: string, text: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeSync(fd, text, undefined, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
  fsyncDirectorySync(dirname(path))
}

export class GovernorRecoveryLog {
  readonly path: string
  readonly headPath: string
  private readonly clock: () => Date
  private readonly fault: ((input: { kind: RecoveryLogKind; attemptId: string; event?: string }) => void | Error) | undefined

  constructor(
    path: string,
    clock: () => Date = () => new Date(),
    fault?: (input: { kind: RecoveryLogKind; attemptId: string; event?: string }) => void | Error,
  ) {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new QuicksilverRefusal('invalid-input', 'A governor recovery log path is required.')
    }
    this.path = path
    this.headPath = `${path}.head`
    this.clock = clock
    this.fault = fault
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  }

  /**
   * Verify the recovery log and its checkpoint. A torn final fragment without
   * a newline is a partial tail and is ignored; a valid log that extends past
   * its checkpoint is log-ahead and is adopted. A checkpoint ahead of the log,
   * a broken chain, or a missing/corrupt checkpoint fails closed.
   */
  readState(): RecoveryLogState {
    const errors: string[] = []
    const entries: RecoveryLogEntry[] = []
    let partialTail = false
    let logAheadAdopted = false

    if (existsSync(this.path)) {
      let raw: string
      try {
        raw = readFileSync(this.path, 'utf8')
      } catch (error) {
        return {
          valid: false,
          entries: [],
          errors: [`The recovery log could not be read: ${errorMessage(error)}`],
          partialTail: false,
          logAheadAdopted: false,
        }
      }
      let text = raw
      if (text !== '' && !text.endsWith('\n')) {
        partialTail = true
        const lastNewline = text.lastIndexOf('\n')
        text = lastNewline === -1 ? '' : text.slice(0, lastNewline + 1)
      }
      const lines = text.split('\n').filter((line) => line !== '')
      let previousHash = RECOVERY_LOG_GENESIS
      let expectedSeq = 1
      for (const [index, line] of lines.entries()) {
        const entry = parseRecoveryEntry(line, index + 1, errors)
        if (entry === undefined) continue
        if (entry.seq !== expectedSeq) errors.push(`Recovery entry ${index + 1} has sequence ${entry.seq}; expected ${expectedSeq}.`)
        if (entry.prevHash !== previousHash) errors.push(`Recovery entry ${index + 1} does not chain to the previous entry.`)
        if (
          entry.hash !==
          recoveryEntryHash({
            seq: entry.seq,
            at: entry.at,
            kind: entry.kind,
            attemptId: entry.attemptId,
            ...(entry.event === undefined ? {} : { event: entry.event }),
            details: entry.details,
            prevHash: entry.prevHash,
          })
        ) {
          errors.push(`Recovery entry ${index + 1} does not match its hash; it was altered.`)
        }
        previousHash = entry.hash
        expectedSeq += 1
        entries.push(entry)
      }

      if (entries.length === 0) {
        if (existsSync(this.headPath)) errors.push('The recovery checkpoint exists but the recovery log is empty.')
      } else if (!existsSync(this.headPath)) {
        errors.push('The recovery checkpoint is missing.')
      } else {
        let head: unknown
        try {
          head = JSON.parse(readFileSync(this.headPath, 'utf8'))
        } catch {
          errors.push('The recovery checkpoint is corrupt.')
        }
        if (isPlainObject(head)) {
          const last = entries.at(-1)!
          if (typeof head.sequence !== 'number' || typeof head.hash !== 'string') {
            errors.push('The recovery checkpoint is not a valid checkpoint.')
          } else if (head.sequence > last.seq) {
            errors.push('The recovery checkpoint is ahead of the recovery log.')
          } else if (head.sequence === last.seq) {
            if (head.hash !== last.hash) errors.push('The recovery log tail does not match its checkpoint.')
          } else {
            const atHead = head.sequence === 0 ? undefined : entries.find((entry) => entry.seq === head.sequence)
            const expectedHash = atHead?.hash ?? RECOVERY_LOG_GENESIS
            if (head.hash !== expectedHash) errors.push('The recovery checkpoint does not match the recovery log.')
            else logAheadAdopted = true
          }
        } else if (head !== undefined) {
          errors.push('The recovery checkpoint is not an object.')
        }
      }
    } else if (existsSync(this.headPath)) {
      errors.push('The recovery checkpoint exists but the recovery log is missing.')
    }

    return { valid: errors.length === 0, entries, errors, partialTail, logAheadAdopted }
  }

  /** Repair a torn tail and adopt a valid log-ahead checkpoint durably. */
  recover(): RecoveryLogState {
    const state = this.readState()
    if (!state.valid) return state
    if (state.partialTail) {
      const text = state.entries.map((entry) => `${JSON.stringify(entry)}\n`).join('')
      rewriteDurable(this.path, text)
    }
    if (state.entries.length > 0) {
      const last = state.entries.at(-1)!
      this.writeHead(last.seq, last.hash)
    }
    return state
  }

  private writeHead(sequence: number, hash: string): void {
    const temporary = `${this.headPath}.${randomUUID()}.tmp`
    let created = false
    try {
      const fd = openSync(temporary, 'wx', 0o600)
      created = true
      try {
        writeSync(fd, JSON.stringify({ sequence, hash }), undefined, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temporary, this.headPath)
      created = false
      fsyncDirectorySync(dirname(this.headPath))
    } catch (error) {
      if (created) {
        try {
          unlinkSync(temporary)
        } catch {
          // Best effort only.
        }
      }
      if (error instanceof QuicksilverRefusal) throw error
      refuse('store-failure', `The governor recovery checkpoint could not be written: ${errorMessage(error)}`)
    }
  }

  append(input: {
    kind: RecoveryLogKind
    attemptId: string
    event?: string
    details?: Record<string, unknown>
  }): RecoveryLogEntry {
    if (typeof input.kind !== 'string' || input.kind.trim() === '') {
      refuse('invalid-input', 'A recovery log entry kind is required.')
    }
    if (typeof input.attemptId !== 'string' || input.attemptId.trim() === '') {
      refuse('invalid-input', 'A recovery log attempt id is required.')
    }
    if (this.fault !== undefined) {
      const injected = this.fault(input)
      if (injected instanceof Error) throw injected
    }
    const state = this.recover()
    if (!state.valid) {
      refuse('conflict', `Governor recovery log integrity check failed: ${state.errors.join(' ')}`)
    }
    const last = state.entries.at(-1)
    const seq = (last?.seq ?? 0) + 1
    const prevHash = last?.hash ?? RECOVERY_LOG_GENESIS
    const body: Omit<RecoveryLogEntry, 'hash'> = {
      seq,
      at: this.clock().toISOString(),
      kind: input.kind,
      attemptId: input.attemptId,
      ...(input.event === undefined ? {} : { event: input.event }),
      details: input.details === undefined ? {} : { ...input.details },
      prevHash,
    }
    const entry: RecoveryLogEntry = { ...body, hash: recoveryEntryHash(body) }
    let fd: number | undefined
    try {
      fd = openSync(this.path, 'a', 0o600)
      writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      fsyncDirectorySync(dirname(this.path))
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // The append is failing closed regardless.
        }
      }
      if (error instanceof QuicksilverRefusal) throw error
      refuse('store-failure', `The governor recovery entry could not be written: ${errorMessage(error)}`)
    }
    this.writeHead(entry.seq, entry.hash)
    return { ...entry, details: { ...entry.details } }
  }
}

// ---------------------------------------------------------------------------
// Durable protocol types
// ---------------------------------------------------------------------------

export interface PlannedWrite {
  type: string
  id: string
  index: number
  fieldsDigest: string
  expectedRev?: number
}

export interface ReceiptWrite {
  type: string
  id: string
  index: number
  fieldsDigest: string
}

export interface BusinessEventInput {
  event: string
  actor?: string
  details?: Record<string, unknown>
}

export type AuditOnlyOutcome = 'completed' | 'failed'

export interface AuditOnlyAttemptInput {
  attemptId?: string
  actor: string
  action?: string
  purpose: string
}

export interface AuditOnlyCompletionInput {
  outcome: AuditOnlyOutcome
  sideEffect: string
}

export interface AttemptState {
  attemptId: string
  actor: string
  action?: string
  auditOnly?: boolean
  purpose?: string
  outcome?: AuditOnlyOutcome
  sideEffect?: string
  businessWrites?: number
  completedAt?: string
  plannedWrites: PlannedWrite[]
  receipt?: ReceiptWrite[]
  commit?: { businessEvent?: BusinessEventInput; auditSeq?: number }
  completed: boolean
  classifications: Array<{ event: string; details: Record<string, unknown> }>
}

export interface RecoveryReport {
  performed: boolean
  attempts: AttemptState[]
  pending: string[]
  classifications: Array<{ attemptId: string; event: string; details: Record<string, unknown> }>
  blocked: string[]
  integrityFailures: string[]
  auditValid: boolean
  recoveryLogValid: boolean
  partialTailRepaired: boolean
  logAheadAdopted: boolean
  failClosed: boolean
}

export interface GovernorStorageOptions {
  /** Single locked directory that holds records, business audit, recovery log and lock file. */
  stateDir: string
  /** Optional audit path; it must be inside `stateDir`. Defaults to `<stateDir>/governor-audit.jsonl`. */
  auditPath?: string
  clock?: () => Date
  /** Test hook passed to the native FileStore after its startup probe. */
  faults?: DurableWriteFaultInjector
  /** Test hook for recovery-log append failure during recovery. */
  recoveryAppendFault?: (input: { kind: RecoveryLogKind; attemptId: string; event?: string }) => void | Error
}

export interface OperationWriteInput {
  type: NewOntologyRecord['type']
  id: string
  fields: Record<string, unknown>
  expectedRev?: number
}

export interface OperationResult {
  attemptId: string
  records: OntologyRecord[]
  receipt: ReceiptWrite[]
  businessEvent?: BusinessEventInput & { auditSeq?: number }
  classification?: never
}

export interface BeginAttemptInput {
  attemptId?: string
  actor: string
  action?: string
  plannedWrites: Array<OperationWriteInput>
}

export interface PerformOperationInput {
  attemptId?: string
  actor: string
  action?: string
  writes: OperationWriteInput[]
  businessEvent?: BusinessEventInput
}

/**
 * Narrow gated port for lifecycle code. It exposes only serialized gated
 * operations inside one operation scope. It does not expose the repository,
 * the raw audit log, the recovery log, the lock path, or `serialize`.
 */
interface GovernorOperationScopeHandle {
  scope: GovernorOperationScope
  deactivate(): Promise<void>
}

/**
 * Narrow gated port for lifecycle code. It exposes only the serialized
 * operation-scope entry point, never raw storage internals.
 */
export interface GovernorOperationPort {
  withOperationScope<T>(task: (scope: GovernorOperationScope) => Promise<T> | T): Promise<T>
}

export interface GovernorOperationScope {
  now(): Date
  appendAuditEvidence(input: GovernorAuditEventInput): GovernorAuditEntry
  verifyAudit(): GovernorAuditVerification
  auditEntries(): StoredAuditEnvelope[]
  get(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined>
  list(type: NewOntologyRecord['type']): Promise<OntologyRecord[]>
  readRecordForRecovery(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined>
  beginAttempt(input: BeginAttemptInput): Promise<AttemptState>
  writeRecord(attemptId: string, index: number, record: NewOntologyRecord): Promise<OntologyRecord>
  recordWritesApplied(attemptId: string): Promise<ReceiptWrite[]>
  recordBusinessCommit(
    attemptId: string,
    businessEvent: BusinessEventInput,
  ): Promise<{ attemptId: string; businessEvent: BusinessEventInput; auditSeq: number }>
  completeAttempt(attemptId: string): Promise<void>
  performOperation(input: PerformOperationInput): Promise<OperationResult>
  beginAuditOnlyAttempt(input: AuditOnlyAttemptInput): Promise<AttemptState>
  completeAuditOnlyAttempt(attemptId: string, input: AuditOnlyCompletionInput): Promise<void>
}

function assertInside(parent: string, child: string): void {
  const relativePath = relative(resolve(parent), resolve(child))
  if (relativePath === '' || relativePath.startsWith('..') || isAbsolute(relativePath) || relativePath.split(sep).includes('..')) {
    refuse('invalid-input', 'All governor storage files must stay inside the locked governor state directory.')
  }
}

function assertWritePlan(writes: PlannedWrite[]): void {
  if (!Array.isArray(writes)) refuse('invalid-input', 'Planned writes must be a list.')
  for (const write of writes) {
    if (!isPlainObject(write) || typeof write.type !== 'string' || typeof write.id !== 'string') {
      refuse('invalid-input', 'Each planned write needs a type, id and index.')
    }
    if (!Number.isInteger(write.index) || write.index < 0) refuse('invalid-input', 'A planned write index must be a non-negative integer.')
    if (typeof write.fieldsDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(write.fieldsDigest)) {
      refuse('invalid-input', 'A planned write needs a fields digest.')
    }
  }
}

function readAttempts(entries: RecoveryLogEntry[], errors: string[]): Map<string, AttemptState> {
  const attempts = new Map<string, AttemptState>()
  for (const entry of entries) {
    const existing = attempts.get(entry.attemptId)
    if (entry.kind === 'operation-attempt') {
      if (existing !== undefined) {
        errors.push(`Attempt ${entry.attemptId} has more than one operation-attempt event.`)
        continue
      }
      const planned = entry.details.plannedWrites
      const actor = typeof entry.details.actor === 'string' ? entry.details.actor : ''
      if (!Array.isArray(planned) || actor === '') {
        errors.push(`Attempt ${entry.attemptId} has a malformed operation-attempt event.`)
        continue
      }
      attempts.set(entry.attemptId, {
        attemptId: entry.attemptId,
        actor,
        ...(typeof entry.details.action === 'string' ? { action: entry.details.action } : {}),
        plannedWrites: planned as PlannedWrite[],
        completed: false,
        classifications: [],
      })
      continue
    }
    if (entry.kind === 'audit-only') {
      if (existing !== undefined) {
        errors.push(`Attempt ${entry.attemptId} has more than one open event.`)
        continue
      }
      const planned = entry.details.plannedWrites
      const actor = typeof entry.details.actor === 'string' ? entry.details.actor : ''
      const purpose = typeof entry.details.purpose === 'string' ? entry.details.purpose : ''
      if (!Array.isArray(planned) || planned.length !== 0 || actor === '' || purpose.trim() === '') {
        errors.push(`Attempt ${entry.attemptId} has a malformed audit-only open event.`)
        continue
      }
      attempts.set(entry.attemptId, {
        attemptId: entry.attemptId,
        actor,
        ...(typeof entry.details.action === 'string' ? { action: entry.details.action } : {}),
        auditOnly: true,
        purpose,
        plannedWrites: [],
        completed: false,
        classifications: [],
      })
      continue
    }
    if (existing === undefined) {
      errors.push(`Recovery entry ${entry.seq} refers to unknown attempt ${entry.attemptId}.`)
      continue
    }
    if (entry.kind === 'operation-writes-applied') {
      if (existing.auditOnly === true) {
        errors.push(`Attempt ${entry.attemptId} is audit-only and cannot have a writes-applied receipt.`)
        continue
      }
      if (existing.receipt !== undefined) {
        errors.push(`Attempt ${entry.attemptId} has more than one writes-applied receipt.`)
        continue
      }
      if (!Array.isArray(entry.details.writes)) {
        errors.push(`Attempt ${entry.attemptId} has a malformed writes-applied receipt.`)
        continue
      }
      existing.receipt = entry.details.writes as ReceiptWrite[]
    } else if (entry.kind === 'operation-commit') {
      if (existing.auditOnly === true) {
        errors.push(`Attempt ${entry.attemptId} is audit-only and cannot have a commit event.`)
        continue
      }
      if (existing.commit !== undefined) {
        errors.push(`Attempt ${entry.attemptId} has more than one commit event.`)
        continue
      }
      existing.commit = {
        ...(isPlainObject(entry.details.businessEvent)
          ? { businessEvent: entry.details.businessEvent as unknown as BusinessEventInput }
          : {}),
        ...(typeof entry.details.auditSeq === 'number' ? { auditSeq: entry.details.auditSeq } : {}),
      }
    } else if (entry.kind === 'operation-completed') {
      if (existing.completed) {
        errors.push(`Attempt ${entry.attemptId} has more than one completion event.`)
        continue
      }
      if (existing.auditOnly === true) {
        const outcome = entry.details.outcome
        const sideEffect = entry.details.sideEffect
        const businessWrites = entry.details.businessWrites
        const completedAt = entry.details.completedAt
        if (
          (outcome !== 'completed' && outcome !== 'failed') ||
          typeof sideEffect !== 'string' ||
          sideEffect.trim() === '' ||
          businessWrites !== 0 ||
          typeof completedAt !== 'string' ||
          completedAt.trim() === ''
        ) {
          errors.push(`Attempt ${entry.attemptId} has a malformed audit-only completion event.`)
          continue
        }
        existing.completed = true
        existing.outcome = outcome
        existing.sideEffect = sideEffect
        existing.businessWrites = 0
        existing.completedAt = completedAt
      } else {
        existing.completed = true
      }
    } else if (entry.kind === 'classification') {
      if (typeof entry.event !== 'string' || entry.event.trim() === '') {
        errors.push(`Attempt ${entry.attemptId} has a classification without an event name.`)
        continue
      }
      existing.classifications.push({ event: entry.event, details: { ...entry.details } })
    } else {
      errors.push(`Recovery entry ${entry.seq} has unknown kind ${String(entry.kind)}.`)
    }
  }
  return attempts
}

function latestClassification(attempt: AttemptState): string | undefined {
  return attempt.classifications.at(-1)?.event
}

function blockedAttemptIds(attempts: Map<string, AttemptState>): string[] {
  const blocked: string[] = []
  for (const attempt of attempts.values()) {
    const latest = latestClassification(attempt)
    if (latest === 'operation-unresolved' || latest === 'operation-partial' || latest === 'operation-inconsistent' || latest === 'storage-recovery-integrity-failure') {
      blocked.push(attempt.attemptId)
    }
  }
  return blocked.sort()
}

// ---------------------------------------------------------------------------
// GovernorStorage
// ---------------------------------------------------------------------------

export class GovernorStorage {
  readonly stateDir: string
  readonly recordsDir: string
  readonly auditPath: string
  readonly recoveryLogPath: string
  readonly lockPath: string
  readonly repository: TenantRepository
  readonly audit: GovernorAuditLog
  readonly recoveryLog: GovernorRecoveryLog
  private readonly lock: GovernorProcessLock
  private readonly scope: TenantScope
  private readonly clock: () => Date
  private readonly auditIntegrityFailurePath: string
  private readonly auditIntegrityScope: AuditIntegrityScope
  private readonly attempts = new Map<string, AttemptState>()
  private readonly blocked = new Set<string>()
  private failClosed = false
  private failClosedReason: string | undefined
  private report: RecoveryReport
  private queue: Promise<void> = Promise.resolve()
  private closed = false

  private constructor(
    options: GovernorStorageOptions,
    clock: () => Date,
    lock: GovernorProcessLock,
    repository: TenantRepository,
    audit: GovernorAuditLog,
    recoveryLog: GovernorRecoveryLog,
  ) {
    this.stateDir = options.stateDir
    this.recordsDir = join(options.stateDir, 'records')
    this.auditPath = audit.path
    this.recoveryLogPath = recoveryLog.path
    this.lockPath = lock.path
    this.lock = lock
    this.repository = repository
    this.audit = audit
    this.recoveryLog = recoveryLog
    this.scope = GOVERNOR_STATE_SCOPE
    this.clock = clock
    this.auditIntegrityFailurePath = join(options.stateDir, 'governor-audit.jsonl.integrity-failures')
    this.auditIntegrityScope = Object.freeze({
      recordIntegrityFailure: (errors: readonly string[]): void => {
        if (!Array.isArray(errors) || errors.some((entry) => typeof entry !== 'string')) {
          refuse('invalid-input', 'Audit integrity failure errors must be a list of strings.')
        }
        try {
          appendIntegrityFailureRecord(this.auditIntegrityFailurePath, this.clock().toISOString(), errors)
        } catch (error) {
          refuse('store-failure', `The governor audit integrity failure record could not be written: ${errorMessage(error)}`)
        }
      },
    })
    this.report = {
      performed: false,
      attempts: [],
      pending: [],
      classifications: [],
      blocked: [],
      integrityFailures: [],
      auditValid: false,
      recoveryLogValid: false,
      partialTailRepaired: false,
      logAheadAdopted: false,
      failClosed: false,
    }
  }

  static async open(options: GovernorStorageOptions): Promise<GovernorStorage> {
    if (!isPlainObject(options) || typeof options.stateDir !== 'string' || options.stateDir.trim() === '') {
      refuse('invalid-input', 'Governor storage requires a state directory.')
    }
    const stateDir = resolve(options.stateDir)
    const auditPath = resolve(options.auditPath ?? join(stateDir, 'governor-audit.jsonl'))
    assertInside(stateDir, auditPath)
    const recordsDir = join(stateDir, 'records')
    const recoveryLogPath = join(stateDir, 'recovery-log.jsonl')
    const lockPath = join(stateDir, 'governor.lock')
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    fsyncDirectorySync(stateDir)
    const lock = await acquireGovernorProcessLock(lockPath)
    try {
      const clock = options.clock ?? (() => new Date())
      // The native startup probe runs after the single-host lock is held and
      // before recovery or serving. Failure refuses with no fallback.
      probeDurableFilesystemSync(recordsDir)
      const store = new FileStore(recordsDir, {
        skipProbe: true,
        ...(options.faults === undefined ? {} : { faults: options.faults }),
      })
      const repository = new TenantRepository(store, { now: clock, requireGovernorWriteToken: true })
      const audit = new GovernorAuditLog(auditPath, clock)
      const recoveryLog = new GovernorRecoveryLog(
        recoveryLogPath,
        clock,
        options.recoveryAppendFault,
      )
      const storage = new GovernorStorage(
        { ...options, stateDir },
        clock,
        lock,
        repository,
        audit,
        recoveryLog,
      )
      await storage.recover()
      return storage
    } catch (error) {
      await lock.release()
      throw error
    }
  }

  isFailClosed(): boolean {
    return this.failClosed || this.closed
  }

  failClosedError(): QuicksilverRefusal | undefined {
    if (!this.failClosed && !this.closed) return undefined
    return new QuicksilverRefusal(
      'store-failure',
      this.closed
        ? 'Governor storage is closed.'
        : `Governor storage is recovery-required: ${this.failClosedReason ?? 'durability or integrity could not be established.'}`,
    )
  }

  /**
   * Confirm lock ownership before every protected storage operation. The lock
   * belongs to the parent's open descriptor; `isHeld()` checks that the
   * descriptor is still open and still refers to the locked file. Loss of
   * ownership is permanent fail-closed, never a retry or fallback.
   */
  ensureReady(): void {
    if (!this.closed && !this.failClosed && !this.lock.isHeld()) {
      this.failClosed = true
      this.failClosedReason = 'governor process lock ownership was lost'
    }
    const error = this.failClosedError()
    if (error !== undefined) throw error
  }

  blockedAttempts(): string[] {
    return [...this.blocked].sort()
  }

  recoveryReport(): RecoveryReport {
    return {
      ...this.report,
      attempts: this.report.attempts.map((attempt) => ({ ...attempt, classifications: attempt.classifications.map((entry) => ({ ...entry })) })),
      pending: [...this.report.pending],
      classifications: this.report.classifications.map((entry) => ({ ...entry })),
      blocked: [...this.report.blocked],
      integrityFailures: [...this.report.integrityFailures],
      failClosed: this.report.failClosed || this.failClosed,
    }
  }

  /** In-process FIFO serialization point. Every queued task starts only after the previous finishes. */
  serialize<T>(task: () => Promise<T> | T): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async close(): Promise<void> {
    this.closed = true
    await this.lock.release()
  }

  // -------------------------------------------------------------------------
  // Public queued primitives
  // -------------------------------------------------------------------------

  /** Time from the same injected clock used by the repository and the audit log. This has no durable side effect and does not check lock ownership. */
  now(): Date {
    return new Date(this.clock().getTime())
  }

  async appendAuditEvidence(input: GovernorAuditEventInput): Promise<GovernorAuditEntry> {
    return this.serialize(() => this.appendAuditEvidenceInternal(input))
  }

  async verifyAudit(): Promise<GovernorAuditVerification> {
    return this.serialize(() => this.verifyAuditInternal())
  }

  async auditEntries(): Promise<StoredAuditEnvelope[]> {
    return this.serialize(() => this.auditEntriesInternal())
  }

  async beginAuditOnlyAttempt(input: AuditOnlyAttemptInput): Promise<AttemptState> {
    return this.serialize(() => this.beginAuditOnlyAttemptInternal(input))
  }

  async completeAuditOnlyAttempt(attemptId: string, input: AuditOnlyCompletionInput): Promise<void> {
    await this.serialize(() => this.completeAuditOnlyAttemptInternal(attemptId, input))
  }

  /**
   * Run one lifecycle operation inside one FIFO serialized scope. Audit evidence
   * access and governed writes in the task stay ordered together, and the task
   * receives only the narrow gated port, never raw storage internals.
   */
  async withOperationScope<T>(task: (scope: GovernorOperationScope) => Promise<T> | T): Promise<T> {
    if (typeof task !== 'function') refuse('invalid-input', 'An operation scope needs a task function.')
    return this.serialize(async () => {
      this.ensureReady()
      const handle = this.createOperationScope()
      try {
        return await task(handle.scope)
      } finally {
        // The scope ends when the callback settles. New scope calls refuse at
        // once, and the serialization slot is held until every async scope
        // operation already started has settled.
        await handle.deactivate()
      }
    })
  }

  async beginAttempt(input: BeginAttemptInput): Promise<AttemptState> {
    return this.serialize(() => this.beginAttemptInternal(input))
  }

  async writeRecord(
    attemptId: string,
    index: number,
    record: NewOntologyRecord,
  ): Promise<OntologyRecord> {
    return this.serialize(() => this.writeRecordInternal(attemptId, index, record))
  }

  async recordWritesApplied(attemptId: string): Promise<ReceiptWrite[]> {
    return this.serialize(() => this.recordWritesAppliedInternal(attemptId))
  }

  async recordBusinessCommit(
    attemptId: string,
    businessEvent: BusinessEventInput,
  ): Promise<{ attemptId: string; businessEvent: BusinessEventInput; auditSeq: number }> {
    return this.serialize(() => this.recordBusinessCommitInternal(attemptId, businessEvent))
  }

  async completeAttempt(attemptId: string): Promise<void> {
    await this.serialize(() => this.completeAttemptInternal(attemptId))
  }

  /**
   * The accepted protocol in one call:
   * attempt event -> per-record tokenized writes -> writes-applied receipt ->
   * business commit event -> ledger completion.
   */
  async performOperation(input: PerformOperationInput): Promise<OperationResult> {
    return this.serialize(() => this.performOperationInternal(input))
  }

  async get(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
    return this.serialize(() => this.getInternal(type, id))
  }

  async list(type: NewOntologyRecord['type']): Promise<OntologyRecord[]> {
    return this.serialize(() => this.listInternal(type))
  }

  async readRecordForRecovery(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
    return this.serialize(() => this.readRecordForRecoveryInternal(type, id))
  }

  /** Internal-recovery read that always reads the actual recovered durable file. */
  async readRecovered(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
    return this.serialize(() => {
      this.ensureReady()
      return this.repository.readForRecovery(this.scope, type, id)
    })
  }

  // -------------------------------------------------------------------------
  // Internal protocol methods (already inside the FIFO queue)
  // -------------------------------------------------------------------------

  private createOperationScope(): GovernorOperationScopeHandle {
    let active = true
    const pending = new Set<Promise<void>>()
    const inactiveRefusal = (): QuicksilverRefusal =>
      new QuicksilverRefusal(
        'conflict',
        'The governor operation scope has ended; scope operations are refused after the enclosing task settles.',
      )
    const requireActive = (): void => {
      if (!active) throw inactiveRefusal()
    }
    const track = <R>(operation: () => Promise<R>): Promise<R> => {
      if (!active) return Promise.reject(inactiveRefusal())
      let result: Promise<R>
      try {
        result = Promise.resolve(operation())
      } catch (error) {
        return Promise.reject(error)
      }
      const done = result.then(
        () => {
          pending.delete(done)
        },
        () => {
          pending.delete(done)
        },
      )
      pending.add(done)
      return result
    }
    const scope: GovernorOperationScope = {
      now: () => {
        requireActive()
        return this.now()
      },
      appendAuditEvidence: (input) => {
        requireActive()
        return this.appendAuditEvidenceInternal(input)
      },
      verifyAudit: () => {
        requireActive()
        return this.verifyAuditInternal()
      },
      auditEntries: () => {
        requireActive()
        return this.auditEntriesInternal()
      },
      get: (type, id) => track(() => this.getInternal(type, id)),
      list: (type) => track(() => this.listInternal(type)),
      readRecordForRecovery: (type, id) => track(() => this.readRecordForRecoveryInternal(type, id)),
      beginAttempt: (input) => track(() => this.beginAttemptInternal(input)),
      writeRecord: (attemptId, index, record) => track(() => this.writeRecordInternal(attemptId, index, record)),
      recordWritesApplied: (attemptId) => track(() => this.recordWritesAppliedInternal(attemptId)),
      recordBusinessCommit: (attemptId, businessEvent) =>
        track(() => this.recordBusinessCommitInternal(attemptId, businessEvent)),
      completeAttempt: (attemptId) => track(() => this.completeAttemptInternal(attemptId)),
      performOperation: (input) => track(() => this.performOperationInternal(input)),
      beginAuditOnlyAttempt: (input) => track(() => this.beginAuditOnlyAttemptInternal(input)),
      completeAuditOnlyAttempt: (attemptId, input) =>
        track(() => this.completeAuditOnlyAttemptInternal(attemptId, input)),
    }
    return {
      scope: Object.freeze(scope),
      async deactivate(): Promise<void> {
        active = false
        while (pending.size > 0) {
          await Promise.all([...pending])
        }
      },
    }
  }

  private auditIntegrityFailureMessage(errors: readonly string[]): string {
    return `Governor audit integrity check failed (audit-integrity-invalid): ${errors.join(' ')}`
  }

  /**
   * Storage-internal audit check. It does not call `ensureReady()`: callers
   * first pass the gated readiness check. An invalid audit set makes storage
   * fail closed as `audit-integrity-invalid` before the failure record is
   * written through the narrow integrity scope.
   */
  private withAuditIntegrityFailure(purpose?: string): GovernorAuditVerification {
    const verification = this.audit.inspect()
    if (verification.valid) return verification
    this.failClosed = true
    this.failClosedReason = `audit-integrity-invalid: ${verification.errors.join(' ')}`
    if (purpose === undefined) {
      try {
        this.auditIntegrityScope.recordIntegrityFailure(verification.errors)
      } catch (error) {
        this.report.integrityFailures.push(`Audit integrity failure record could not be written: ${errorMessage(error)}`)
      }
      return verification
    }
    // A lifecycle audit query that detects invalid audit content journals one
    // zero-write audit-only attempt around the failure-record side effect.
    const actor = 'governor-storage'
    const attemptId = `audit-only-${randomUUID()}`
    let opened = false
    try {
      this.recoveryLog.append({
        kind: 'audit-only',
        attemptId,
        details: { actor, action: purpose, purpose, plannedWrites: [] },
      })
      const attempt: AttemptState = {
        attemptId,
        actor,
        action: purpose,
        auditOnly: true,
        purpose,
        plannedWrites: [],
        completed: false,
        classifications: [],
      }
      this.attempts.set(attemptId, attempt)
      opened = true
    } catch (error) {
      this.report.integrityFailures.push(`Audit integrity query attempt could not be opened: ${errorMessage(error)}`)
    }
    let recorded = false
    try {
      this.auditIntegrityScope.recordIntegrityFailure(verification.errors)
      recorded = true
    } catch (error) {
      this.report.integrityFailures.push(`Audit integrity failure record could not be written: ${errorMessage(error)}`)
    }
    if (opened && recorded) {
      const completedAt = this.clock().toISOString()
      try {
        this.recoveryLog.append({
          kind: 'operation-completed',
          attemptId,
          details: {
            outcome: 'failed',
            sideEffect: 'audit-integrity-failure-recorded',
            businessWrites: 0,
            completedAt,
          },
        })
        const attempt = this.attempts.get(attemptId)!
        attempt.completed = true
        attempt.outcome = 'failed'
        attempt.sideEffect = 'audit-integrity-failure-recorded'
        attempt.businessWrites = 0
        attempt.completedAt = completedAt
      } catch (error) {
        this.failClosed = true
        this.report.integrityFailures.push(
          `Audit integrity query attempt completion could not be written: ${errorMessage(error)}`,
        )
      }
    }
    return verification
  }

  private appendAuditEvidenceInternal(input: GovernorAuditEventInput): GovernorAuditEntry {
    this.ensureReady()
    if (!isPlainObject(input)) refuse('invalid-input', 'Audit evidence needs an event and actor.')
    if (typeof input.event !== 'string' || input.event.trim() === '') {
      refuse('invalid-input', 'A governor audit event name is required.')
    }
    if (typeof input.actor !== 'string' || input.actor.trim() === '') {
      refuse('invalid-input', 'A governor audit actor is required.')
    }
    if (input.details !== undefined) {
      if (!isPlainObject(input.details)) refuse('invalid-input', 'Audit evidence details must be an object.')
      if (Object.prototype.hasOwnProperty.call(input.details, 'attemptId')) {
        refuse('invalid-input', 'Audit evidence details must not include attemptId; only a business commit audit entry may carry it.')
      }
    }
    const verification = this.withAuditIntegrityFailure()
    if (!verification.valid) refuse('conflict', this.auditIntegrityFailureMessage(verification.errors))
    try {
      return this.audit.append({
        event: input.event,
        actor: input.actor,
        ...(input.details === undefined ? {} : { details: { ...input.details } }),
      })
    } catch (error) {
      this.failClosed = true
      this.failClosedReason = `audit evidence append failed: ${errorMessage(error)}`
      throw error
    }
  }

  private verifyAuditInternal(): GovernorAuditVerification {
    this.ensureReady()
    return this.withAuditIntegrityFailure('audit-integrity-verify')
  }

  private auditEntriesInternal(): StoredAuditEnvelope[] {
    this.ensureReady()
    const verification = this.withAuditIntegrityFailure('audit-integrity-entries')
    if (!verification.valid) refuse('conflict', this.auditIntegrityFailureMessage(verification.errors))
    return verification.entries
  }

  private getInternal(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
    this.ensureReady()
    return this.repository.get(this.scope, type, id)
  }

  private listInternal(type: NewOntologyRecord['type']): Promise<OntologyRecord[]> {
    this.ensureReady()
    return this.repository.list(this.scope, type)
  }

  private readRecordForRecoveryInternal(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
    this.ensureReady()
    return this.repository.readForRecovery(this.scope, type, id)
  }

  private async performOperationInternal(input: PerformOperationInput): Promise<OperationResult> {
    this.ensureReady()
    if (!Array.isArray(input.writes)) refuse('invalid-input', 'Operation writes must be a list.')
    const attempt = await this.beginAttemptInternal({
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      actor: input.actor,
      ...(input.action === undefined ? {} : { action: input.action }),
      plannedWrites: input.writes,
    })
    const records: OntologyRecord[] = []
    try {
      for (const [index, write] of input.writes.entries()) {
        records.push(
          await this.writeRecordInternal(attempt.attemptId, index, {
            id: write.id,
            type: write.type,
            fields: write.fields,
            ...(write.expectedRev === undefined ? {} : { expectedRev: write.expectedRev }),
          }),
        )
      }
    } catch (error) {
      if (error instanceof DurableWriteError && error.durabilityUncertain) {
        this.recordDurabilityUncertain(attempt.attemptId, error)
        throw error
      }
      // A non-directory-fsync failure never produces a receipt or commit.
      // Leave the attempt for recovery classification; do not retry.
      if (this.latest(attempt.attemptId) === undefined) {
        this.tryClassify(attempt.attemptId, records.length === 0 ? 'operation-abandoned' : 'operation-partial', {
          reason: `live write failure: ${errorMessage(error)}`,
        })
      }
      throw error
    }
    if (this.blocked.has(attempt.attemptId)) {
      refuse('store-failure', `Attempt ${attempt.attemptId} is blocked and requires explicit resolution.`)
    }
    const receipt = await this.recordWritesAppliedInternal(attempt.attemptId)
    let committedBusinessEvent: OperationResult['businessEvent']
    if (input.businessEvent !== undefined) {
      const committed = await this.recordBusinessCommitInternal(attempt.attemptId, input.businessEvent)
      committedBusinessEvent = { ...committed.businessEvent, auditSeq: committed.auditSeq }
    }
    await this.completeAttemptInternal(attempt.attemptId)
    return {
      attemptId: attempt.attemptId,
      records,
      receipt,
      ...(committedBusinessEvent === undefined ? {} : { businessEvent: committedBusinessEvent }),
    }
  }

  private async beginAuditOnlyAttemptInternal(input: AuditOnlyAttemptInput): Promise<AttemptState> {
    this.ensureReady()
    if (!isPlainObject(input) || typeof input.actor !== 'string' || input.actor.trim() === '') {
      refuse('invalid-input', 'An audit-only attempt needs an actor.')
    }
    if (typeof input.purpose !== 'string' || input.purpose.trim() === '') {
      refuse('invalid-input', 'An audit-only attempt needs a purpose.')
    }
    const attemptId = input.attemptId === undefined ? `attempt-${randomUUID()}` : this.attemptIdOf(input.attemptId)
    if (this.attempts.has(attemptId)) refuse('conflict', `Governor operation attempt ${attemptId} already exists.`)
    this.recoveryLog.append({
      kind: 'audit-only',
      attemptId,
      details: {
        actor: input.actor,
        ...(input.action === undefined ? {} : { action: input.action }),
        purpose: input.purpose,
        plannedWrites: [],
      },
    })
    const attempt: AttemptState = {
      attemptId,
      actor: input.actor,
      ...(input.action === undefined ? {} : { action: input.action }),
      auditOnly: true,
      purpose: input.purpose,
      plannedWrites: [],
      completed: false,
      classifications: [],
    }
    this.attempts.set(attemptId, attempt)
    return { ...attempt, plannedWrites: [], classifications: [] }
  }

  private async completeAuditOnlyAttemptInternal(attemptIdInput: string, input: AuditOnlyCompletionInput): Promise<void> {
    this.ensureReady()
    const attemptId = this.attemptIdOf(attemptIdInput)
    const attempt = this.assertAttempt(attemptId)
    if (attempt.auditOnly !== true) refuse('invalid-input', `Attempt ${attemptId} is not an audit-only attempt.`)
    if (attempt.completed) refuse('conflict', `Attempt ${attemptId} already has a completion event.`)
    if (!isPlainObject(input) || (input.outcome !== 'completed' && input.outcome !== 'failed')) {
      refuse('invalid-input', 'An audit-only completion outcome must be completed or failed.')
    }
    if (typeof input.sideEffect !== 'string' || input.sideEffect.trim() === '') {
      refuse('invalid-input', 'An audit-only completion needs a side effect description.')
    }
    const completedAt = this.clock().toISOString()
    try {
      this.recoveryLog.append({
        kind: 'operation-completed',
        attemptId,
        details: {
          outcome: input.outcome,
          sideEffect: input.sideEffect,
          businessWrites: 0,
          completedAt,
        },
      })
    } catch (error) {
      this.failClosed = true
      this.failClosedReason = `completion event append failed for attempt ${attemptId}: ${errorMessage(error)}`
      throw error
    }
    attempt.completed = true
    attempt.outcome = input.outcome
    attempt.sideEffect = input.sideEffect
    attempt.businessWrites = 0
    attempt.completedAt = completedAt
  }

  private latest(attemptId: string): string | undefined {
    const attempt = this.attempts.get(attemptId)
    return attempt === undefined ? undefined : latestClassification(attempt)
  }

  private assertAttempt(attemptId: string): AttemptState {
    const attempt = this.attempts.get(attemptId)
    if (attempt === undefined) refuse('unknown-record', `Governor operation attempt ${attemptId} does not exist.`)
    if (this.blocked.has(attemptId)) {
      refuse('store-failure', `Governor operation attempt ${attemptId} is blocked and requires explicit offline resolution.`)
    }
    return attempt
  }

  private attemptIdOf(value: unknown): string {
    if (typeof value !== 'string' || value.trim() === '') refuse('invalid-input', 'An attempt id is required.')
    return value.trim()
  }

  private async beginAttemptInternal(input: BeginAttemptInput): Promise<AttemptState> {
    this.ensureReady()
    if (!isPlainObject(input) || typeof input.actor !== 'string' || input.actor.trim() === '') {
      refuse('invalid-input', 'A storage attempt needs an actor.')
    }
    if (!Array.isArray(input.plannedWrites)) refuse('invalid-input', 'A storage attempt needs a write plan.')
    const attemptId = input.attemptId === undefined ? `attempt-${randomUUID()}` : this.attemptIdOf(input.attemptId)
    if (this.attempts.has(attemptId)) refuse('conflict', `Governor operation attempt ${attemptId} already exists.`)
    const plannedWrites: PlannedWrite[] = input.plannedWrites.map((write, index) => {
      if (!isPlainObject(write) || typeof write.type !== 'string' || typeof write.id !== 'string' || !isPlainObject(write.fields)) {
        refuse('invalid-input', 'Each planned write needs a type, id and fields object.')
      }
      return {
        type: write.type,
        id: write.id,
        index,
        fieldsDigest: fieldsDigestOf(write.fields),
        ...(write.expectedRev === undefined ? {} : { expectedRev: write.expectedRev }),
      }
    })
    assertWritePlan(plannedWrites)
    this.recoveryLog.append({
      kind: 'operation-attempt',
      attemptId,
      details: {
        actor: input.actor,
        ...(input.action === undefined ? {} : { action: input.action }),
        plannedWrites,
      },
    })
    const attempt: AttemptState = {
      attemptId,
      actor: input.actor,
      ...(input.action === undefined ? {} : { action: input.action }),
      plannedWrites,
      completed: false,
      classifications: [],
    }
    this.attempts.set(attemptId, attempt)
    return { ...attempt, plannedWrites: [...attempt.plannedWrites], classifications: [] }
  }

  private async writeRecordInternal(
    attemptIdInput: string,
    index: number,
    record: NewOntologyRecord,
  ): Promise<OntologyRecord> {
    this.ensureReady()
    const attemptId = this.attemptIdOf(attemptIdInput)
    const attempt = this.assertAttempt(attemptId)
    if (!Number.isInteger(index) || index < 0) refuse('invalid-input', 'A write index must be a non-negative integer.')
    const planned = attempt.plannedWrites.find((write) => write.index === index)
    if (planned === undefined) refuse('invalid-input', `Attempt ${attemptId} has no planned write at index ${index}.`)
    if (planned.type !== record.type || planned.id !== record.id) {
      refuse('invalid-input', `Write index ${index} does not match the planned type and id for attempt ${attemptId}.`)
    }
    const token = {
      attemptId,
      index,
      fieldsDigest: fieldsDigestOf(record.fields),
    }
    try {
      return await this.repository.putGoverned(
        this.scope,
        record,
        {
          token,
          ...(record.expectedRev === undefined ? {} : { expectedRev: record.expectedRev }),
        },
      )
    } catch (error) {
      if (error instanceof DurableWriteError && error.durabilityUncertain) {
        this.recordDurabilityUncertain(attemptId, error)
      }
      throw error
    }
  }

  private recordDurabilityUncertain(attemptId: string, error: DurableWriteError): void {
    this.failClosed = true
    this.failClosedReason = `directory fsync failed for attempt ${attemptId}: ${error.message}`
    if (this.blocked.has(attemptId)) return
    const attempt = this.attempts.get(attemptId)
    if (attempt !== undefined) {
      try {
        this.recoveryLog.append({
          kind: 'classification',
          attemptId,
          event: 'operation-unresolved',
          details: {
            marker: true,
            durabilityUncertain: true,
            stage: error.stage,
            reason: error.message,
          },
        })
        attempt.classifications.push({
          event: 'operation-unresolved',
          details: { marker: true, durabilityUncertain: true, stage: error.stage, reason: error.message },
        })
      } catch (appendError) {
        // No durable marker could be written: remain fail-closed and require manual intervention.
        this.failClosedReason = `directory fsync failed for attempt ${attemptId} and the unresolved marker could not be written: ${errorMessage(appendError)}`
      }
    }
    this.blocked.add(attemptId)
  }

  private tryClassify(attemptId: string, event: RecoveryClassification, details: Record<string, unknown>): boolean {
    const attempt = this.attempts.get(attemptId)
    try {
      this.recoveryLog.append({
        kind: 'classification',
        attemptId,
        event,
        details,
      })
      attempt?.classifications.push({ event, details: { ...details } })
      this.report.classifications.push({ attemptId, event, details: { ...details } })
      if (
        event === 'operation-unresolved' ||
        event === 'operation-partial' ||
        event === 'operation-inconsistent' ||
        event === 'storage-recovery-integrity-failure'
      ) {
        this.blocked.add(attemptId)
      }
      return true
    } catch (error) {
      // Audit append failure during recovery keeps the operation blocked and
      // the process fail-closed. No automatic retry is attempted.
      this.failClosed = true
      this.failClosedReason = `classification append failed for attempt ${attemptId}: ${errorMessage(error)}`
      this.blocked.add(attemptId)
      this.report.integrityFailures.push(`Classification append failed for attempt ${attemptId}: ${errorMessage(error)}`)
      return false
    }
  }

  private async recordWritesAppliedInternal(attemptIdInput: string): Promise<ReceiptWrite[]> {
    this.ensureReady()
    const attemptId = this.attemptIdOf(attemptIdInput)
    const attempt = this.assertAttempt(attemptId)
    if (attempt.auditOnly === true) refuse('invalid-input', `Attempt ${attemptId} is audit-only and cannot have a writes-applied receipt.`)
    if (attempt.receipt !== undefined) refuse('conflict', `Attempt ${attemptId} already has a writes-applied receipt.`)
    const writes: ReceiptWrite[] = attempt.plannedWrites.map((write) => ({
      type: write.type,
      id: write.id,
      index: write.index,
      fieldsDigest: write.fieldsDigest,
    }))
    this.recoveryLog.append({
      kind: 'operation-writes-applied',
      attemptId,
      details: { writes },
    })
    attempt.receipt = writes
    return writes.map((write) => ({ ...write }))
  }

  private async recordBusinessCommitInternal(
    attemptIdInput: string,
    businessEvent: BusinessEventInput,
  ): Promise<{ attemptId: string; businessEvent: BusinessEventInput; auditSeq: number }> {
    this.ensureReady()
    const attemptId = this.attemptIdOf(attemptIdInput)
    const attempt = this.assertAttempt(attemptId)
    if (attempt.auditOnly === true) refuse('invalid-input', `Attempt ${attemptId} is audit-only and cannot have a commit event.`)
    if (attempt.receipt === undefined) {
      refuse('conflict', `Attempt ${attemptId} needs a writes-applied receipt before a business commit event.`)
    }
    if (attempt.commit !== undefined) refuse('conflict', `Attempt ${attemptId} already has a commit event.`)
    if (!isPlainObject(businessEvent) || typeof businessEvent.event !== 'string' || businessEvent.event.trim() === '') {
      refuse('invalid-input', 'A business commit event needs an event name.')
    }
    const actor = businessEvent.actor ?? attempt.actor
    const verification = this.withAuditIntegrityFailure()
    if (!verification.valid) refuse('conflict', this.auditIntegrityFailureMessage(verification.errors))
    let auditEntry: ReturnType<GovernorAuditLog['append']>
    try {
      auditEntry = this.audit.append({
        event: businessEvent.event,
        actor,
        details: {
          ...(businessEvent.details ?? {}),
          attemptId,
        },
      })
    } catch (error) {
      this.failClosed = true
      this.failClosedReason = `business audit append failed for attempt ${attemptId}: ${errorMessage(error)}`
      throw error
    }
    const commitDetails: Record<string, unknown> = {
      businessEvent: {
        event: businessEvent.event,
        actor,
        details: businessEvent.details ?? {},
      },
      auditSeq: auditEntry.seq,
    }
    try {
      this.recoveryLog.append({
        kind: 'operation-commit',
        attemptId,
        details: commitDetails,
      })
    } catch (error) {
      // The business audit event is already durable, so recovery can reconcile
      // this committed attempt from commit evidence without comparing current records.
      this.failClosed = true
      this.failClosedReason = `commit marker append failed for attempt ${attemptId}: ${errorMessage(error)}`
      throw error
    }
    attempt.commit = { businessEvent: { event: businessEvent.event, actor, details: businessEvent.details ?? {} }, auditSeq: auditEntry.seq }
    return {
      attemptId,
      businessEvent: { event: businessEvent.event, actor, details: businessEvent.details ?? {} },
      auditSeq: auditEntry.seq,
    }
  }

  private async completeAttemptInternal(attemptIdInput: string): Promise<void> {
    this.ensureReady()
    const attemptId = this.attemptIdOf(attemptIdInput)
    const attempt = this.assertAttempt(attemptId)
    if (attempt.auditOnly === true) refuse('invalid-input', `Attempt ${attemptId} is audit-only; use completeAuditOnlyAttempt.`)
    if (attempt.completed) refuse('conflict', `Attempt ${attemptId} already has a completion event.`)
    if (attempt.commit === undefined) refuse('conflict', `Attempt ${attemptId} cannot complete without a commit event.`)
    try {
      this.recoveryLog.append({
        kind: 'operation-completed',
        attemptId,
        details: {},
      })
    } catch (error) {
      this.failClosed = true
      this.failClosedReason = `completion event append failed for attempt ${attemptId}: ${errorMessage(error)}`
      throw error
    }
    attempt.completed = true
  }

  // -------------------------------------------------------------------------
  // Recovery
  // -------------------------------------------------------------------------

  private async recover(): Promise<void> {
    const report = this.report
    report.performed = true

    // Business audit integrity is checked, never bypassed. Inspection here is
    // read-only: fail closed as audit-integrity-invalid before any failure
    // record is written, then record through the hardened AuditIntegrityScope
    // after recovery-log integrity is known.
    let auditEntries: StoredAuditEnvelope[] = []
    let auditErrors: string[] = []
    try {
      const verification = this.audit.inspect()
      report.auditValid = verification.valid
      auditEntries = verification.entries
      auditErrors = [...verification.errors]
    } catch (error) {
      report.auditValid = false
      auditErrors = [errorMessage(error)]
    }
    const auditInvalid = !report.auditValid
    if (auditInvalid) {
      this.failClosed = true
      this.failClosedReason = `audit-integrity-invalid: ${auditErrors.join(' ')}`
    }

    let state = this.recoveryLog.recover()
    report.recoveryLogValid = state.valid
    report.partialTailRepaired = state.partialTail
    report.logAheadAdopted = state.logAheadAdopted
    if (!state.valid) {
      this.failClosed = true
      this.failClosedReason = `recovery log integrity check failed: ${state.errors.join(' ')}`
      report.integrityFailures.push(...state.errors)
      if (auditInvalid) {
        report.integrityFailures.push(...auditErrors)
        this.recordOpenAuditIntegrityFailure(auditErrors, false)
      }
      report.failClosed = true
      return
    }

    const errors: string[] = []
    const attempts = readAttempts(state.entries, errors)
    if (errors.length > 0) {
      this.failClosed = true
      this.failClosedReason = `recovery protocol check failed: ${errors.join(' ')}`
      report.integrityFailures.push(...errors)
      for (const attempt of attempts.values()) this.attempts.set(attempt.attemptId, attempt)
      report.blocked = blockedAttemptIds(this.attempts)
      for (const id of report.blocked) this.blocked.add(id)
      if (auditInvalid) {
        report.integrityFailures.push(...auditErrors)
        this.recordOpenAuditIntegrityFailure(auditErrors, false)
      }
      report.failClosed = true
      return
    }
    for (const attempt of attempts.values()) {
      this.attempts.set(attempt.attemptId, attempt)
    }

    const businessAudit = report.auditValid ? auditEntries : []
    const auditCommitEvidence = new Set<string>()
    for (const entry of businessAudit) {
      const attemptId = entry.details.attemptId
      if (typeof attemptId === 'string' && entry.event.trim() !== '') auditCommitEvidence.add(attemptId)
    }

    const pending: string[] = []
    for (const attempt of this.attempts.values()) {
      const latest = latestClassification(attempt)
      if (attempt.completed && latest === undefined) continue
      const committed = attempt.commit !== undefined || auditCommitEvidence.has(attempt.attemptId)
      if (committed) {
        const receiptOk = attempt.receipt !== undefined
        if (receiptOk) {
          if (latest !== 'operation-committed-recovered') {
            this.tryClassify(attempt.attemptId, 'operation-commit-reconciled', {
              evidence: attempt.commit !== undefined ? 'operation-commit' : 'business-audit-event',
              note: 'reconciled from commit evidence without comparing mutable current records',
            })
            this.tryClassify(attempt.attemptId, 'operation-committed-recovered', {
              source: 'commit-evidence',
            })
          }
          continue
        }
        this.tryClassify(attempt.attemptId, 'operation-inconsistent', {
          reason: 'commit evidence exists without a writes-applied receipt',
        })
        continue
      }

      // An already-terminal classification that is not the live durability marker needs no new work.
      if (
        latest === 'operation-abandoned' ||
        latest === 'operation-committed-recovered' ||
        latest === 'operation-partial' ||
        latest === 'operation-inconsistent' ||
        latest === 'storage-recovery-integrity-failure'
      ) {
        continue
      }
      if (latest === 'operation-unresolved' && !attempt.classifications.at(-1)?.details.marker) continue

      pending.push(attempt.attemptId)
      await this.classifyPendingAttempt(attempt)
    }

    if (auditInvalid) {
      report.integrityFailures.push(...auditErrors)
      this.recordOpenAuditIntegrityFailure(auditErrors, true)
    }

    report.attempts = [...this.attempts.values()]
    report.pending = pending.sort()
    report.blocked = blockedAttemptIds(this.attempts)
    for (const id of report.blocked) this.blocked.add(id)
    if (report.blocked.length > 0 && !this.failClosed) {
      this.failClosed = true
      this.failClosedReason = `recovered operations require explicit offline resolution: ${report.blocked.join(', ')}`
    }
    report.failClosed = this.failClosed
  }

  /**
   * Invalid-audit open path. The fail-closed state is already set before this
   * runs. When the recovery log is valid, the open integrity check is
   * journaled as a zero-write audit-only attempt. The failure record is written
   * through the hardened AuditIntegrityScope. A successful record closes the
   * attempt as failed; a failed record leaves the attempt open so the next open
   * classifies it as F0 operation-abandoned and retries under a new attempt.
   * This method never throws and never clears fail-closed state.
   */
  private recordOpenAuditIntegrityFailure(errors: readonly string[], canJournal: boolean): void {
    const actor = 'governor-storage'
    const purpose = 'audit-integrity-open-check'
    const attemptId = `audit-only-${randomUUID()}`
    let opened = false
    if (canJournal) {
      try {
        this.recoveryLog.append({
          kind: 'audit-only',
          attemptId,
          details: { actor, purpose, plannedWrites: [] },
        })
        const attempt: AttemptState = {
          attemptId,
          actor,
          auditOnly: true,
          purpose,
          plannedWrites: [],
          completed: false,
          classifications: [],
        }
        this.attempts.set(attemptId, attempt)
        opened = true
      } catch (error) {
        this.failClosed = true
        this.report.integrityFailures.push(`Audit integrity open attempt could not be opened: ${errorMessage(error)}`)
      }
    }
    let recorded = false
    try {
      this.auditIntegrityScope.recordIntegrityFailure(errors)
      recorded = true
    } catch (error) {
      this.report.integrityFailures.push(`Audit integrity failure record could not be written: ${errorMessage(error)}`)
    }
    if (opened && recorded) {
      const completedAt = this.clock().toISOString()
      try {
        this.recoveryLog.append({
          kind: 'operation-completed',
          attemptId,
          details: {
            outcome: 'failed',
            sideEffect: 'audit-integrity-failure-recorded',
            businessWrites: 0,
            completedAt,
          },
        })
        const attempt = this.attempts.get(attemptId)!
        attempt.completed = true
        attempt.outcome = 'failed'
        attempt.sideEffect = 'audit-integrity-failure-recorded'
        attempt.businessWrites = 0
        attempt.completedAt = completedAt
      } catch (error) {
        this.failClosed = true
        this.report.integrityFailures.push(
          `Audit integrity open attempt completion could not be written: ${errorMessage(error)}`,
        )
      }
    }
  }

  private async classifyPendingAttempt(attempt: AttemptState): Promise<void> {
    const uncertaintyMarker = attempt.classifications.some(
      (entry) => entry.event === 'operation-unresolved' && entry.details.marker === true,
    )
    const planned = attempt.plannedWrites
    let matched = 0
    let integrityFailure: string | undefined
    let missing = 0
    for (const write of planned) {
      let record: OntologyRecord | undefined
      try {
        record = await this.repository.readForRecovery(this.scope, write.type as NewOntologyRecord['type'], write.id)
      } catch (error) {
        integrityFailure = `record ${write.type} ${write.id} could not be read or its token is malformed: ${errorMessage(error)}`
        break
      }
      if (record === undefined) {
        missing += 1
        continue
      }
      const token = record.appliedWrite
      if (token === undefined) {
        missing += 1
        continue
      }
      if (
        token.attemptId === attempt.attemptId &&
        token.index === write.index &&
        token.fieldsDigest === write.fieldsDigest
      ) {
        // A matching token points at this attempt. Verify the durable fields
        // still match the token; a mismatch means the recovered state is corrupt.
        if (fieldsDigestOf(record.fields) !== token.fieldsDigest) {
          integrityFailure = `record ${write.type} ${write.id} fields do not match its appliedWrite token`
          break
        }
        matched += 1
      }
    }

    if (integrityFailure !== undefined) {
      this.tryClassify(attempt.attemptId, 'storage-recovery-integrity-failure', { reason: integrityFailure })
      this.tryClassify(attempt.attemptId, 'operation-unresolved', {
        reason: 'recovered record or token integrity could not be established',
        integrityFailure,
      })
      return
    }

    if (uncertaintyMarker) {
      if (planned.length > 0 && matched === planned.length) {
        this.tryClassify(attempt.attemptId, 'operation-committed-recovered', {
          source: 'recovered-durable-tokens',
          durabilityUncertain: true,
        })
      } else {
        // After a recorded directory-fsync failure a missing token is always
        // operation-unresolved, never automatically abandoned or partial.
        this.tryClassify(attempt.attemptId, 'operation-unresolved', {
          reason: 'directory fsync failed and recovered tokens are missing or mismatched',
          matched,
          planned: planned.length,
          durabilityUncertain: true,
        })
      }
      return
    }

    if (planned.length === 0) {
      this.tryClassify(attempt.attemptId, 'operation-abandoned', {
        reason: attempt.auditOnly === true ? 'audit-only attempt has no completion event' : 'attempt has no planned writes',
      })
      return
    }
    if (matched === planned.length) {
      // All writes applied but no committed business event or commit marker.
      this.tryClassify(attempt.attemptId, 'operation-partial', {
        reason: 'all write tokens are present but no commit evidence exists',
        matched,
        planned: planned.length,
      })
      return
    }
    if (matched > 0) {
      this.tryClassify(attempt.attemptId, 'operation-partial', {
        reason: 'some write tokens are present but not all',
        matched,
        planned: planned.length,
        missing,
      })
      return
    }
    if (attempt.receipt !== undefined) {
      this.tryClassify(attempt.attemptId, 'operation-partial', {
        reason: 'a writes-applied receipt exists but no commit evidence or matching token remains',
      })
      return
    }
    this.tryClassify(attempt.attemptId, 'operation-abandoned', {
      reason: 'no write token remains and no receipt or commit evidence exists',
    })
  }
}

export async function openGovernorStorage(options: GovernorStorageOptions): Promise<GovernorStorage> {
  return GovernorStorage.open(options)
}

/** Build the narrow gated port lifecycle and charter code receive. */
export function createGovernorOperationPort(storage: GovernorStorage): GovernorOperationPort {
  if (!(storage instanceof GovernorStorage)) {
    refuse('invalid-input', 'A governor operation port requires a governor storage instance.')
  }
  return Object.freeze({
    withOperationScope: <T>(task: (scope: GovernorOperationScope) => Promise<T> | T): Promise<T> =>
      storage.withOperationScope(task),
  })
}

/** Map a refusal to a stable code for callers that only need the code. */
export function isGovernorStorageRefusal(error: unknown, code?: RefusalCode): error is QuicksilverRefusal {
  return error instanceof QuicksilverRefusal && (code === undefined || error.code === code)
}
