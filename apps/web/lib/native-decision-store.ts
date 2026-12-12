/**
 * The native decision domain for the console.
 *
 * Decisions, policy snapshots, process definitions, approvals, execution audit
 * and rollback all live in the tenant-scoped repository, not Sanity. The store
 * is opened per request and never handed to a client. Sanity is reachable only
 * by explicitly setting `QUICKSILVER_DECISION_SOURCE=sanity`.
 *
 * The repository is the same one the native host serves, so a console action
 * and a host action write the same records under the same tenant.
 */
import {
  DecisionLifecycle,
  decisionActionFingerprint as nativeDecisionActionFingerprint,
  recordedDeviation,
  type DecisionProcessDefinition,
} from '@quicksilver/strapi-plugin-quicksilver/engine/decisionLifecycle.ts'
import { createKernelAuthorizer } from '@quicksilver/strapi-plugin-quicksilver/host/kernel-authorize.ts'
import { FileStore, TenantRepository, type OntologyRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'
import { isPlainObject, QuicksilverRefusal, refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

import { toDecisionDetail, toDecisionRow } from './native-reads.ts'
import { decisionActionFingerprint } from './decision-fingerprint.ts'
import { soleOperatorId } from './nqc-approval.ts'
import { nativeEntityDirectory, openNativeEntityDomain } from './native-entity-store.ts'
import { nativeDataDir } from './native-store-dir.ts'
import type { CompanyModelReads, DecisionDetail, DecisionList, DecisionRow } from './company-model.ts'
import type { NativeCaller } from './native-host.ts'

export const NATIVE_DECISION_STORE_ENV = 'QUICKSILVER_NATIVE_DECISION_STORE_DIR'

/** The decision lifecycle states the native store accepts, in lifecycle order. */
export const DECISION_LIFECYCLE_PROCESS: DecisionProcessDefinition = {
  id: 'decision-lifecycle',
  name: 'Decision Lifecycle',
  version: 1,
  states: ['proposed', 'approved', 'executed', 'failed', 'rejected', 'rollback-proposed', 'rolled-back'],
  transitions: [
    { id: 'approve', from: 'proposed', to: 'approved', actor: 'human' },
    { id: 'reject', from: 'proposed', to: 'rejected', actor: 'human' },
    { id: 'execute', from: 'approved', to: 'executed', actor: 'human' },
    { id: 'fail', from: 'approved', to: 'failed', actor: 'human' },
    { id: 'rollback', from: 'approved', to: 'rollback-proposed', actor: 'human' },
    { id: 'rollback-executed', from: 'executed', to: 'rollback-proposed', actor: 'human' },
    { id: 'resume', from: 'rollback-proposed', to: 'approved', actor: 'human' },
    { id: 'execute-rollback', from: 'rollback-proposed', to: 'rolled-back', actor: 'human' },
  ],
}

export type DecisionStorageSource = 'native' | 'sanity'

/**
 * Native is the default for every decision read and write. Sanity is only used
 * when it is named explicitly, or by the existing Sanity-mock test harness.
 */
export function decisionStorageSource(env: Readonly<Record<string, string | undefined>> = process.env): DecisionStorageSource {
  const explicit = env.QUICKSILVER_DECISION_SOURCE?.trim().toLowerCase()
  if (explicit === 'sanity') return 'sanity'
  if (explicit === 'native') return 'native'
  if (env.QS_SANITY_MOCK === '1') return 'sanity'
  return 'native'
}

/** Where the native decision records live. Tests get an isolated directory. */
export function nativeDecisionStoreDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env[NATIVE_DECISION_STORE_ENV]?.trim() || nativeDataDir(env, 'quicksilver-web-decisions')
}

function tenantId(env: Readonly<Record<string, string | undefined>>): string {
  return env.QUICKSILVER_TENANT_ID?.trim() || 'default'
}

export interface NativeDecisionDomain {
  repository: OntologyRepository
  lifecycle: DecisionLifecycle
  scope: TenantScope
  tenantId: string
  soleOperator: boolean
}

/** Open the tenant's native decision store and its kernel-authorized lifecycle. */
export function openNativeDecisionDomain(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): NativeDecisionDomain {
  if (caller.principalId.trim() === '') throw new Error('An authenticated principal is required for the native decision store.')
  const repository = new TenantRepository(new FileStore(nativeDecisionStoreDir(env)))
  const tenant = tenantId(env)
  const scope: TenantScope = { tenantId: tenant, principalId: caller.principalId }
  return {
    repository,
    lifecycle: new DecisionLifecycle({ repository, authorize: createKernelAuthorizer({ repository }) }),
    scope,
    tenantId: tenant,
    soleOperator: soleOperatorId() === caller.principalId,
  }
}

/** Store the lifecycle process definition once. A second call is a no-op. */
export async function ensureDecisionProcess(domain: NativeDecisionDomain): Promise<OntologyRecord> {
  return domain.lifecycle.defineProcess(domain.scope, DECISION_LIFECYCLE_PROCESS)
}

const KERNEL_ACTOR_ID = 'quicksilver-kernel'

function fieldText(record: OntologyRecord, key: string): string | undefined {
  const value = record.fields[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function fieldIds(record: OntologyRecord, key: string): string[] {
  const value = record.fields[key]
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []
}

/**
 * The newest native metric, validated. A malformed value, baseline or direction
 * refuses rather than inventing a comparison.
 */
async function latestNativeMetric(domain: NativeDecisionDomain): Promise<OntologyRecord | undefined> {
  const records = await domain.repository.list(domain.scope, 'metric')
  const newest = [...records].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id))[0]
  if (newest === undefined) return undefined
  const { value, baseline, direction } = newest.fields
  if (typeof value !== 'number' || !Number.isFinite(value)) refuse('invalid-input', `Metric ${newest.id} has no numeric value.`)
  if (typeof baseline !== 'number' || !Number.isFinite(baseline)) refuse('invalid-input', `Metric ${newest.id} has no numeric baseline.`)
  if (baseline === 0) refuse('invalid-input', `Metric ${newest.id} has a zero baseline, so a change cannot be compared.`)
  if (direction !== 'lower-better' && direction !== 'higher-better') refuse('invalid-input', `Metric ${newest.id} has no known direction.`)
  return newest
}

interface ConfidentEvidence {
  title: string
  claim: string
  confidence: number
}

async function highConfidenceEvidence(domain: NativeDecisionDomain, decision: OntologyRecord): Promise<ConfidentEvidence[]> {
  const found: ConfidentEvidence[] = []
  for (const id of fieldIds(decision, 'evidenceIds')) {
    const record = await domain.repository.get(domain.scope, 'evidence', id)
    if (record === undefined) continue
    const content = isPlainObject(record.fields.content) ? record.fields.content : {}
    const confidence = typeof content.confidence === 'number'
      ? content.confidence
      : typeof record.fields.confidence === 'number' ? record.fields.confidence : 0
    if (confidence <= 0.85) continue
    found.push({
      title: fieldText(record, 'title') ?? id,
      claim: typeof content.claim === 'string' ? content.claim : fieldText(record, 'claim') ?? '',
      confidence,
    })
  }
  return found.sort((left, right) => right.confidence - left.confidence)
}

export interface NativeObserveInput {
  note?: string | undefined
  deviation?: boolean | undefined
}

export interface NativeObservation {
  metric: string
  unit: string
  baseline: number
  value: number
  delta: number
  pctChange: number
}

export interface NativeObserveResult {
  record: OntologyRecord
  observed: NativeObservation | null
  diagnosis: string
  deviationDetected: boolean
  recommendedRollback: { summary: string; rationale: string } | null
}

function rollbackRecommendation(rationale: string): { summary: string; rationale: string } {
  return { summary: 'Roll back the change and inspect the underlying cause.', rationale }
}

/**
 * Record an observation against a native decision. The newest native metric and
 * the decision's own evidence decide the deviation; the observation is written
 * through the lifecycle, so it appends an audit event and never changes the
 * status. With no metric and no explicit deviation there is nothing to record,
 * and the decision is returned unchanged.
 */
export async function observeNativeDecision(
  domain: NativeDecisionDomain,
  decisionId: string,
  input: NativeObserveInput = {},
): Promise<NativeObserveResult> {
  await ensureDecisionProcess(domain)
  const decision = await domain.repository.get(domain.scope, 'decision', decisionId)
  if (decision === undefined) refuse('unknown-record', `Decision ${decisionId} is not in tenant ${domain.tenantId}.`)
  if (input.note !== undefined && (typeof input.note !== 'string' || input.note.trim() === '')) {
    refuse('invalid-input', 'An observation note must be text when given.')
  }
  if (input.deviation !== undefined && typeof input.deviation !== 'boolean') {
    refuse('invalid-input', 'deviation must be a boolean when given.')
  }
  const note = input.note?.trim()
  const metric = await latestNativeMetric(domain)

  if (metric === undefined) {
    if (input.deviation === undefined) {
      return {
        record: decision,
        observed: null,
        diagnosis: 'No metric observed yet. Was the decision executed?',
        deviationDetected: false,
        recommendedRollback: null,
      }
    }
    const recorded = await domain.lifecycle.observe(domain.scope, decisionId, {
      observedBy: domain.scope.principalId,
      human: true,
      note: note ?? 'The operator recorded the outcome; no metric is stored for this tenant.',
      deviation: input.deviation,
    })
    return {
      record: recorded,
      observed: null,
      diagnosis: note ?? 'No metric observed; the operator recorded the outcome.',
      deviationDetected: input.deviation,
      recommendedRollback: input.deviation ? rollbackRecommendation('An operator recorded a deviation without a stored metric.') : null,
    }
  }

  const name = fieldText(metric, 'name') ?? metric.id
  const value = metric.fields.value as number
  const baseline = metric.fields.baseline as number
  const direction = metric.fields.direction as 'lower-better' | 'higher-better'
  const unit = fieldText(metric, 'unit') ?? ''
  const delta = value - baseline
  const worse = direction === 'lower-better' ? value > baseline : value < baseline
  const improved = direction === 'lower-better' ? value < baseline : value > baseline
  const pctChange = Math.round((delta / baseline) * 100 * 10) / 10
  const confident = await highConfidenceEvidence(domain, decision)
  const diagnosis = confident.length > 0
    ? `High-confidence evidence contradicts the change: ${confident[0]!.claim}`
    : improved
      ? 'Change moved the metric in the expected direction.'
      : 'No change detected.'
  const deviation = input.deviation ?? worse
  const recorded = await domain.lifecycle.observe(domain.scope, decisionId, {
    observedBy: domain.scope.principalId,
    human: true,
    note: note ?? `Metric "${name}" moved ${Math.abs(pctChange).toFixed(1)}% ${worse ? 'in the wrong direction' : improved ? 'in the expected direction' : 'with no change'} after the action.`,
    deviation,
  })
  return {
    record: recorded,
    observed: { metric: name, unit, baseline, value, delta, pctChange },
    diagnosis,
    deviationDetected: deviation,
    recommendedRollback: deviation
      ? rollbackRecommendation(`Metric "${name}" moved ${Math.abs(pctChange).toFixed(1)}% in the wrong direction after the action.`)
      : null,
  }
}

export interface NativeResumeResult {
  record: OntologyRecord
  transition: { id: string; from: string; to: string }
  recommendation: 'execute-autonomously'
  reasons: string[]
}

/**
 * Re-run the kernel's automatic step for a decision still waiting in
 * `proposed`. The stored recommendation is not trusted: the kernel is asked
 * again from the stored proposal, policies and evidence. Only an
 * `execute-autonomously` answer moves the decision, and the process definition
 * it was stored with is stamped on the record. Anything else stays proposed.
 */
export async function resumeNativeDecision(
  domain: NativeDecisionDomain,
  decisionId: string,
): Promise<NativeResumeResult> {
  await ensureDecisionProcess(domain)
  const decision = await domain.repository.get(domain.scope, 'decision', decisionId)
  if (decision === undefined) refuse('unknown-record', `Decision ${decisionId} is not in tenant ${domain.tenantId}.`)
  const status = fieldText(decision, 'status') ?? 'proposed'
  if (status !== 'proposed') {
    refuse('conflict', `Decision ${decisionId} is ${status}; only a proposed decision can be resumed.`)
  }
  const transition = DECISION_LIFECYCLE_PROCESS.transitions.find(
    (entry) => entry.id === 'approve' && entry.from === 'proposed' && entry.to === 'approved',
  )
  if (transition === undefined) {
    refuse('conflict', `The ${DECISION_LIFECYCLE_PROCESS.name} process definition does not allow a proposed decision to be approved.`)
  }
  const proposal = isPlainObject(decision.fields.proposal) ? decision.fields.proposal : {}
  const actorId = typeof proposal.actorId === 'string' ? proposal.actorId : ''
  const capabilityId = typeof proposal.capabilityId === 'string' ? proposal.capabilityId : ''
  if (actorId === '' || capabilityId === '') {
    refuse('invalid-input', `Decision ${decisionId} has no recorded actor and capability to authorize.`)
  }

  let outcome
  try {
    outcome = await createKernelAuthorizer({ repository: domain.repository })({
      tenantId: domain.tenantId,
      decisionId,
      actorId,
      capabilityId,
      policyIds: fieldIds(decision, 'policyIds'),
      evidenceIds: fieldIds(decision, 'evidenceIds'),
      description: fieldText(decision, 'description') ?? fieldText(decision, 'title') ?? decisionId,
    })
  } catch (error) {
    if (error instanceof QuicksilverRefusal) throw error
    refuse('unauthorized', `The kernel could not authorize decision ${decisionId}; refusing to resume it.`)
  }
  if (!outcome.authorized || outcome.recommendation !== 'execute-autonomously') {
    refuse('conflict', `Decision ${decisionId} needs a human approval; the kernel returned ${outcome.recommendation}.`)
  }

  const at = domain.repository.now().toISOString()
  const audit = Array.isArray(decision.fields.audit) ? decision.fields.audit : []
  const reasons = outcome.reasons ?? []
  const stored = await domain.repository.put(domain.scope, {
    id: decision.id,
    type: 'decision',
    fields: {
      ...decision.fields,
      status: 'approved',
      autoApproved: {
        at,
        transitionId: transition.id,
        processVersion: DECISION_LIFECYCLE_PROCESS.version,
        recommendation: outcome.recommendation,
        reasons,
      },
      process: {
        id: DECISION_LIFECYCLE_PROCESS.id,
        name: DECISION_LIFECYCLE_PROCESS.name,
        version: DECISION_LIFECYCLE_PROCESS.version,
      },
      audit: [
        ...audit,
        { at, event: 'auto-approved', actorId: KERNEL_ACTOR_ID, status: 'approved', detail: 'the kernel returned execute-autonomously' },
      ],
    },
  })
  return {
    record: stored,
    transition: { id: transition.id, from: transition.from, to: transition.to },
    recommendation: 'execute-autonomously',
    reasons,
  }
}

type DecisionAction = 'approve' | 'reject' | 'request-evidence'

export interface NativeActionInput {
  decisionId: string
  action: DecisionAction
  comment?: string | undefined
  expectedActionFingerprint?: string | undefined
}

/** What an approval covers, computed from the stored record only. */
export function expectedActionFingerprint(record: OntologyRecord): string | null {
  const selectedAction = typeof record.fields.selectedAction === 'string' ? record.fields.selectedAction : record.fields.description
  const policySnapshotVersion = record.fields.policySnapshotVersion
  if (typeof selectedAction !== 'string' || selectedAction.trim() === '' || typeof policySnapshotVersion !== 'string') return null
  return decisionActionFingerprint({
    decisionId: record.id,
    selectedAction,
    policySnapshotVersion,
    riskLevel: typeof record.fields.riskLevel === 'number' ? record.fields.riskLevel : 0,
    requiredApproval: record.fields.requiredApproval === true,
  })
}

/** Apply one human action natively. Refusals are thrown as QuicksilverRefusal. */
export async function applyNativeDecisionAction(
  domain: NativeDecisionDomain,
  input: NativeActionInput,
): Promise<OntologyRecord> {
  await ensureDecisionProcess(domain)
  const { decisionId, action, comment } = input
  if (action === 'approve') {
    const decision = await domain.repository.get(domain.scope, 'decision', decisionId)
    if (decision === undefined) refuse('unknown-record', `Decision ${decisionId} is not in tenant ${domain.tenantId}.`)
    const current = expectedActionFingerprint(decision)
    if (current === null || input.expectedActionFingerprint === undefined || input.expectedActionFingerprint !== current) {
      refuse('conflict', 'This action or policy snapshot differs from the version you reviewed. Reload the plan before approving.')
    }
    return domain.lifecycle.approve(domain.scope, decisionId, {
      approvedBy: domain.scope.principalId,
      human: true,
      soleOperator: domain.soleOperator,
      ...(comment === undefined || comment.trim() === '' ? {} : { justification: comment }),
      expectedFingerprint: nativeDecisionActionFingerprint({
        decisionId,
        selectedAction: String(decision.fields.selectedAction ?? ''),
        policySnapshotVersion: String(decision.fields.policySnapshotVersion ?? ''),
        riskLevel: typeof decision.fields.riskLevel === 'number' ? decision.fields.riskLevel : 0,
        requiredApproval: decision.fields.requiredApproval === true,
      }),
      // The approval is bound to the same native fingerprint that execution checks.
      ...(typeof decision.fields.policySnapshotVersion === 'string'
        ? { expectedPolicySnapshotVersion: decision.fields.policySnapshotVersion }
        : {}),
    })
  }
  if (action === 'reject') {
    return domain.lifecycle.reject(domain.scope, decisionId, {
      rejectedBy: domain.scope.principalId,
      human: true,
      reason: comment ?? 'Rejected from the console.',
    })
  }
  return domain.lifecycle.requestEvidence(domain.scope, decisionId, {
    requestedBy: domain.scope.principalId,
    human: true,
    note: comment ?? 'More evidence was requested from the console.',
  })
}

export async function executeNativeDecision(
  domain: NativeDecisionDomain,
  decisionId: string,
  options: { outcome?: 'succeeded' | 'failed'; expectedFingerprint?: string } = {},
): Promise<OntologyRecord> {
  await ensureDecisionProcess(domain)
  return domain.lifecycle.execute(domain.scope, decisionId, {
    executedBy: domain.scope.principalId,
    human: true,
    ...(options.outcome === undefined ? {} : { outcome: options.outcome }),
    ...(options.expectedFingerprint === undefined ? {} : { expectedFingerprint: options.expectedFingerprint }),
  })
}

export async function rollbackNativeDecision(
  domain: NativeDecisionDomain,
  decisionId: string,
  summary: string | undefined,
): Promise<OntologyRecord> {
  await ensureDecisionProcess(domain)
  const decision = await domain.repository.get(domain.scope, 'decision', decisionId)
  if (decision === undefined) refuse('unknown-record', `Decision ${decisionId} is not in tenant ${domain.tenantId}.`)
  const observed = recordedDeviation(decision)
  if (observed === undefined) {
    refuse('conflict', `Decision ${decisionId} has no observed deviation. Record an observation with a deviation before proposing a rollback.`)
  }
  return domain.lifecycle.rollback(domain.scope, decisionId, {
    requestedBy: domain.scope.principalId,
    human: true,
    reason: summary?.trim() || observed.note || 'A deviation was observed after execution; rolling back to the last known-good state.',
    deviation: { detected: true, ...(observed.evidenceId === undefined ? {} : { evidenceId: observed.evidenceId }) },
  })
}

/** The decision as the audit export records it. */
export function nativeDecisionAuditRecord(record: OntologyRecord): Record<string, unknown> {
  return {
    _id: record.id,
    _type: 'decision',
    _rev: record.updatedAt,
    question: record.fields.title ?? record.id,
    selectedAction: record.fields.selectedAction ?? record.fields.description,
    reasoningSummary: record.fields.description,
    riskLevel: record.fields.riskLevel,
    requiredApproval: record.fields.requiredApproval,
    status: record.fields.status,
    requestedBy: record.fields.proposedBy,
    proposedBy: record.fields.proposedBy,
    createdAt: record.createdAt,
    executedAt: record.fields.executedAt,
    policySnapshotVersion: record.fields.policySnapshotVersion,
    policySnapshot: record.fields.policySnapshot,
    policyResolutions: record.fields.policySnapshot && typeof record.fields.policySnapshot === 'object'
      ? (record.fields.policySnapshot as Record<string, unknown>).resolutions
      : undefined,
    approvalRecord: record.fields.approvalRecord,
    executionAudit: record.fields.executionAudit,
    process: record.fields.process,
    processHistory: record.fields.audit,
    audit: record.fields.audit,
    source: 'native',
  }
}

const STATUSES = [
  'proposed',
  'awaiting-approval',
  'approved',
  'executed',
  'failed',
  'rejected',
  'rollback-proposed',
  'rolled-back',
] as const

async function localList(
  domain: NativeDecisionDomain,
  query: { statuses: readonly string[]; limit: number; before?: string | undefined },
): Promise<DecisionList> {
  const records = await domain.repository.list(domain.scope, 'decision')
  const counts = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<string, number>
  for (const record of records) {
    const status = typeof record.fields.status === 'string' ? record.fields.status : 'proposed'
    if (status in counts) counts[status] += 1
  }
  const matching = query.statuses.length === 0
    ? records
    : records.filter((record) => query.statuses.includes(typeof record.fields.status === 'string' ? record.fields.status : 'proposed'))
  const ordered = [...matching].sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id))
  const window = query.before === undefined ? ordered : ordered.filter((record) => record.createdAt < query.before!)
  return {
    observedAt: new Date().toISOString(),
    hasMore: window.length > query.limit,
    counts,
    decisions: window.slice(0, query.limit).map((record): DecisionRow => toDecisionRow(record)),
    source: 'native',
  }
}

/** The local repository as the console's one read boundary, with no HTTP hop. */
export function nativeLocalCompanyReads(caller: NativeCaller): CompanyModelReads {
  return {
    source: 'native',
    listDecisions: async (query) => localList(openNativeDecisionDomain(caller), query),
    getDecision: async (id, viewer): Promise<DecisionDetail | null> => {
      const domain = openNativeDecisionDomain(caller)
      const record = await domain.repository.get(domain.scope, 'decision', id)
      return record === undefined ? null : toDecisionDetail(record, viewer.id, domain.soleOperator)
    },
    listCompany: async () => nativeEntityDirectory(openNativeEntityDomain(caller)),
  }
}
