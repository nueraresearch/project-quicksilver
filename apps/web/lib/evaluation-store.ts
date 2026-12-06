import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildEvaluationRecord, type EvaluationRecordInput } from '@quicksilver/kernel'
import { safeErrorName } from './safe-log.ts'

export interface PersistResult {
  persisted: boolean
  ids: string[]
  error?: string
}

export type PendingEvaluation = Omit<EvaluationRecordInput, 'id' | 'now'>
type EvaluationWriter = (documents: ReturnType<typeof buildEvaluationRecord>[]) => Promise<void>

/**
 * Persist Quicksilver Engine evaluations as `evaluationRecord` documents.
 *
 * Read-only query answers are still returned if the audit write fails, but
 * the response says so (`audit.persisted: false`) and the failure is logged,
 * so a gap in the audit trail is never silent.
 */
export async function persistEvaluationRecords(
  records: PendingEvaluation[],
  writer: EvaluationWriter,
  warn: (message: string, error: unknown) => void = (message, error) => console.error(message, safeErrorName(error)),
): Promise<PersistResult> {
  if (records.length === 0) return { persisted: true, ids: [] }
  const now = new Date().toISOString()
  const docs = records.map((r) =>
    buildEvaluationRecord({ ...r, id: `evaluation-${r.source}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`, now }),
  )
  try {
    await writer(docs)
    return { persisted: true, ids: docs.map((d) => d._id) }
  } catch (err) {
    warn('[evaluation-store] audit write failed', err)
    return { persisted: false, ids: [], error: 'The evaluation could not be saved to the audit store.' }
  }
}

export function resolveEvaluationStorePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.QUICKSILVER_EVALUATION_STORE_PATH?.trim()
  if (configured) return configured
  if (process.env.NODE_TEST_CONTEXT) return join(tmpdir(), `quicksilver-web-evaluation-${process.pid}.jsonl`)
  throw new Error('Set QUICKSILVER_EVALUATION_STORE_PATH or configure file-backed storage so evaluation records have durable storage.')
}

async function nativeEvaluationWriter(docs: ReturnType<typeof buildEvaluationRecord>[]): Promise<void> {
  const path = resolveEvaluationStorePath()
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'a')
  try {
    for (const doc of docs) writeSync(fd, `${JSON.stringify(doc)}\n`, undefined, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function persistEvaluations(records: PendingEvaluation[]): Promise<PersistResult> {
  return persistEvaluationRecords(records, nativeEvaluationWriter)
}
