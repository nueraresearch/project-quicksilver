/**
 * Sanity as an operator-read source.
 *
 * This is the explicit, non-default adapter. It exists so a deployment that
 * still names `QUICKSILVER_READ_SOURCE=sanity` keeps its calendar, queue,
 * reviews and dashboard, and so the two sources can be compared while the
 * migration finishes. Importing the Sanity client here is what keeps the route
 * files off it.
 */
import type { ReviewCadence, ReviewData, ScheduledItem } from '@quicksilver/operator'
import { assembleReview } from '@quicksilver/operator'
import type { SanityClient } from '@sanity/client'

import type { DecisionInput } from './attention.ts'
import { summarizeDecisions, type BusinessOverview } from './business-dashboard.ts'
import { buildQueue, type QueueCommitment, type QueueDecision, type QueueScheduled } from './operator-queue.ts'
import { currentPolicySnapshotVersion, decisionActionFingerprint } from './nqc-approval.ts'
import { getSanityClient } from './sanity-client.ts'
import type { OperatorReads } from './operator-reads.ts'

type FetchClient = Pick<SanityClient, 'fetch'>

const QUEUE_DECISIONS_QUERY = `*[_type == "decision" && status in ["awaiting-approval", "proposed", "rollback-proposed"]]
  | order(coalesce(createdAt, _createdAt) desc)[0...50]{
  _id, question, selectedAction, status, riskLevel, requiredApproval, requestedBy, createdAt, kind
}`

const COMMITMENTS_QUERY = `*[_type == "commitment" && status == "open"]
  | order(coalesce(dueAt, createdAt, _createdAt) asc)[0...100]{
  _id, title, direction, dueAt, checkBackAt, context, createdAt,
  "counterpartyName": counterparty->name
}`

const SCHEDULED_ITEMS_QUERY = `*[_type == "scheduledItem"] | order(startsAt asc)[0...200]{
  _id, title, kind, startsAt, endsAt, allDay, recurrence,
  linkedCommitment, linkedDecision, linkedContact, notes, status, createdBy, createdAt
}`

const REVIEWS_QUERY = `*[_type == "review"] | order(coalesce(generatedAt, _createdAt) desc)[0...20]{
  _id, title, cadence, periodStart, periodEnd, summary, highlights, metrics, generatedAt, generatedBy
}`

const ATTENTION_DECISIONS_QUERY = `*[_type == "decision" && status in ["awaiting-approval", "proposed", "rollback-proposed", "approved", "rejected", "failed"]]
  | order(coalesce(createdAt, _createdAt) desc)[0...60]{
  _id, question, selectedAction, status, riskLevel, requiredApproval, requestedBy, proposedBy, createdAt, policySnapshotVersion,
  "actorId": candidateActions[0].actor._ref,
  "policyIds": policyChecks[].policy._ref,
  "why": why{ headline, risk{ band, finalRisk }, whatWouldChangeIt[]{ change, improves, simulated, outcome{ recommendation, riskLevel } } }
}`

const SUMMARY_QUERY = `{
  "decisionCounts": {
    "total": count(*[_type == "decision"]),
    "awaitingApproval": count(*[_type == "decision" && status in ["awaiting-approval", "proposed", "rollback-proposed"]]),
    "approved": count(*[_type == "decision" && status == "approved"]),
    "executed": count(*[_type == "decision" && status in ["executed", "rolled-back"]]),
    "blocked": count(*[_type == "decision" && (status == "rejected" || safetyDecision == "BLOCK")]),
    "failed": count(*[_type == "decision" && status == "failed"])
  },
  "decisions": *[_type == "decision"] | order(coalesce(createdAt, _createdAt) desc)[0...8]{_id, question, selectedAction, status, riskLevel, requiredApproval, safetyDecision, createdAt},
  "metrics": *[_type == "metric" && !defined(faultInjection)] | order(coalesce(updatedAt, _updatedAt) desc)[0...8]{_id, name, value, unit, baseline, direction, updatedAt},
  "experiments": *[_type == "experimentRecord"] | order(coalesce(startedAt, _createdAt) desc)[0...8]{_id, experimentId, hypothesis, status, budgetUsd, endsAt}
}`

interface RawDecision {
  _id: string
  question?: string | null
  selectedAction?: string | null
  status?: string | null
  riskLevel?: number | null
  requiredApproval?: boolean | null
  requestedBy?: string | null
  proposedBy?: string | null
  actorId?: string | null
  createdAt?: string | null
  kind?: string | null
  policySnapshotVersion?: string | null
  policyIds?: string[] | null
  why?: DecisionInput['why']
}

interface RawCommitment {
  _id: string
  title?: string | null
  direction?: string | null
  dueAt?: string | null
  checkBackAt?: string | null
  context?: string | null
  createdAt?: string | null
  counterpartyName?: string | null
}

interface RawScheduledItem {
  _id: string
  title?: string | null
  kind?: string | null
  startsAt?: string | null
  endsAt?: string | null
  allDay?: boolean | null
  recurrence?: string | null
  linkedCommitment?: { _ref?: string } | null
  linkedDecision?: { _ref?: string } | null
  linkedContact?: { _ref?: string } | null
  notes?: string | null
  status?: string | null
  createdBy?: string | null
  createdAt?: string | null
}

function decisionTitle(row: RawDecision): string {
  return row.question?.trim() || row.selectedAction?.trim() || 'Untitled decision'
}

function toQueueDecision(row: RawDecision): QueueDecision {
  return {
    id: row._id,
    title: decisionTitle(row),
    status: row.status ?? 'proposed',
    riskLevel: row.riskLevel ?? null,
    requiredApproval: row.requiredApproval === true,
    requestedBy: row.requestedBy ?? null,
    kind: row.kind ?? null,
    createdAt: row.createdAt ?? null,
  }
}

function toCommitment(row: RawCommitment): QueueCommitment {
  return {
    id: row._id,
    title: row.title ?? 'Untitled commitment',
    direction: row.direction ?? 'i-owe',
    status: 'open',
    dueAt: row.dueAt ?? null,
    checkBackAt: row.checkBackAt ?? null,
    context: row.context ?? null,
    counterpartyName: row.counterpartyName ?? null,
    createdAt: row.createdAt ?? null,
  }
}

function toScheduled(row: RawScheduledItem): ScheduledItem {
  const kind = row.kind
  return {
    id: row._id,
    title: row.title?.trim() || 'Untitled event',
    kind: (['reminder', 'review-block', 'meeting', 'deadline', 'check-back'].includes(kind ?? '') ? kind : 'reminder') as ScheduledItem['kind'],
    startsAt: row.startsAt || new Date().toISOString(),
    endsAt: row.endsAt ?? null,
    allDay: row.allDay === true,
    recurrence: row.recurrence ?? null,
    linkedCommitmentId: row.linkedCommitment?._ref ?? null,
    linkedDecisionId: row.linkedDecision?._ref ?? null,
    linkedContactId: row.linkedContact?._ref ?? null,
    notes: row.notes ?? null,
    status: (['upcoming', 'done', 'cancelled'].includes(row.status ?? '') ? row.status : 'upcoming') as ScheduledItem['status'],
    createdBy: row.createdBy ?? null,
    createdAt: row.createdAt ?? null,
  }
}

function toReview(row: Record<string, unknown>): ReviewData {
  return {
    id: String(row._id),
    title: String(row.title ?? 'Untitled review'),
    cadence: (row.cadence ?? 'daily') as ReviewCadence,
    periodStart: String(row.periodStart ?? ''),
    periodEnd: String(row.periodEnd ?? ''),
    summary: String(row.summary ?? ''),
    highlights: Array.isArray(row.highlights) ? (row.highlights as string[]) : [],
    metrics: (row.metrics ?? {
      pendingDecisionsCount: 0,
      dueCommitmentsCount: 0,
      waitingOnOthersCount: 0,
      upcomingCount: 0,
      staleItemsCount: 0,
    }) as ReviewData['metrics'],
    decisions: [],
    commitments: [],
    generatedAt: String(row.generatedAt ?? ''),
    generatedBy: String(row.generatedBy ?? ''),
  }
}

export function sanityOperatorReads(client: FetchClient = getSanityClient('read')): OperatorReads {
  /** The records a review is assembled from: the same set the review query used. */
  async function reviewInputs() {
    const [decisions, commitments] = await Promise.all([
      client.fetch<RawDecision[]>(QUEUE_DECISIONS_QUERY).then((rows) => rows ?? []),
      client.fetch<RawCommitment[]>(COMMITMENTS_QUERY).then((rows) => rows ?? []),
    ])
    return {
      decisions: decisions.map((row) => ({
        _id: row._id,
        question: row.question,
        selectedAction: row.selectedAction,
        status: row.status,
        riskLevel: row.riskLevel,
        createdAt: row.createdAt,
      })),
      commitments: commitments.map((row) => ({
        _id: row._id,
        title: row.title,
        direction: row.direction,
        dueAt: row.dueAt,
        checkBackAt: row.checkBackAt,
        context: row.context,
        counterpartyName: row.counterpartyName,
        createdAt: row.createdAt,
      })),
    }
  }

  async function queue(now: number = Date.now()) {
    const [decisions, commitments, scheduled] = await Promise.all([
      client.fetch<RawDecision[]>(QUEUE_DECISIONS_QUERY).then((rows) => rows ?? []),
      client.fetch<RawCommitment[]>(COMMITMENTS_QUERY).then((rows) => rows ?? []),
      client.fetch<RawScheduledItem[]>(SCHEDULED_ITEMS_QUERY).then((rows) => rows ?? []),
    ])
    return buildQueue(
      {
        decisions: decisions.map(toQueueDecision),
        commitments: commitments.map(toCommitment),
        scheduled: scheduled.map((row): QueueScheduled => ({ id: row._id, title: row.title ?? 'Untitled item', kind: row.kind ?? 'reminder', startsAt: row.startsAt ?? '', counterpartyName: null })),
      },
      now,
    )
  }

  return {
    source: 'sanity',
    transport: 'sanity',

    queue,

    async calendar() {
      const rows = await client.fetch<RawScheduledItem[]>(SCHEDULED_ITEMS_QUERY)
      const items = (rows ?? []).map(toScheduled)
      return { items, count: items.length }
    },

    async schedule(item: ScheduledItem) {
      await getSanityClient('write').createIfNotExists({
        _id: item.id,
        _type: 'scheduledItem',
        title: item.title,
        kind: item.kind,
        startsAt: item.startsAt,
        endsAt: item.endsAt,
        allDay: item.allDay === true,
        recurrence: item.recurrence,
        linkedCommitment: item.linkedCommitmentId ? { _type: 'reference', _ref: item.linkedCommitmentId } : undefined,
        linkedDecision: item.linkedDecisionId ? { _type: 'reference', _ref: item.linkedDecisionId } : undefined,
        linkedContact: item.linkedContactId ? { _type: 'reference', _ref: item.linkedContactId } : undefined,
        notes: item.notes,
        status: item.status,
        createdBy: item.createdBy,
        createdAt: item.createdAt,
      })
      return item
    },

    async reviews() {
      const found = await client.fetch<Array<Record<string, unknown>>>(REVIEWS_QUERY)
      const reviews = (found ?? []).map(toReview)
      if (reviews.length > 0) return reviews
      const live = assembleReview({ cadence: 'daily', ...(await reviewInputs()) })
      return [{ ...live, id: 'preview-daily' }]
    },

    async createReview(cadence: ReviewCadence) {
      const review = assembleReview({ cadence, ...(await reviewInputs()) })
      const write = getSanityClient('write')
      const doc = await write.create({
        _type: 'review',
        title: review.title,
        cadence: review.cadence,
        periodStart: review.periodStart,
        periodEnd: review.periodEnd,
        summary: review.summary,
        highlights: review.highlights,
        metrics: review.metrics,
        generatedAt: review.generatedAt,
        generatedBy: review.generatedBy,
      })
      return { ...review, id: doc._id }
    },

    async overview(): Promise<BusinessOverview> {
      const raw = await client.fetch<{
        decisionCounts: BusinessOverview['decisionCounts']
        decisions: Array<RawDecision & { safetyDecision?: string | null }>
        metrics: Array<{ _id: string; name: string; value: number; unit?: string | null; baseline?: number | null; direction?: 'higher-better' | 'lower-better' | null; updatedAt?: string | null }>
        experiments: Array<{ _id: string; experimentId?: string; hypothesis?: string; status?: string; budgetUsd?: number | null; endsAt?: string | null }>
      }>(SUMMARY_QUERY)
      const decisions = (raw.decisions ?? []).map((decision) => ({
        id: decision._id,
        title: decisionTitle(decision),
        status: decision.status ?? 'proposed',
        riskLevel: decision.riskLevel ?? null,
        requiredApproval: decision.requiredApproval === true,
        safetyDecision: decision.safetyDecision ?? null,
        createdAt: decision.createdAt ?? null,
      }))
      return {
        observedAt: new Date().toISOString(),
        decisionCounts: raw.decisionCounts ?? summarizeDecisions(decisions),
        recentDecisions: decisions.slice(0, 8),
        metrics: (raw.metrics ?? []).map(({ _id, ...metric }) => ({
          id: _id,
          name: metric.name,
          value: metric.value,
          unit: metric.unit ?? null,
          baseline: metric.baseline ?? null,
          direction: metric.direction ?? null,
          updatedAt: metric.updatedAt ?? null,
        })),
        experiments: (raw.experiments ?? []).map((experiment) => ({
          id: experiment.experimentId?.trim() || experiment._id,
          hypothesis: experiment.hypothesis ?? 'Experiment hypothesis not recorded.',
          status: experiment.status ?? 'unknown',
          budgetUsd: experiment.budgetUsd ?? null,
          endsAt: experiment.endsAt ?? null,
        })),
      }
    },

    async attention() {
      const rows = (await client.fetch<RawDecision[]>(ATTENTION_DECISIONS_QUERY)) ?? []
      // Staleness mirrors the approve route: the live policy revisions against the ones recorded at planning.
      const liveByKey = new Map<string, string | null>()
      for (const row of rows) {
        if (row.status !== 'awaiting-approval' && row.status !== 'proposed') continue
        const ids = [...new Set(row.policyIds ?? [])].sort()
        const key = ids.join('|')
        if (!liveByKey.has(key)) liveByKey.set(key, await currentPolicySnapshotVersion(client, ids))
      }
      const fingerprints: Record<string, string> = {}
      const decisions = rows.map((row): DecisionInput => {
        const status = row.status ?? 'proposed'
        const ids = [...new Set(row.policyIds ?? [])].sort()
        const pending = status === 'awaiting-approval' || status === 'proposed'
        const stale = pending && (!row.policySnapshotVersion || liveByKey.get(ids.join('|')) !== row.policySnapshotVersion)
        if (row.selectedAction && row.policySnapshotVersion) {
          fingerprints[row._id] = decisionActionFingerprint({
            decisionId: row._id,
            selectedAction: row.selectedAction,
            policySnapshotVersion: row.policySnapshotVersion,
            riskLevel: row.riskLevel ?? 0,
            requiredApproval: row.requiredApproval ?? false,
          })
        }
        return {
          id: row._id,
          title: decisionTitle(row),
          action: row.selectedAction ?? null,
          status,
          riskLevel: row.riskLevel ?? null,
          requiredApproval: row.requiredApproval === true,
          requestedBy: row.requestedBy ?? null,
          proposedBy: row.proposedBy ?? null,
          actorId: row.actorId ?? null,
          createdAt: row.createdAt ?? null,
          policySnapshotVersion: row.policySnapshotVersion ?? null,
          stale,
          why: row.why ?? null,
        }
      })
      return { decisions, fingerprints }
    },
  }
}
