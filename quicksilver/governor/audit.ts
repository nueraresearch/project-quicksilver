/**
 * Governor audit log (spec Sections 4.4 and 13).
 *
 * Append-only, hash-chained JSONL with a separate `.head` checkpoint beside
 * the log, using the same pattern as the host authorization audit. Each entry
 * carries the previous entry hash, a sequence number, and a hash over its own
 * body. On load the chain is recomputed and compared to the checkpoint;
 * missing entries, a shortened chain, altered entries, a changed head hash, or
 * a corrupt checkpoint fail closed: operations refuse and the integrity
 * failure is recorded in a separate append-only failure file.
 *
 * Limit (spec Section 4.4): hashes and checkpoints give tamper evidence. They
 * do not prevent a privileged user with write access to both the log and its
 * checkpoint from rewriting both.
 */

import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs'
import { dirname } from 'node:path'

import { QuicksilverRefusal, errorMessage, isPlainObject } from '../utils/refusal.ts'
import { canonicalJson, sha256Hex } from './canonical.ts'

export const GOVERNOR_AUDIT_GENESIS = '0'.repeat(64)

export interface GovernorAuditEventInput {
  event: string
  actor: string
  details?: Record<string, unknown>
}

export interface GovernorAuditEntry extends GovernorAuditEventInput {
  seq: number
  at: string
  prevHash: string
  hash: string
}

interface StoredAuditEnvelope {
  seq: number
  at: string
  event: string
  actor: string
  details: Record<string, unknown>
  prevHash: string
  hash: string
}

export interface GovernorAuditVerification {
  valid: boolean
  entries: StoredAuditEnvelope[]
  errors: string[]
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

function entryHash(body: Omit<StoredAuditEnvelope, 'hash'>): string {
  return sha256Hex(
    canonicalJson({
      seq: body.seq,
      at: body.at,
      event: body.event,
      actor: body.actor,
      details: body.details,
      prevHash: body.prevHash,
    }),
  )
}

function parseEnvelope(line: string, lineNumber: number, errors: string[]): StoredAuditEnvelope | undefined {
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    errors.push(`Audit line ${lineNumber} is not valid JSON.`)
    return undefined
  }
  if (
    !isPlainObject(value) ||
    typeof value.seq !== 'number' ||
    !Number.isInteger(value.seq) ||
    typeof value.at !== 'string' ||
    typeof value.event !== 'string' ||
    typeof value.actor !== 'string' ||
    typeof value.prevHash !== 'string' ||
    typeof value.hash !== 'string' ||
    !isPlainObject(value.details)
  ) {
    errors.push(`Audit line ${lineNumber} is not a valid governor audit entry.`)
    return undefined
  }
  return {
    seq: value.seq,
    at: value.at,
    event: value.event,
    actor: value.actor,
    details: value.details,
    prevHash: value.prevHash,
    hash: value.hash,
  }
}

export class GovernorAuditLog {
  readonly path: string
  readonly headPath: string
  readonly failurePath: string
  private readonly clock: () => Date

  constructor(path: string, clock: () => Date = () => new Date()) {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new QuicksilverRefusal('invalid-input', 'A governor audit log path is required.')
    }
    this.path = path
    this.headPath = `${path}.head`
    this.failurePath = `${path}.integrity-failures`
    this.clock = clock
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  }

  /**
   * Verify the chain and its checkpoint from disk. A failure is recorded in
   * the append-only integrity-failure file before it is returned, so a
   * tampered log leaves evidence even when the operation refuses.
   */
  verify(): GovernorAuditVerification {
    const errors: string[] = []
    const entries: StoredAuditEnvelope[] = []

    if (existsSync(this.path)) {
      let raw: string
      try {
        raw = readFileSync(this.path, 'utf8')
      } catch (error) {
        errors.push(`The audit log could not be read: ${errorMessage(error)}`)
        raw = ''
      }
      const lines = raw.split('\n').filter((line) => line !== '')
      let previousHash = GOVERNOR_AUDIT_GENESIS
      let expectedSeq = 1
      for (const [index, line] of lines.entries()) {
        const entry = parseEnvelope(line, index + 1, errors)
        if (entry === undefined) continue
        if (entry.seq !== expectedSeq) {
          errors.push(`Audit entry ${index + 1} has sequence ${entry.seq}; expected ${expectedSeq}.`)
        }
        if (entry.prevHash !== previousHash) {
          errors.push(`Audit entry ${index + 1} does not chain to the previous entry.`)
        }
        if (
          entry.hash !==
          entryHash({
            seq: entry.seq,
            at: entry.at,
            event: entry.event,
            actor: entry.actor,
            details: entry.details,
            prevHash: entry.prevHash,
          })
        ) {
          errors.push(`Audit entry ${index + 1} does not match its hash; it was altered.`)
        }
        previousHash = entry.hash
        expectedSeq += 1
        entries.push(entry)
      }

      if (!existsSync(this.headPath)) {
        errors.push('The audit head checkpoint is missing.')
      } else {
        let head: unknown
        try {
          head = JSON.parse(readFileSync(this.headPath, 'utf8'))
        } catch {
          errors.push('The audit head checkpoint is corrupt.')
        }
        if (isPlainObject(head)) {
          const last = entries.at(-1)
          const expectedHeadSeq = last?.seq ?? 0
          const expectedHeadHash = last?.hash ?? GOVERNOR_AUDIT_GENESIS
          if (head.sequence !== expectedHeadSeq || head.hash !== expectedHeadHash) {
            errors.push('The audit log tail does not match its head checkpoint.')
          }
        } else if (head !== undefined) {
          errors.push('The audit head checkpoint is not an object.')
        }
      }
    } else if (existsSync(this.headPath)) {
      errors.push('The audit head checkpoint exists but the audit log is missing.')
    }

    const verification: GovernorAuditVerification = { valid: errors.length === 0, entries, errors }
    if (!verification.valid) this.recordIntegrityFailure(errors)
    return verification
  }

  /** Refuse when the log or checkpoint does not verify. */
  verifyOrThrow(): GovernorAuditVerification {
    const verification = this.verify()
    if (!verification.valid) {
      throw new QuicksilverRefusal('conflict', `Governor audit integrity check failed: ${verification.errors.join(' ')}`)
    }
    return verification
  }

  /** Verified entries in chain order. */
  entries(): StoredAuditEnvelope[] {
    return this.verifyOrThrow().entries
  }

  /**
   * Append one audit entry. The chain is verified first; a damaged log refuses
   * to grow, and the caller must block the operation.
   */
  append(input: GovernorAuditEventInput): GovernorAuditEntry {
    if (typeof input.event !== 'string' || input.event.trim() === '') {
      throw new QuicksilverRefusal('invalid-input', 'A governor audit event name is required.')
    }
    if (typeof input.actor !== 'string' || input.actor.trim() === '') {
      throw new QuicksilverRefusal('invalid-input', 'A governor audit actor is required.')
    }
    const verification = this.verifyOrThrow()
    const last = verification.entries.at(-1)
    const seq = (last?.seq ?? 0) + 1
    const prevHash = last?.hash ?? GOVERNOR_AUDIT_GENESIS
    const at = this.clock().toISOString()
    const details = input.details === undefined ? {} : { ...input.details }
    const body: Omit<StoredAuditEnvelope, 'hash'> = {
      seq,
      at,
      event: input.event,
      actor: input.actor,
      details,
      prevHash,
    }
    const entry: StoredAuditEnvelope = { ...body, hash: entryHash(body) }
    try {
      const fd = openSync(this.path, 'a', 0o600)
      try {
        writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      fsyncDirectorySync(dirname(this.path))
      const tempPath = `${this.headPath}.${randomUUID()}.tmp`
      const headFd = openSync(tempPath, 'wx', 0o600)
      try {
        writeSync(headFd, JSON.stringify({ sequence: seq, hash: entry.hash }), undefined, 'utf8')
        fsyncSync(headFd)
      } finally {
        closeSync(headFd)
      }
      renameSync(tempPath, this.headPath)
      fsyncDirectorySync(dirname(this.headPath))
    } catch (error) {
      throw new QuicksilverRefusal('store-failure', `The governor audit entry could not be written: ${errorMessage(error)}`)
    }
    return { ...entry, details: { ...entry.details } }
  }

  private recordIntegrityFailure(errors: readonly string[]): void {
    try {
      appendFileSync(
        this.failurePath,
        `${JSON.stringify({ at: this.clock().toISOString(), errors: [...errors] })}\n`,
        { encoding: 'utf8', mode: 0o600 },
      )
    } catch {
      // The refusal is thrown regardless; the failure file is best effort.
    }
  }
}
