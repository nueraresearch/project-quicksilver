/**
 * The operator read seam.
 *
 * One source per request, chosen from the environment exactly like
 * `company-reads.ts`. Native is the only source: the Sanity operator adapter
 * is retired, and naming it is a refusal. A half-configured native host is a
 * refusal, never a reason to quietly read Sanity.
 *
 * With a native host configured, every operator read goes through its
 * authorized HTTP API: commitments, scheduled items, reviews, metrics and
 * experiments from `/api/operator/*`, decisions from `/api/decisions/*`, and
 * the attention fingerprints from the host rather than recomputed in the
 * console. With no host configured the console opens the same tenant
 * repository in process. The local store is that explicit no-host mode, not a
 * fallback when the host is unreachable.
 */
import {
  assembleReview,
  filterCalendarItems,
  type CalendarRangeOptions,
  type ReviewCadence,
  type ReviewData,
  type ScheduledItem,
} from '@quicksilver/operator'

import { legacySanitySelection } from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'

import type { DecisionInput } from './attention.ts'
import { summarizeDecisions, summarizeEntities, type BusinessOverview, type DecisionSnapshot } from './business-dashboard.ts'
import { type ReadsRefusal } from './company-reads.ts'
import { nativeHostFor, readSource, type NativeCaller, type ReadSource } from './native-host.ts'
import {
  createHostReview,
  createHostScheduledItem,
  loadHostAttention,
  loadHostCommitments,
  loadHostExperiments,
  loadHostMetrics,
  loadHostOverview,
  loadHostQueueDecisions,
  loadHostReviews,
  loadHostScheduledItems,
} from './native-operator-http.ts'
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
  type NativeCommitment,
} from './native-operator-store.ts'
import { nativeEntityDirectory, openNativeEntityDomain } from './native-entity-store.ts'
import { buildQueue, type OperatorQueue } from './operator-queue.ts'

/** The decision states a review counts as pending, matching the review query. */
const REVIEW_DECISION_STATUSES = ['awaiting-approval', 'proposed', 'rollback-proposed']

export interface OperatorReads {
  readonly source: 'native'
  /** Where native records came from: the host API or the in-process store. */
  readonly transport: 'host' | 'local'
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

type ReviewDecision = Pick<DecisionSnapshot, 'id' | 'title' | 'status' | 'riskLevel' | 'createdAt'>

function reviewInputs(decisions: ReviewDecision[], commitments: NativeCommitment[]) {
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

/** The in-process store: the explicit no-host mode. */
export function nativeOperatorReads(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): OperatorReads {
  return {
    source: 'native',
    transport: 'local',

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
      const [decisions, commitments] = await Promise.all([
        listNativeQueueDecisions(caller, env),
        listNativeCommitments(caller, env),
      ])
      const live = assembleReview({ cadence: 'daily', ...reviewInputs(decisions, commitments) })
      return [{ ...live, id: 'preview-daily' }]
    },

    async createReview(cadence: ReviewCadence) {
      const [decisions, commitments] = await Promise.all([
        listNativeQueueDecisions(caller, env),
        listNativeCommitments(caller, env),
      ])
      const review = assembleReview({ cadence, ...reviewInputs(decisions, commitments) })
      return createNativeReview(caller, { ...review, id: `review-${Date.now()}` }, env)
    },

    async overview(): Promise<BusinessOverview> {
      const [decisions, metrics, experiments, company] = await Promise.all([
        listNativeDecisionSnapshots(caller, env),
        listNativeMetrics(caller, env),
        listNativeExperiments(caller, env),
        nativeEntityDirectory(openNativeEntityDomain(caller, env)),
      ])
      return {
        observedAt: new Date().toISOString(),
        decisionCounts: summarizeDecisions(decisions),
        recentDecisions: decisions.slice(0, 8),
        metrics: metrics.slice(0, 8),
        experiments: experiments.slice(0, 8),
        entities: summarizeEntities(company.entities, company.total, company.truncated),
      }
    },

    attention() {
      return listNativeAttentionDecisions(caller, env)
    },
  }
}

/**
 * The configured native host: every record comes over the authorized API, so
 * the console needs no data directory and no shared credential.
 */
export function nativeHostOperatorReads(
  source: Extract<ReadSource, { kind: 'native' }>,
  caller: NativeCaller,
  fetcher: typeof fetch = fetch,
): OperatorReads {
  const host = nativeHostFor(source, caller)

  return {
    source: 'native',
    transport: 'host',

    async queue(now = Date.now()) {
      const [decisions, commitments, scheduled] = await Promise.all([
        loadHostQueueDecisions(host, fetcher),
        loadHostCommitments(host, fetcher),
        loadHostScheduledItems(host, fetcher),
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
      const items = filterCalendarItems(await loadHostScheduledItems(host, fetcher), filter)
      return { items, count: items.length }
    },

    schedule(item: ScheduledItem) {
      return createHostScheduledItem(host, item, fetcher)
    },

    async reviews() {
      const stored = await loadHostReviews(host, fetcher)
      if (stored.length > 0) return stored.slice(0, 20)
      const [decisions, commitments] = await Promise.all([
        loadHostQueueDecisions(host, fetcher),
        loadHostCommitments(host, fetcher),
      ])
      const live = assembleReview({ cadence: 'daily', ...reviewInputs(decisions, commitments) })
      return [{ ...live, id: 'preview-daily' }]
    },

    async createReview(cadence: ReviewCadence) {
      const [decisions, commitments] = await Promise.all([
        loadHostQueueDecisions(host, fetcher),
        loadHostCommitments(host, fetcher),
      ])
      const review = assembleReview({ cadence, ...reviewInputs(decisions, commitments) })
      return createHostReview(host, { ...review, id: `review-${Date.now()}` }, fetcher)
    },

    overview() {
      return loadHostOverview(host, fetcher)
    },

    attention() {
      return loadHostAttention(host, fetcher)
    },
  }
}

/** The console's operator records source for this request, or a refusal. */
export function operatorReads(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
  fetcher: typeof fetch = fetch,
): OperatorReadsResult {
  // The Sanity operator adapter is retired. Naming Sanity in any legacy source
  // selector refuses rather than reading a second store the native decision
  // and entity stores cannot see.
  const retired = legacySanitySelection(env)
  if (retired !== null) {
    return {
      ok: false,
      status: 503,
      body: {
        error: retired === 'QUICKSILVER_READ_SOURCE'
          ? 'The Sanity operator read adapter has been retired; the queue, calendar, reviews, dashboard and inbox are served by the native store.'
          : `${retired}=sanity is retired; the queue, calendar, reviews, dashboard and inbox are served by the native store.`,
        code: 'sanity-read-retired',
      },
    }
  }
  const source = readSource(env)
  if (source.kind === 'invalid') {
    return { ok: false, status: 503, body: { error: source.error, code: 'misconfigured' } }
  }
  if (source.kind === 'sanity') {
    return {
      ok: false,
      status: 503,
      body: {
        error: 'The Sanity operator read adapter has been retired; the queue, calendar, reviews, dashboard and inbox are served by the native store.',
        code: 'sanity-read-retired',
      },
    }
  }
  if (source.kind === 'native') return { ok: true, reads: nativeHostOperatorReads(source, caller, fetcher) }
  return { ok: true, reads: nativeOperatorReads(caller, env) }
}

/** A read failure as the console's refusal shape, without naming a credential. */
export function operatorRefusal(_source: OperatorReads['source'], _error: unknown): ReadsRefusal {
  return {
    ok: false,
    status: 503,
    body: { error: 'Could not load the operator records from the native store.', code: 'native-unavailable' },
  }
}
