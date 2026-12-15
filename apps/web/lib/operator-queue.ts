/**
 * The operator queue's pure assembly.
 *
 * The host and in-process native read paths feed the same function, so a
 * bucket cannot mean one thing on records from one transport and another on
 * records from the other. No clock is read here except the one passed in,
 * which keeps the buckets testable.
 */

export interface QueueDecision {
  id: string
  title: string
  status: string
  riskLevel: number | null
  requiredApproval: boolean
  requestedBy: string | null
  kind: string | null
  createdAt: string | null
}

export interface QueueCommitment {
  id: string
  title: string
  direction: string
  status?: string
  dueAt: string | null
  checkBackAt: string | null
  context: string | null
  counterpartyName: string | null
  createdAt: string | null
}

export interface QueueScheduled {
  id: string
  title: string
  kind: string
  startsAt: string
  counterpartyName: string | null
}

export interface QueueUpcoming {
  id: string
  title: string
  direction: string
  dueAt: string | null
  counterpartyName: string | null
}

export interface OperatorQueue {
  observedAt: string
  buckets: {
    needsDecision: Array<Omit<QueueDecision, 'status' | 'kind'> & { status: string; kind: string | null }>
    needsAction: QueueCommitment[]
    waitingOnOthers: QueueCommitment[]
    upcoming: QueueUpcoming[]
  }
  counts: { needsDecision: number; needsAction: number; waitingOnOthers: number; upcoming: number; total: number }
}

/** The decision states that put work on the operator's desk. */
export const QUEUE_DECISION_STATUSES = ['awaiting-approval', 'proposed', 'rollback-proposed'] as const

const DAY_MS = 24 * 60 * 60 * 1000

function timeOf(value: string | null): number {
  if (value === null) return Number.POSITIVE_INFINITY
  const at = Date.parse(value)
  return Number.isNaN(at) ? Number.POSITIVE_INFINITY : at
}

export function buildQueue(
  input: {
    decisions: readonly QueueDecision[]
    commitments: readonly QueueCommitment[]
    scheduled: readonly QueueScheduled[]
  },
  now: number = Date.now(),
): OperatorQueue {
  const nowIso = new Date(now).toISOString()
  const sevenDaysIso = new Date(now + 7 * DAY_MS).toISOString()

  const needsDecision = input.decisions
    .filter((decision) => (QUEUE_DECISION_STATUSES as readonly string[]).includes(decision.status))
    .sort((left, right) => (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || left.id.localeCompare(right.id))
    .slice(0, 50)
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

  const open = input.commitments.filter((commitment) => commitment.status === undefined || commitment.status === 'open')
  const byDue = (left: QueueCommitment, right: QueueCommitment) =>
    timeOf(left.dueAt) - timeOf(right.dueAt) || left.id.localeCompare(right.id)

  const needsAction = open.filter((commitment) => commitment.direction === 'i-owe').sort(byDue)
  const waitingOnOthers = open
    .filter((commitment) => commitment.direction === 'they-owe' && commitment.checkBackAt !== null && commitment.checkBackAt <= nowIso)
    .sort(byDue)

  const upcomingCommitments = open
    .filter((commitment) => commitment.dueAt !== null && commitment.dueAt > nowIso && commitment.dueAt <= sevenDaysIso)
    .map((commitment): QueueUpcoming => ({
      id: commitment.id,
      title: commitment.title,
      direction: commitment.direction,
      dueAt: commitment.dueAt,
      counterpartyName: commitment.counterpartyName,
    }))
  const upcomingScheduled = input.scheduled
    .filter((item) => item.startsAt >= nowIso && item.startsAt <= sevenDaysIso)
    .map((item): QueueUpcoming => ({
      id: item.id,
      title: `[${(item.kind || 'reminder').toUpperCase()}] ${item.title}`,
      direction: 'scheduled',
      dueAt: item.startsAt,
      counterpartyName: item.counterpartyName,
    }))
  const upcoming = [...upcomingCommitments, ...upcomingScheduled].sort((left, right) => timeOf(left.dueAt) - timeOf(right.dueAt))

  return {
    observedAt: new Date(now).toISOString(),
    buckets: { needsDecision, needsAction, waitingOnOthers, upcoming },
    counts: {
      needsDecision: needsDecision.length,
      needsAction: needsAction.length,
      waitingOnOthers: waitingOnOthers.length,
      upcoming: upcoming.length,
      total: needsDecision.length + needsAction.length + waitingOnOthers.length,
    },
  }
}
