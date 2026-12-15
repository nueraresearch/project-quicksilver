import { randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { buildEvaluationRecord, type EvaluationRecord } from '@quicksilver/kernel'

import type { EvaluationEntry, EvaluationSink } from './handlers.ts'

export interface HostEvaluationWriteResult {
  persisted: boolean
  ids: string[]
  error?: string
}

type EvaluationWriter = (documents: EvaluationRecord[]) => Promise<void>

/**
 * Durable native evaluation records for host workflow steps.
 *
 * The host writes the same append-only JSONL `evaluationRecord` shape the web
 * evaluation store writes. No private chain-of-thought is stored: buildEvaluationRecord
 * keeps only the bounded subject, scores, issues, corrections and safety decision.
 */
export async function persistHostEvaluations(
  entries: EvaluationEntry[],
  writer: EvaluationWriter,
  warn: (message: string, error: unknown) => void = (message, error) => console.error(message, error),
): Promise<HostEvaluationWriteResult> {
  if (entries.length === 0) return { persisted: true, ids: [] }
  const now = new Date().toISOString()
  let docs: EvaluationRecord[]
  try {
    docs = entries.map((entry) => buildEvaluationRecord({
      id: `evaluation-host-run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
      now,
      source: 'workflow-run',
      agentId: entry.agentId,
      taskType: 'reasoning',
      modelId: entry.modelId,
      subject: entry.subject,
      requestedBy: entry.requestedBy,
      evaluation: entry.evaluation,
      runId: entry.runId,
      nodeId: entry.nodeId,
    }))
  } catch (error) {
    warn('[evaluation-store] evaluation record build failed', error)
    return { persisted: false, ids: [], error: 'The evaluation could not be saved to the audit store.' }
  }
  try {
    await writer(docs)
    return { persisted: true, ids: docs.map((doc) => doc._id) }
  } catch (error) {
    warn('[evaluation-store] audit write failed', error)
    return { persisted: false, ids: [], error: 'The evaluation could not be saved to the audit store.' }
  }
}

/**
 * Resolve the durable JSONL path for host evaluation records.
 * `QUICKSILVER_EVALUATION_STORE_PATH` wins; otherwise the host data directory
 * gets `<dataDir>/evaluations.jsonl`. Without either, evaluation persistence is
 * off and main.ts says so on startup.
 */
export function resolveEvaluationStorePath(
  dataDir: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const configured = env.QUICKSILVER_EVALUATION_STORE_PATH?.trim()
  if (configured) return configured
  return dataDir ? join(dataDir, 'evaluations.jsonl') : undefined
}

function appendEvaluationJournal(path: string) {
  return async (docs: EvaluationRecord[]): Promise<void> => {
    mkdirSync(dirname(path), { recursive: true })
    const fd = openSync(path, 'a')
    try {
      for (const doc of docs) writeSync(fd, `${JSON.stringify(doc)}\n`, undefined, 'utf8')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
}

export function createNativeEvaluationSink(path: string): EvaluationSink {
  const writer = appendEvaluationJournal(path)
  return (entries) => persistHostEvaluations(entries, writer)
}
