/**
 * The operator read seam.
 *
 * One source per request, chosen from the environment exactly like
 * `company-reads.ts`. Native is the default; Sanity is reachable only when it
 * is named (`QUICKSILVER_READ_SOURCE=sanity`) or by the credential-free
 * Sanity-mock harness. A half-configured native host is a refusal, never a
 * reason to quietly read Sanity.
 *
 * The operator records themselves (commitments, scheduled items, reviews,
 * metrics, experiments) are served from the console's native store. The host
 * API does not serve those collections yet; that is the host-shadow block, not
 * a silent fallback. Decisions and entities inside these views come from the
 * same native store, so a view cannot mix a native decision with a Sanity one.
 */
import { assembleReview, filterCalendarItems, type CalendarRangeOptions, type ReviewCadence, type ReviewData, type ScheduledItem } from '@quicksilver/operator'

import type { DecisionInput } from './attention.ts'
import { summarizeDecisions, type BusinessOverview } from './business-dashboard.ts'
import { type ReadsRefusal } from './company-reads.ts'
import type { NativeCaller } from './native-host.ts'
import { readSource } from './native-host.ts'
import {
  createNativeReview,
  createNativeScheduledItem,
  listNativeAttentionDecisions,
  listNativeCommitments,
  listNativeDecisionSnapshots,
  listNativeExperiments,
  listNativeMetrics,
  listNativeQueueDecisions,
  listNativeReviews,
  listNativeScheduledItems,
} from './native-operator-store.ts'
import { buildQueue, type OperatorQueue } from './operator-queue.ts'
import { sanityOperatorReads } from './sanity-operator-reads.ts'

/** The decision states a review counts as pending, matching the review query. */
const REVIEW_DECISION_STATUSES = ['awaiting-approval', 'proposed', 'rollback-proposed']

export interface OperatorReads {
  readonly source: 'native' | 'sanity'
  /** The operator's four attention buckets. */
  queue(now?: number): Promise<OperatorQueue>
  calendar(filter: CalendarRangeOptions): Promise<{ items: ScheduledItem[]; count: number }>
  schedule(item: ScheduledItem): Promise<ScheduledItem>
  /** Persisted reviews; a live preview when none has been generated yet. */
  reviews(): Promise<ReviewData[]>
  createReview(cadence: ReviewCadence): Promise<ReviewData>
  overview(): Promise<BusinessOverview>
  /** Decisions and the exact approval fingerprints the approve route accepts. */
  attention(): Promise<{ decisions: DecisionInput[]; fingerprints: Record<string, string> }>
}

export type OperatorReadsResult = { ok: true; reads: OperatorReads } | ReadsRefusal

async function nativeReviewInputs(caller: NativeCaller, env: Readonly<Record<string, string | undefined>>) {
  const [decisions, commitments] = await Promise.all([
    listNativeDecisionSnapshots(caller, env),
    listNativeCommitments(caller, env),
  ])
  return {
    decisions: decisions
      .filter((decision) => REVIEW_DECISION_STATUSES.includes(decision.status))
      .map((decision) => ({
        _id: decision.id,
        question: decision.title,
        selectedAction: null,
        status: decision.status,
        riskLevel: decision.riskLevel,
        createdAt: decision.createdAt,
      })),
    commitments: commitments
      .filter((commitment) => commitment.status === 'open')
      .map((commitment) => ({
        _id: commitment.id,
        title: commitment.title,
        direction: commitment.direction,
        dueAt: commitment.dueAt,
        checkBackAt: commitment.checkBackAt,
        context: commitment.context,
        counterpartyName: commitment.counterpartyName,
        createdAt: commitment.createdAt,
      })),
  }
}

export function nativeOperatorReads(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OperatorReads {
  return {
    source: 'native',

    async queue(now = Date.now()) {
      const [decisions, commitments, scheduled] = await Promise.all([
        listNativeQueueDecisions(caller, env),
        listNativeCommitments(caller, env),
        listNativeScheduledItems(caller, env),
      ])
      return buildQueue(
        {
          decisions,
          commitments,
          scheduled: scheduled.map((item) => ({
            id: item.id,
            title: item.title,
            kind: item.kind,
            startsAt: item.startsAt,
            counterpartyName: null,
          })),
        },
        now,
      )
    },

    async calendar(filter: CalendarRangeOptions) {
      const items = filterCalendarItems(await listNativeScheduledItems(caller, env), filter)
      return { items, count: items.length }
    },

    schedule(item: ScheduledItem) {
      return createNativeScheduledItem(caller, item, env)
    },

    async reviews() {
      const stored = await listNativeReviews(caller, env)
      if (stored.length > 0) return stored.slice(0, 20)
      const live = assembleReview({ cadence: 'daily', ...(await nativeReviewInputs(caller, env)) })
      return [{ ...live, id: 'preview-daily' }]
    },

    async createReview(cadence: ReviewCadence) {
      const review = assembleReview({ cadence, ...(await nativeReviewInputs(caller, env)) })
      return createNativeReview(caller, { ...review, id: `review-${Date.now()}` }, env)
    },

    async overview(): Promise<BusinessOverview> {
      const [decisions, metrics, experiments] = await Promise.all([
        listNativeDecisionSnapshots(caller, env),
        listNativeMetrics(caller, env),
        listNativeExperiments(caller, env),
      ])
      return {
        observedAt: new Date().toISOString(),
        decisionCounts: summarizeDecisions(decisions),
        recentDecisions: decisions.slice(0, 8),
        metrics: metrics.slice(0, 8),
        experiments: experiments.slice(0, 8),
      }
    },

    attention() {
      return listNativeAttentionDecisions(caller, env)
    },
  }
}

/** The console's operator records source for this request, or a refusal. */
export function operatorReads(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OperatorReadsResult {
  const source = readSource(env)
  if (source.kind === 'invalid') {
    return { ok: false, status: 503, body: { error: source.error, code: 'misconfigured' } }
  }
  if (source.kind === 'sanity') {
    try {
      return { ok: true, reads: sanityOperatorReads() }
    } catch (error) {
      console.error('[operator-reads] Sanity client is not configured', error instanceof Error ? error.name : 'UnknownError')
      return {
        ok: false,
        status: 503,
        body: { error: 'The Quicksilver operator data source is not configured.', code: 'unavailable' },
      }
    }
  }
  return { ok: true, reads: nativeOperatorReads(caller, env) }
}

/** A read failure as the console's refusal shape, without naming a credential. */
export function operatorRefusal(source: OperatorReads['source'], error: unknown): ReadsRefusal {
  return {
    ok: false,
    status: 503,
    body: {
      error: source === 'native'
        ? 'Could not load the operator records from the native store.'
        : 'Could not load the operator records. Check the configured Quicksilver read data source.',
      code: source === 'native' ? 'native-unavailable' : 'unavailable',
    },
  }
}
