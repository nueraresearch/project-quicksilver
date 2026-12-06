import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { buildTraceSpan, type TraceSpan, type TraceSpanDocument, type TraceSpanInput } from './telemetry.ts'

export interface TraceWriteResult { persisted: boolean; count: number }
type TraceWriter = (documents: TraceSpanDocument[]) => Promise<void>

export async function persistTraceSpanBatch(
  records: TraceSpanInput[],
  writer: TraceWriter,
  tenantId = process.env.QUICKSILVER_TENANT_ID?.trim() || 'default',
): Promise<TraceWriteResult> {
  if (records.length === 0) return { persisted: true, count: 0 }
  if (records.length > 500) return { persisted: false, count: 0 }
  let documents: TraceSpanDocument[]
  try { documents = records.map((record) => buildTraceSpan(record, tenantId)) }
  catch { return { persisted: false, count: 0 } }
  try {
    await writer(documents)
    return { persisted: true, count: documents.length }
  } catch {
    return { persisted: false, count: 0 }
  }
}

/**
 * Resolve the durable JSONL path for web telemetry trace spans.
 *
 * Mirrors the host's `resolveTraceSpanPath` so the web and host share one
 * configuration surface (`QUICKSILVER_TRACE_SPAN_PATH`, falling back to
 * `QUICKSILVER_DATA_DIR/trace-spans.jsonl`). When no path can be resolved
 * and we are not in a test runner, fail closed rather than silently dropping
 * spans.
 */
export function resolveTelemetryStorePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.QUICKSILVER_TRACE_SPAN_PATH?.trim()
  if (configured) return configured
  const dataDir = env.QUICKSILVER_DATA_DIR?.trim()
  if (dataDir) return join(dataDir, 'trace-spans.jsonl')
  if (process.env.NODE_TEST_CONTEXT) return join(tmpdir(), `quicksilver-web-telemetry-${process.pid}.jsonl`)
  throw new Error('Set QUICKSILVER_TRACE_SPAN_PATH or QUICKSILVER_DATA_DIR so telemetry trace spans have durable storage.')
}

async function nativeTelemetryWriter(docs: TraceSpanDocument[]): Promise<void> {
  const path = resolveTelemetryStorePath()
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'a')
  try {
    for (const doc of docs) writeSync(fd, `${JSON.stringify(doc)}\n`, undefined, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

export function persistTraceSpans(records: TraceSpanInput[]): Promise<TraceWriteResult> {
  return persistTraceSpanBatch(records, nativeTelemetryWriter)
}

/** Convert Sanity datetime strings to epoch milliseconds for alerting and UI consumers. */
export function normalizeTraceSpanDocuments(documents: TraceSpanDocument[]): TraceSpan[] {
  return documents.flatMap(({ _id: _ignored, _type: _alsoIgnored, tenantId: _tenant, completedAt: _completedAt, startedAt, ...span }) => {
    const timestamp = Date.parse(startedAt)
    return Number.isFinite(timestamp) ? [{ ...span, startedAt: timestamp }] : []
  })
}

/** Reads host-side persisted trace spans from a JSONL file, latest first. */
export function readHostLocalTraceSpans(filePath: string, tenantId: string, limit = 200): TraceSpanDocument[] {
  if (!existsSync(filePath)) return []
  try {
    const raw = readFileSync(filePath, 'utf8')
    if (!raw.trim()) return []
    const lines = raw.trim().split('\n')
    const documents: TraceSpanDocument[] = []
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]?.trim()
      if (!line) continue
      try {
        const doc = JSON.parse(line) as TraceSpanDocument
        if (doc && doc._type === 'telemetryTraceSpan' && doc.tenantId === tenantId) {
          documents.push(doc)
          if (documents.length >= limit) break
        }
      } catch {
        // Skip corrupted or incomplete lines
      }
    }
    return documents
  } catch {
    return []
  }
}

/** Tenant-scoped query returns bounded metadata only; payloads are never stored in spans. */
export async function listRecentTraceSpans(limit = 200): Promise<TraceSpan[]> {
  const tenantId = process.env.QUICKSILVER_TENANT_ID?.trim() || 'default'
  const boundedLimit = Math.max(1, Math.min(500, Math.floor(limit)))

  // Read native file store (migrated default). Sanity is no longer consulted.
  // Fail closed when no durable path is configured: a missing store is not an
  // empty one, so callers see "unavailable" rather than a silent zero.
  const configured = process.env.QUICKSILVER_TRACE_SPAN_PATH?.trim()
  const dataDir = process.env.QUICKSILVER_DATA_DIR?.trim()
  const configuredSpanPath = configured || (dataDir ? join(dataDir, 'trace-spans.jsonl') : undefined)
  if (!configuredSpanPath) throw new Error('Telemetry trace span storage is not configured.')
  const hostDocs = readHostLocalTraceSpans(configuredSpanPath, tenantId, boundedLimit)

  // Deduplicate by spanId / _id and sort descending by timestamp
  const seenIds = new Set<string>()
  const merged: TraceSpanDocument[] = []
  for (const doc of hostDocs) {
    const key = doc.spanId || doc._id
    if (key && !seenIds.has(key)) {
      seenIds.add(key)
      merged.push(doc)
    }
  }

  const normalized = normalizeTraceSpanDocuments(merged)
  normalized.sort((a, b) => b.startedAt - a.startedAt)
  return normalized.slice(0, boundedLimit)
}
