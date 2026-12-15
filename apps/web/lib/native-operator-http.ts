/**
 * The console's operator records, read from the native host API.
 *
 * The host owns the C1 operator collections (`/api/operator/*`) and the
 * decision records (`/api/decisions/*`); the console is a client of the host,
 * with no local data directory and no Sanity client. Mapping lives in
 * `native-operator-store.ts` so the host path and the in-process path produce
 * the same view shapes.
 *
 * A tenant with no records reads empty arrays and the reviews view shows its
 * local preview, exactly as a tenant with no C1 rows does in process. An
 * unreachable host raises; it never falls back to a different dataset.
 */
import type { ReviewData, ScheduledItem } from '@quicksilver/operator'

import type { DecisionInput } from './attention.ts'
import type { BusinessOverview, DecisionSnapshot, ExperimentSnapshot, OperatingMetric } from './business-dashboard.ts'
import { summarizeDecisions, summarizeEntities } from './business-dashboard.ts'
import { nativeGet, nativePost, type NativeHostSettings } from './native-host.ts'
import { loadNativeCompany, toDecisionRow } from './native-reads.ts'
import {
  toCommitment,
  toExperiment,
  toMetric,
  toReview,
  toScheduledItem,
  type NativeCommitment,
  type NativeQueueDecision,
} from './native-operator-store.ts'

type Fetcher = typeof fetch
type Json = Record<string, unknown>

const PENDING_STATUSES = ['awaiting-approval', 'proposed', 'rollback-proposed'] as const
const DECISION_SNAPSHOT_LIMIT = 50
const QUEUE_DECISION_LIMIT = 50

function asRecord(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
}

function array(body: unknown, key: string): Json[] {
  const value = asRecord(body)[key]
  return Array.isArray(value)
    ? value.filter((entry): entry is Json => typeof entry === 'object' && entry !== null && !Array.isArray(entry))
    : []
}

export interface HostOperatorRecords {
  commitments: NativeCommitment[]
  scheduledItems: ScheduledItem[]
  reviews: ReviewData[]
  metrics: OperatingMetric[]
  experiments: ExperimentSnapshot[]
}

/** The tenant's commitments, with the host's contact join already applied. */
export async function loadHostCommitments(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<NativeCommitment[]> {
  const body = await nativeGet<unknown>(host, '/api/operator/commitments', fetcher)
  return array(body, 'commitments').map((row) => toCommitment(row, new Map()))
}

/** The tenant's scheduled items. A row without a parseable start is skipped. */
export async function loadHostScheduledItems(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<ScheduledItem[]> {
  const body = await nativeGet<unknown>(host, '/api/operator/scheduled-items', fetcher)
  return array(body, 'items')
    .map((row) => toScheduledItem(row))
    .filter((item): item is ScheduledItem => item !== null)
}

/** The tenant's stored review snapshots, newest first. */
export async function loadHostReviews(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<ReviewData[]> {
  const body = await nativeGet<unknown>(host, '/api/operator/reviews', fetcher)
  return array(body, 'reviews')
    .map((row) => toReview(row))
    .sort((left, right) => right.generatedAt.localeCompare(left.generatedAt))
}

/** Every operator collection the host serves for this credential's tenant. */
export async function loadHostOperatorRecords(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<HostOperatorRecords> {
  const [commitments, scheduledItems, reviews, metrics, experiments] = await Promise.all([
    loadHostCommitments(host, fetcher),
    loadHostScheduledItems(host, fetcher),
    loadHostReviews(host, fetcher),
    loadHostMetrics(host, fetcher),
    loadHostExperiments(host, fetcher),
  ])
  return { commitments, scheduledItems, reviews, metrics, experiments }
}

export async function loadHostMetrics(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<OperatingMetric[]> {
  const body = await nativeGet<unknown>(host, '/api/operator/metrics', fetcher)
  return array(body, 'metrics')
    .map((row) => toMetric(row))
    .sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '') || left.id.localeCompare(right.id))
}

function experimentStartedAt(row: Json): string {
  for (const key of ['startedAt', 'started_at', 'createdAt', 'created_at']) {
    const value = row[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

export async function loadHostExperiments(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<ExperimentSnapshot[]> {
  const body = await nativeGet<unknown>(host, '/api/operator/experiments', fetcher)
  return array(body, 'experiments')
    .sort((left, right) => experimentStartedAt(right).localeCompare(experimentStartedAt(left)) || String(left.id ?? '').localeCompare(String(right.id ?? '')))
    .map((row) => toExperiment(row))
}

/** The pending decisions that put work on the operator's desk. */
export async function loadHostQueueDecisions(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<NativeQueueDecision[]> {
  const query = new URLSearchParams({ status: PENDING_STATUSES.join(','), limit: String(QUEUE_DECISION_LIMIT) })
  const body = await nativeGet<unknown>(host, `/api/decisions/recent?${query}`, fetcher)
  return array(body, 'decisions')
    .map((record) => toDecisionRow(record))
    .filter((decision) => PENDING_STATUSES.includes(decision.status as (typeof PENDING_STATUSES)[number]))
    .map((decision) => ({
      id: decision.id,
      title: decision.title,
      status: decision.status,
      riskLevel: decision.riskLevel,
      requiredApproval: decision.requiredApproval,
      requestedBy: decision.requestedBy,
      kind: decision.kind,
      createdAt: decision.createdAt,
    }))
    .slice(0, QUEUE_DECISION_LIMIT)
}

function decisionSnapshots(body: unknown): DecisionSnapshot[] {
  return array(body, 'decisions').map((record) => {
    const decision = toDecisionRow(record)
    return {
      id: decision.id,
      title: decision.title,
      status: decision.status,
      riskLevel: decision.riskLevel,
      requiredApproval: decision.requiredApproval,
      safetyDecision: decision.safetyDecision,
      createdAt: decision.createdAt,
    }
  })
}

function nonNegativeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * The dashboard's recent decisions and full decision counts. The host computes
 * the counts from every decision in the tenant, so a host with more decisions
 * than one page keeps the same totals as the in-process store.
 */
export async function loadHostDecisionOverview(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<{ decisions: DecisionSnapshot[]; decisionCounts: BusinessOverview['decisionCounts'] }> {
  const body = await nativeGet<unknown>(host, `/api/decisions/recent?limit=${DECISION_SNAPSHOT_LIMIT}`, fetcher)
  const decisions = decisionSnapshots(body)
  const raw = asRecord(asRecord(body).decisionCounts)
  const fields = ['total', 'awaitingApproval', 'approved', 'executed', 'blocked', 'failed'] as const
  const counts = Object.fromEntries(fields.map((field) => [field, nonNegativeCount(raw[field])])) as Record<(typeof fields)[number], number | null>
  if (fields.some((field) => counts[field] === null)) {
    return { decisions, decisionCounts: summarizeDecisions(decisions) }
  }
  return {
    decisions,
    decisionCounts: {
      total: counts.total ?? 0,
      awaitingApproval: counts.awaitingApproval ?? 0,
      approved: counts.approved ?? 0,
      executed: counts.executed ?? 0,
      blocked: counts.blocked ?? 0,
      failed: counts.failed ?? 0,
    },
  }
}

/** The decisions and the exact approval fingerprints the approve route accepts. */
export async function loadHostAttention(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<{ decisions: DecisionInput[]; fingerprints: Record<string, string> }> {
  const body = asRecord(await nativeGet<unknown>(host, '/api/decisions/attention', fetcher))
  const decisions = array(body, 'decisions').map((decision): DecisionInput => ({
    id: String(decision.id ?? ''),
    title: typeof decision.title === 'string' ? decision.title : 'Untitled decision',
    action: typeof decision.action === 'string' ? decision.action : null,
    status: typeof decision.status === 'string' ? decision.status : 'proposed',
    riskLevel: typeof decision.riskLevel === 'number' && Number.isFinite(decision.riskLevel) ? decision.riskLevel : null,
    requiredApproval: decision.requiredApproval === true,
    requestedBy: typeof decision.requestedBy === 'string' ? decision.requestedBy : null,
    proposedBy: typeof decision.proposedBy === 'string' ? decision.proposedBy : null,
    actorId: typeof decision.actorId === 'string' ? decision.actorId : null,
    createdAt: typeof decision.createdAt === 'string' ? decision.createdAt : null,
    policySnapshotVersion: typeof decision.policySnapshotVersion === 'string' ? decision.policySnapshotVersion : null,
    stale: decision.stale === true,
    why: typeof decision.why === 'object' && decision.why !== null ? (decision.why as DecisionInput['why']) : null,
  }))
  const rawFingerprints = asRecord(body.fingerprints)
  const fingerprints: Record<string, string> = {}
  for (const [id, value] of Object.entries(rawFingerprints)) {
    if (typeof value === 'string') fingerprints[id] = value
  }
  return { decisions, fingerprints }
}

/** Persist one scheduled item through the host's authorized POST route. */
export async function createHostScheduledItem(
  host: NativeHostSettings,
  item: ScheduledItem,
  fetcher: Fetcher = fetch,
): Promise<ScheduledItem> {
  const body = await nativePost<unknown>(host, '/api/operator/scheduled-items', {
    id: item.id,
    title: item.title,
    kind: item.kind,
    startsAt: item.startsAt,
    endsAt: item.endsAt ?? null,
    allDay: item.allDay === true,
    recurrence: item.recurrence ?? null,
    linkedCommitmentId: item.linkedCommitmentId ?? null,
    linkedDecisionId: item.linkedDecisionId ?? null,
    linkedContactId: item.linkedContactId ?? null,
    notes: item.notes ?? null,
    status: item.status,
    createdBy: item.createdBy ?? null,
    createdAt: item.createdAt ?? null,
    externalSync: item.externalSync ?? null,
  }, fetcher)
  const [row] = array(body, 'items')
  const created = row === undefined ? null : toScheduledItem(row)
  if (created === null) throw new Error(`The native host stored ${item.id} without a readable start.`)
  return created
}

/** Persist one review snapshot through the host's authorized POST route. */
export async function createHostReview(
  host: NativeHostSettings,
  review: ReviewData,
  fetcher: Fetcher = fetch,
): Promise<ReviewData> {
  const body = await nativePost<unknown>(host, '/api/operator/reviews', {
    id: review.id,
    title: review.title,
    cadence: review.cadence,
    periodStart: review.periodStart,
    periodEnd: review.periodEnd,
    summary: review.summary,
    highlights: review.highlights,
    metrics: review.metrics,
    decisions: review.decisions,
    commitments: review.commitments,
    generatedAt: review.generatedAt,
    generatedBy: review.generatedBy,
  }, fetcher)
  const [row] = array(body, 'reviews')
  if (row === undefined) throw new Error(`The native host stored ${review.id} without returning it.`)
  return toReview(row)
}

/** The dashboard body, built from the host's decisions and operator records. */
export async function loadHostOverview(
  host: NativeHostSettings,
  fetcher: Fetcher = fetch,
): Promise<BusinessOverview> {
  const [decisionOverview, metrics, experiments, company] = await Promise.all([
    loadHostDecisionOverview(host, fetcher),
    loadHostMetrics(host, fetcher),
    loadHostExperiments(host, fetcher),
    loadNativeCompany(host, fetcher),
  ])
  return {
    observedAt: new Date().toISOString(),
    decisionCounts: decisionOverview.decisionCounts,
    recentDecisions: decisionOverview.decisions.slice(0, 8),
    metrics: metrics.slice(0, 8),
    experiments: experiments.slice(0, 8),
    entities: summarizeEntities(company.entities, company.total, company.truncated),
  }
}
