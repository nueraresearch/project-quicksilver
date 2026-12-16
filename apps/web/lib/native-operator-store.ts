/**
 * The native operator records the console reads.
 *
 * Commitments, scheduled items, reviews, metrics and experiments live in the
 * C1 store catalog (`quicksilver/cms`), the same tenant-scoped repositories the
 * C1 acceptance suite exercises. Decisions and entities stay in the ontology
 * repository the native decision domain owns, so an operator read stays in
 * native storage end to end.
 *
 * The store is opened per request, never handed to a client, and tenant
 * identity comes from the call, never from a record or a request body. A
 * legacy Sanity selection fails closed before the store opens.
 */
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ReviewData, ScheduledItem, ScheduledItemKind, ScheduledItemStatus } from '@quicksilver/operator'
import { FileStore } from '@quicksilver/strapi-plugin-quicksilver/cms/file-store.ts'
import { createRepositories, type RepositoryMap } from '@quicksilver/strapi-plugin-quicksilver/cms/repositories.ts'
import { assertNativeEntitySelection } from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'
import { refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import { resolveNativeOperatorStoreDir } from '@quicksilver/strapi-plugin-quicksilver/utils/store-root.ts'

import type { DecisionInput } from './attention.ts'
import { summarizeDecisions, type BusinessOverview, type DecisionSnapshot, type ExperimentSnapshot, type OperatingMetric } from './business-dashboard.ts'
import { expectedActionFingerprint, openNativeDecisionDomain, type NativeDecisionDomain } from './native-decision-store.ts'
import type { NativeCaller } from './native-host.ts'
import { resolveCallerTenant } from './native-tenant.ts'

export { NATIVE_OPERATOR_STORE_ENV } from '@quicksilver/strapi-plugin-quicksilver/utils/store-root.ts'

const OPERATOR_PAGE_LIMIT = 100
const ATTENTION_STATUSES = ['awaiting-approval', 'proposed', 'rollback-proposed']

const SCHEDULED_KINDS: readonly ScheduledItemKind[] = ['reminder', 'review-block', 'meeting', 'deadline', 'check-back']
const SCHEDULED_STATUSES: readonly ScheduledItemStatus[] = ['upcoming', 'done', 'cancelled']

/** Where the native operator records live. */
export function nativeOperatorStoreDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const fallback = env.NODE_TEST_CONTEXT
    ? join(tmpdir(), `quicksilver-web-operator-${process.pid}`)
    : join(process.cwd(), 'data', 'native')
  const root = resolveNativeOperatorStoreDir(env, fallback)
  if (env.NODE_TEST_CONTEXT && root === fallback) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  return root
}

function tenantId(caller: NativeCaller, env: Readonly<Record<string, string | undefined>>): string {
  return resolveCallerTenant(caller, env)
}

export interface NativeOperatorStore {
  store: FileStore
  repositories: RepositoryMap
  tenantId: string
  principalId: string
}

/** Open the tenant's operator store. A missing principal is a refusal, not a default tenant. */
export function openNativeOperatorStore(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): NativeOperatorStore {
  assertNativeEntitySelection(env)
  if (typeof caller?.principalId !== 'string' || caller.principalId.trim() === '') {
    refuse('unauthorized', 'An authenticated principal is required for the native operator store.')
  }
  const store = new FileStore({ root: nativeOperatorStoreDir(env) })
  return {
    store,
    repositories: createRepositories(store),
    tenantId: tenantId(caller, env),
    principalId: caller.principalId.trim(),
  }
}

type Row = Record<string, unknown>

function asRecord(value: unknown): Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Row) : {}
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function firstText(row: Row, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = text(row[key])
    if (value !== null) return value
  }
  return null
}

function firstNumber(row: Row, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = row[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function repositoryFor(opened: NativeOperatorStore, name: string) {
  const repository = opened.repositories[name]
  if (repository === undefined) refuse('store-failure', `The native catalog has no ${name}.`)
  return repository
}

async function rows(opened: NativeOperatorStore, name: string): Promise<Row[]> {
  const repository = repositoryFor(opened, name)
  const page = await repository.list(opened.tenantId, { limit: OPERATOR_PAGE_LIMIT })
  return page.items as Row[]
}

export interface NativeCommitment {
  id: string
  title: string
  direction: 'i-owe' | 'they-owe'
  status: string
  dueAt: string | null
  checkBackAt: string | null
  context: string | null
  counterpartyName: string | null
  linkedDecisionId: string | null
  createdAt: string | null
}

export function toCommitment(row: Row, counterpartyNames: Map<string, string>): NativeCommitment {
  const counterpartyId = firstText(row, 'counterpartyId', 'counterparty_id', 'linkedContactId', 'linked_contact_id')
  return {
    id: String(row.id),
    title: firstText(row, 'title', 'name') ?? 'Untitled commitment',
    direction: firstText(row, 'direction') === 'they-owe' ? 'they-owe' : 'i-owe',
    status: firstText(row, 'status') ?? 'open',
    dueAt: firstText(row, 'dueAt', 'due_at'),
    checkBackAt: firstText(row, 'checkBackAt', 'check_back_at'),
    context: firstText(row, 'context'),
    counterpartyName: firstText(row, 'counterpartyName', 'counterparty_name')
      ?? (counterpartyId === null ? null : counterpartyNames.get(counterpartyId) ?? null),
    linkedDecisionId: firstText(row, 'linkedDecisionId', 'linked_decision_id'),
    createdAt: firstText(row, 'createdAt', 'created_at'),
  }
}

/** Every commitment the tenant has, in stable id order. */
export async function listNativeCommitments(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<NativeCommitment[]> {
  const opened = openNativeOperatorStore(caller, env)
  const [commitmentRows, contactRows] = await Promise.all([rows(opened, 'CommitmentRepository'), rows(opened, 'ContactRepository')])
  const counterpartyNames = new Map(
    contactRows.map((contact) => [String(contact.id), firstText(contact, 'name', 'displayName', 'display_name') ?? String(contact.id)]),
  )
  return commitmentRows.map((row) => toCommitment(row, counterpartyNames))
}

export function toScheduledItem(row: Row): ScheduledItem | null {
  const startsAt = firstText(row, 'startsAt', 'starts_at')
  if (startsAt === null || Number.isNaN(Date.parse(startsAt))) return null
  const kind = firstText(row, 'kind')
  const status = firstText(row, 'status')
  return {
    id: String(row.id),
    title: firstText(row, 'title') ?? 'Untitled event',
    kind: (SCHEDULED_KINDS as readonly string[]).includes(kind ?? '') ? (kind as ScheduledItemKind) : 'reminder',
    startsAt,
    endsAt: firstText(row, 'endsAt', 'ends_at'),
    allDay: row.allDay === true || row.all_day === true,
    recurrence: firstText(row, 'recurrence'),
    linkedCommitmentId: firstText(row, 'linkedCommitmentId', 'linked_commitment_id'),
    linkedDecisionId: firstText(row, 'linkedDecisionId', 'linked_decision_id'),
    linkedContactId: firstText(row, 'linkedContactId', 'linked_contact_id'),
    notes: firstText(row, 'notes'),
    status: (SCHEDULED_STATUSES as readonly string[]).includes(status ?? '') ? (status as ScheduledItemStatus) : 'upcoming',
    createdBy: firstText(row, 'createdBy', 'created_by'),
    createdAt: firstText(row, 'createdAt', 'created_at'),
    externalSync: typeof asRecord(row.externalSync ?? row.external_sync).provider === 'string'
      ? (row.externalSync ?? row.external_sync) as ScheduledItem['externalSync']
      : null,
  }
}

/** Every scheduled item the tenant has. A row without a parseable start is skipped, not invented. */
export async function listNativeScheduledItems(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ScheduledItem[]> {
  const opened = openNativeOperatorStore(caller, env)
  return (await rows(opened, 'ScheduledItemRepository'))
    .map((row) => toScheduledItem(row))
    .filter((item): item is ScheduledItem => item !== null)
}

export function toReview(row: Row): ReviewData {
  return {
    id: String(row.id),
    title: firstText(row, 'title') ?? 'Untitled review',
    cadence: (firstText(row, 'cadence') ?? 'daily') as ReviewData['cadence'],
    periodStart: firstText(row, 'periodStart', 'period_start') ?? '',
    periodEnd: firstText(row, 'periodEnd', 'period_end') ?? '',
    summary: firstText(row, 'summary') ?? '',
    highlights: Array.isArray(row.highlights) ? row.highlights.filter((entry): entry is string => typeof entry === 'string') : [],
    metrics: asRecord(row.metrics) as unknown as ReviewData['metrics'],
    decisions: Array.isArray(row.decisions) ? (row.decisions as ReviewData['decisions']) : [],
    commitments: Array.isArray(row.commitments) ? (row.commitments as ReviewData['commitments']) : [],
    generatedAt: firstText(row, 'generatedAt', 'generated_at') ?? '',
    generatedBy: firstText(row, 'generatedBy', 'generated_by') ?? '',
  }
}

/** Persisted review snapshots, newest first. */
export async function listNativeReviews(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReviewData[]> {
  const opened = openNativeOperatorStore(caller, env)
  return (await rows(opened, 'OperatorReviewRepository'))
    .map(toReview)
    .sort((left, right) => right.generatedAt.localeCompare(left.generatedAt))
}

/** Store one scheduled item natively. The id is the caller's, so a retry keeps it. */
export async function createNativeScheduledItem(
  caller: NativeCaller,
  item: ScheduledItem,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ScheduledItem> {
  const opened = openNativeOperatorStore(caller, env)
  const repository = repositoryFor(opened, 'ScheduledItemRepository')
  const created = await repository.create(
    opened.tenantId,
    {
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
    } satisfies Record<string, unknown>,
    { actorId: opened.principalId, id: item.id },
  )
  const mapped = toScheduledItem(created as Row)
  if (mapped === null) refuse('store-failure', `The stored scheduled item ${item.id} has no valid start.`)
  return mapped
}

/** Store one review snapshot natively. */
export async function createNativeReview(
  caller: NativeCaller,
  review: ReviewData,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ReviewData> {
  const opened = openNativeOperatorStore(caller, env)
  const repository = repositoryFor(opened, 'OperatorReviewRepository')
  const created = await repository.create(
    opened.tenantId,
    {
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
    } satisfies Record<string, unknown>,
    { actorId: opened.principalId, ...(review.id === undefined ? {} : { id: review.id }) },
  )
  return toReview(created as Row)
}

/** True when the decision was planned under policy versions that have since moved. */
async function nativePolicyChanged(domain: NativeDecisionDomain, record: { fields: Record<string, unknown> }): Promise<boolean> {
  const snapshot = asRecord(record.fields.policySnapshot)
  const revisions = snapshot.revisions
  if (!Array.isArray(revisions)) return true
  for (const entry of revisions) {
    const revision = asRecord(entry)
    const policyId = text(revision.id)
    const version = text(revision.revision)
    if (policyId === null || version === null) return true
    const policy = await domain.repository.get(domain.scope, 'policy', policyId)
    if (policy === undefined || policy.updatedAt !== version) return true
  }
  return false
}

/**
 * The decision inputs the attention list needs, plus the exact fingerprint the
 * approve route will accept. Both come from the stored record, never from the
 * browser.
 */
export async function listNativeAttentionDecisions(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ decisions: DecisionInput[]; fingerprints: Record<string, string> }> {
  const domain = openNativeDecisionDomain(caller, env)
  const records = (await domain.repository.list(domain.scope, 'decision'))
    .filter((record) => ATTENTION_STATUSES.includes(text(record.fields.status) ?? 'proposed'))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id))
    .slice(0, 60)
  const decisions: DecisionInput[] = []
  const fingerprints: Record<string, string> = {}
  for (const record of records) {
    const status = text(record.fields.status) ?? 'proposed'
    const policySnapshotVersion = text(record.fields.policySnapshotVersion)
    const pending = status === 'awaiting-approval' || status === 'proposed'
    const stale = pending && (policySnapshotVersion === null || (await nativePolicyChanged(domain, record)))
    const fingerprint = expectedActionFingerprint(record)
    if (fingerprint !== null) fingerprints[record.id] = fingerprint
    decisions.push({
      id: record.id,
      title: text(record.fields.title) ?? text(record.fields.description) ?? 'Untitled decision',
      action: text(record.fields.selectedAction) ?? text(record.fields.description),
      status,
      riskLevel: typeof record.fields.riskLevel === 'number' && Number.isFinite(record.fields.riskLevel) ? record.fields.riskLevel : null,
      requiredApproval: record.fields.requiredApproval === true,
      requestedBy: text(record.fields.proposedBy),
      proposedBy: text(record.fields.proposedBy),
      actorId: text(asRecord(record.fields.proposal).actorId) ?? text(record.fields.actorId),
      createdAt: record.createdAt,
      policySnapshotVersion,
      stale,
      why: null,
    })
  }
  return { decisions, fingerprints }
}

export interface NativeQueueDecision {
  id: string
  title: string
  status: string
  riskLevel: number | null
  requiredApproval: boolean
  requestedBy: string | null
  kind: string | null
  createdAt: string | null
}

/** The decisions that put work on the operator's desk, newest first. */
export async function listNativeQueueDecisions(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<NativeQueueDecision[]> {
  const domain = openNativeDecisionDomain(caller, env)
  return (await domain.repository.list(domain.scope, 'decision'))
    .map((record): NativeQueueDecision => ({
      id: record.id,
      title: text(record.fields.title) ?? text(record.fields.description) ?? 'Untitled decision',
      status: text(record.fields.status) ?? 'proposed',
      riskLevel: typeof record.fields.riskLevel === 'number' && Number.isFinite(record.fields.riskLevel) ? record.fields.riskLevel : null,
      requiredApproval: record.fields.requiredApproval === true,
      requestedBy: text(record.fields.proposedBy),
      kind: text(record.fields.kind),
      createdAt: record.createdAt,
    }))
    .filter((decision) => ATTENTION_STATUSES.includes(decision.status))
    .sort((left, right) => (right.createdAt ?? '').localeCompare(left.createdAt ?? '') || left.id.localeCompare(right.id))
    .slice(0, 50)
}

/** Every decision the dashboard summarizes, newest first. */
export async function listNativeDecisionSnapshots(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<DecisionSnapshot[]> {
  const domain = openNativeDecisionDomain(caller, env)
  const records = (await domain.repository.list(domain.scope, 'decision'))
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id))
  return records.map((record) => ({
    id: record.id,
    title: text(record.fields.title) ?? text(record.fields.description) ?? 'Untitled decision',
    status: text(record.fields.status) ?? 'proposed',
    riskLevel: typeof record.fields.riskLevel === 'number' && Number.isFinite(record.fields.riskLevel) ? record.fields.riskLevel : null,
    requiredApproval: record.fields.requiredApproval === true,
    safetyDecision: text(asRecord(record.fields.authorization).recommendation),
    createdAt: record.createdAt,
  }))
}

export function toMetric(row: Row): OperatingMetric {
  const direction = firstText(row, 'direction')
  return {
    id: String(row.id),
    name: firstText(row, 'name') ?? String(row.id),
    value: firstNumber(row, 'value') ?? 0,
    unit: firstText(row, 'unit'),
    baseline: firstNumber(row, 'baseline'),
    direction: direction === 'higher-better' || direction === 'lower-better' ? direction : null,
    updatedAt: firstText(row, 'updatedAt', 'updated_at'),
  }
}

export function toExperiment(row: Row): ExperimentSnapshot {
  return {
    id: firstText(row, 'experimentId', 'experiment_id') ?? String(row.id),
    hypothesis: firstText(row, 'hypothesis') ?? 'Experiment hypothesis not recorded.',
    status: firstText(row, 'status') ?? 'unknown',
    budgetUsd: firstNumber(row, 'budgetUsd', 'budget_usd'),
    endsAt: firstText(row, 'endsAt', 'ends_at'),
  }
}

/** Native operating metrics and experiments for the dashboard, newest first. */
export async function listNativeMetrics(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<OperatingMetric[]> {
  const opened = openNativeOperatorStore(caller, env)
  return (await rows(opened, 'MetricRepository'))
    .map(toMetric)
    .sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '') || left.id.localeCompare(right.id))
}

function experimentStartedAt(row: Row): string {
  return firstText(row, 'startedAt', 'started_at', 'createdAt', 'created_at') ?? ''
}

export async function listNativeExperiments(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<ExperimentSnapshot[]> {
  const opened = openNativeOperatorStore(caller, env)
  return (await rows(opened, 'ExperimentRepository'))
    .sort((left, right) => experimentStartedAt(right).localeCompare(experimentStartedAt(left)) || String(left.id).localeCompare(String(right.id)))
    .map(toExperiment)
}

/** The dashboard's decision totals, computed from every native decision. */
export async function nativeDecisionCounts(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<BusinessOverview['decisionCounts']> {
  return summarizeDecisions(await listNativeDecisionSnapshots(caller, env))
}
