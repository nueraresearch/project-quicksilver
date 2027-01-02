/**
 * Transitional in-process operation port for the existing host construction
 * path until Gate 1 step 5 (host storage wiring and shutdown) is authorized.
 *
 * It is not a substitute for GovernorStorage. It gives the lifecycle the same
 * narrow scope surface over an existing repository and audit path so step 4
 * can compile and existing host tests keep working. Step 5 replaces this with
 * createGovernorOperationPort(storage).
 */

import { randomUUID } from 'node:crypto'
import { refuse } from '../utils/refusal.ts'
import type { OntologyRepository } from '../repository/index.ts'
import type { OntologyRecord } from '../utils/types.ts'
import { GovernorAuditLog, type GovernorAuditEntry, type GovernorAuditVerification, type StoredAuditEnvelope } from './audit.ts'
import type {
  AuditOnlyAttemptInput,
  AuditOnlyCompletionInput,
  AttemptState,
  GovernorOperationPort,
  GovernorOperationScope,
  OperationResult,
  ReceiptWrite,
} from './storage.ts'
import { GOVERNOR_PRINCIPALS, GOVERNOR_TENANT_ID } from './types.ts'

const LEGACY_SCOPE = { tenantId: GOVERNOR_TENANT_ID, principalId: GOVERNOR_PRINCIPALS.lifecycle }

export interface TransitionalGovernorPortOptions {
  repository: OntologyRepository
  auditPath: string
}

export function createTransitionalGovernorOperationPort(options: TransitionalGovernorPortOptions): GovernorOperationPort {
  if (options === null || typeof options !== 'object' || options.repository === undefined || typeof options.auditPath !== 'string') {
    refuse('invalid-input', 'A transitional governor operation port needs a repository and an audit path.')
  }
  const repository = options.repository
  const auditPath = options.auditPath
  return Object.freeze({
    withOperationScope<T>(task: (scope: GovernorOperationScope) => Promise<T> | T): Promise<T> {
      const audit = new GovernorAuditLog(auditPath, () => repository.now())
      const attempts = new Map<string, AttemptState>()
      const writeReceipt = new Map<string, ReceiptWrite[]>()
      let active = true
      const requireActive = (): void => {
        if (!active) {
          refuse('conflict', 'The governor operation scope has ended; scope operations are refused after the enclosing task settles.')
        }
      }
      const now = (): Date => {
        requireActive()
        return repository.now()
      }
      const appendEvidence = (input: Parameters<GovernorOperationScope['appendAuditEvidence']>[0]): GovernorAuditEntry => {
        requireActive()
        if (input.details !== undefined && Object.prototype.hasOwnProperty.call(input.details, 'attemptId')) {
          refuse('invalid-input', 'Audit evidence details must not include attemptId; only a business commit audit entry may carry it.')
        }
        audit.verifyOrThrow()
        return audit.append(input)
      }
      const assertAttempt = (attemptId: string): AttemptState => {
        const attempt = attempts.get(attemptId)
        if (attempt === undefined) refuse('unknown-record', `Governor operation attempt ${attemptId} does not exist.`)
        return attempt
      }
      const scope: GovernorOperationScope = {
        now,
        appendAuditEvidence: appendEvidence,
        verifyAudit: (): GovernorAuditVerification => {
          requireActive()
          return audit.verify()
        },
        auditEntries: (): StoredAuditEnvelope[] => {
          requireActive()
          audit.verifyOrThrow()
          return audit.entries()
        },
        get: async (type, id) => {
          requireActive()
          return repository.get(LEGACY_SCOPE, type, id)
        },
        list: async (type) => {
          requireActive()
          return repository.list(LEGACY_SCOPE, type)
        },
        readRecordForRecovery: async (type, id) => {
          requireActive()
          return repository.get(LEGACY_SCOPE, type, id)
        },
        beginAttempt: async (input) => {
          requireActive()
          const attemptId = input.attemptId ?? `attempt-${randomUUID()}`
          if (attempts.has(attemptId)) refuse('conflict', `Governor operation attempt ${attemptId} already exists.`)
          const plannedWrites = input.plannedWrites.map((write, index) => ({
            type: write.type,
            id: write.id,
            index,
            fieldsDigest: `sha256:${'0'.repeat(64)}`,
            ...(write.expectedRev === undefined ? {} : { expectedRev: write.expectedRev }),
          }))
          const attempt: AttemptState = {
            attemptId,
            actor: input.actor,
            ...(input.action === undefined ? {} : { action: input.action }),
            plannedWrites,
            completed: false,
            classifications: [],
          }
          attempts.set(attemptId, attempt)
          return { ...attempt, plannedWrites: [...plannedWrites], classifications: [] }
        },
        writeRecord: async (attemptId, index, record) => {
          requireActive()
          const attempt = assertAttempt(attemptId)
          const planned = attempt.plannedWrites.find((entry) => entry.index === index)
          if (planned === undefined || planned.type !== record.type || planned.id !== record.id) {
            refuse('invalid-input', `Write index ${index} does not match the planned type and id for attempt ${attemptId}.`)
          }
          return repository.put(LEGACY_SCOPE, record)
        },
        recordWritesApplied: async (attemptId) => {
          requireActive()
          const attempt = assertAttempt(attemptId)
          if (writeReceipt.has(attemptId)) refuse('conflict', `Attempt ${attemptId} already has a writes-applied receipt.`)
          const receipt = attempt.plannedWrites.map((write) => ({
            type: write.type,
            id: write.id,
            index: write.index,
            fieldsDigest: write.fieldsDigest,
          }))
          writeReceipt.set(attemptId, receipt)
          return receipt.map((entry) => ({ ...entry }))
        },
        recordBusinessCommit: async (attemptId, businessEvent) => {
          requireActive()
          const attempt = assertAttempt(attemptId)
          if (!writeReceipt.has(attemptId)) {
            refuse('conflict', `Attempt ${attemptId} needs a writes-applied receipt before a business commit event.`)
          }
          const actor = businessEvent.actor ?? attempt.actor
          audit.verifyOrThrow()
          const entry = audit.append({
            event: businessEvent.event,
            actor,
            details: { ...(businessEvent.details ?? {}), attemptId },
          })
          return {
            attemptId,
            businessEvent: { event: businessEvent.event, actor, details: businessEvent.details ?? {} },
            auditSeq: entry.seq,
          }
        },
        completeAttempt: async (attemptId) => {
          requireActive()
          const attempt = assertAttempt(attemptId)
          if (!writeReceipt.has(attemptId)) refuse('conflict', `Attempt ${attemptId} cannot complete without a receipt.`)
          attempt.completed = true
        },
        performOperation: async (input): Promise<OperationResult> => {
          const writes = input.writes.map((write) => ({
            type: write.type,
            id: write.id,
            fields: write.fields,
          }))
          const attempt = await scope.beginAttempt({
            ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
            actor: input.actor,
            ...(input.action === undefined ? {} : { action: input.action }),
            plannedWrites: input.writes,
          })
          const records: OntologyRecord[] = []
          for (const [index, write] of writes.entries()) {
            records.push(await scope.writeRecord(attempt.attemptId, index, write))
          }
          const receipt = await scope.recordWritesApplied(attempt.attemptId)
          const commit = input.businessEvent === undefined
            ? undefined
            : await scope.recordBusinessCommit(attempt.attemptId, input.businessEvent)
          await scope.completeAttempt(attempt.attemptId)
          return {
            attemptId: attempt.attemptId,
            records,
            receipt,
            ...(commit === undefined
              ? {}
              : { businessEvent: { ...commit.businessEvent, auditSeq: commit.auditSeq } }),
          }
        },
        beginAuditOnlyAttempt: async (input: AuditOnlyAttemptInput) => {
          requireActive()
          const attemptId = input.attemptId ?? `attempt-${randomUUID()}`
          if (attempts.has(attemptId)) refuse('conflict', `Governor operation attempt ${attemptId} already exists.`)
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
          attempts.set(attemptId, attempt)
          return { ...attempt, plannedWrites: [], classifications: [] }
        },
        completeAuditOnlyAttempt: async (attemptId: string, input: AuditOnlyCompletionInput) => {
          requireActive()
          const attempt = assertAttempt(attemptId)
          if (attempt.auditOnly !== true) refuse('invalid-input', `Attempt ${attemptId} is not an audit-only attempt.`)
          if (attempt.completed) refuse('conflict', `Attempt ${attemptId} already has a completion event.`)
          attempt.completed = true
          attempt.outcome = input.outcome
          attempt.sideEffect = input.sideEffect
          attempt.businessWrites = 0
          attempt.completedAt = now().toISOString()
        },
      }
      const frozen = Object.freeze(scope)
      return Promise.resolve()
        .then(() => task(frozen))
        .finally(() => {
          active = false
        })
    },
  })
}

