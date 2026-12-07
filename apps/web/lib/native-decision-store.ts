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
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DecisionLifecycle,
  decisionActionFingerprint as nativeDecisionActionFingerprint,
  type DecisionProcessDefinition,
} from '@quicksilver/strapi-plugin-quicksilver/engine/decisionLifecycle.ts'
import { createKernelAuthorizer } from '@quicksilver/strapi-plugin-quicksilver/host/kernel-authorize.ts'
import { FileStore, TenantRepository, type OntologyRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'
import { refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

import { toDecisionDetail, toDecisionRow } from './native-reads.ts'
import { decisionActionFingerprint } from './decision-fingerprint.ts'
import { capRows } from './list-bounds.ts'
import { ENTITY_DIRECTORY_LIMIT } from './entity-directory.ts'
import { soleOperatorId } from './nqc-approval.ts'
import type {
  CapabilityRow,
  Company,
  CompanyModelReads,
  DecisionDetail,
  DecisionList,
  DecisionRow,
  EntityRow,
} from './company-model.ts'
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
  const configured = env[NATIVE_DECISION_STORE_ENV]?.trim() || env.QUICKSILVER_NATIVE_DATA_DIR?.trim() || env.QUICKSILVER_DATA_DIR?.trim()
  if (configured) return configured
  if (env.NODE_TEST_CONTEXT) {
    const dir = join(tmpdir(), `quicksilver-web-decisions-${process.pid}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }
  return join(process.cwd(), 'data', 'native')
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
  return domain.lifecycle.rollback(domain.scope, decisionId, {
    requestedBy: domain.scope.principalId,
    human: true,
    reason: summary?.trim() || 'A deviation was observed after execution; rolling back to the last known-good state.',
    deviation: { detected: true },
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

async function localCompany(domain: NativeDecisionDomain): Promise<Company> {
  const [entityRecords, capabilityRecords, departmentRecords] = await Promise.all([
    domain.repository.list(domain.scope, 'entity'),
    domain.repository.list(domain.scope, 'capability'),
    domain.repository.list(domain.scope, 'department'),
  ])
  const capabilityNames = new Map(
    capabilityRecords.map((record) => [record.id, typeof record.fields.name === 'string' ? record.fields.name : record.id]),
  )
  const departmentNames = new Map(
    departmentRecords.map((record) => [record.id, typeof record.fields.name === 'string' ? record.fields.name : record.id]),
  )
  const entityNames = new Map(
    entityRecords.map((record) => [record.id, typeof record.fields.name === 'string' ? record.fields.name : record.id]),
  )
  const entities = entityRecords.map((record): EntityRow => {
    const capabilities = Array.isArray(record.fields.capabilities)
      ? record.fields.capabilities.filter((id): id is string => typeof id === 'string')
      : []
    const reportsTo = typeof record.fields.reportsTo === 'string' ? record.fields.reportsTo : null
    const departments = Array.isArray(record.fields.departments)
      ? record.fields.departments.filter((id): id is string => typeof id === 'string')
      : []
    const departmentId = departments[0] ?? (typeof record.fields.department === 'string' ? record.fields.department : null)
    return {
      id: record.id,
      name: typeof record.fields.name === 'string' ? record.fields.name : record.id,
      entityType: typeof record.fields.kind === 'string' ? record.fields.kind : 'unknown',
      availability: typeof record.fields.availability === 'string' ? record.fields.availability : null,
      riskProfile: typeof record.fields.riskProfile === 'number' && Number.isFinite(record.fields.riskProfile) ? record.fields.riskProfile : null,
      costProfile: typeof record.fields.costProfile === 'string' ? record.fields.costProfile : null,
      department: departmentId === null ? null : departmentNames.get(departmentId) ?? departmentId,
      reportsTo: reportsTo === null ? null : { id: reportsTo, name: entityNames.get(reportsTo) ?? reportsTo },
      capabilities: capabilities.map((id) => ({ id, name: capabilityNames.get(id) ?? id })),
    }
  })
  const capabilities = capabilityRecords
    .map((record): CapabilityRow => {
      const risk = record.fields.baseRiskLevel
      const authorized = Array.isArray(record.fields.entities)
        ? record.fields.entities.filter((entry) => typeof entry === 'string').length
        : 0
      return {
        id: record.id,
        name: typeof record.fields.name === 'string' ? record.fields.name : record.id,
        resource: typeof record.fields.resource === 'string' ? record.fields.resource : null,
        action: typeof record.fields.action === 'string' ? record.fields.action : null,
        riskLevel: typeof risk === 'number' && Number.isFinite(risk) ? risk : null,
        authorizedEntities: authorized,
      }
    })
    .sort((left, right) => left.name.localeCompare(right.name))
  const { rows, truncated } = capRows(entities, ENTITY_DIRECTORY_LIMIT)
  return { total: entities.length, entities: rows, truncated, capabilities, source: 'native' }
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
    listCompany: async () => localCompany(openNativeDecisionDomain(caller)),
  }
}
