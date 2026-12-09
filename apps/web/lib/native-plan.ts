/**
 * The native side of POST /api/plan.
 *
 * Resolution and persistence use the tenant repository the host and the
 * console already read. No Sanity client, GROQ or write token is imported
 * here. Sanity remains available only when the rest of the migrated surface
 * names it explicitly (`QUICKSILVER_PLAN_SOURCE=sanity`,
 * `QUICKSILVER_DECISION_SOURCE=sanity` or `QUICKSILVER_READ_SOURCE=sanity`).
 */
import type {
  CapabilityRef,
  EntityRef,
  EvidenceRef,
  PolicyRef,
  ProposedAction,
  RiskLevel,
} from '@quicksilver/kernel'
import type { OntologyRecord } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

import { decisionStorageSource, ensureDecisionProcess, type NativeDecisionDomain } from './native-decision-store.ts'

export type PlanStorageSource = 'native' | 'sanity'

/** Native is the default. Sanity is used only when it is named explicitly. */
export function planStorageSource(env: Readonly<Record<string, string | undefined>> = process.env): PlanStorageSource {
  const explicit = env.QUICKSILVER_PLAN_SOURCE?.trim().toLowerCase()
  if (explicit === 'sanity') return 'sanity'
  if (explicit === 'native') return 'native'
  if (env.QUICKSILVER_READ_SOURCE?.trim().toLowerCase() === 'sanity') return 'sanity'
  return decisionStorageSource(env)
}

type Row = Record<string, unknown>

function asRecord(value: unknown): Row {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Row) : {}
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []
}

function risk(value: unknown, fallback: number): RiskLevel {
  const number = typeof value === 'number' && Number.isFinite(value) ? value : fallback
  return Math.min(5, Math.max(0, Math.trunc(number))) as RiskLevel
}

export interface NativeResolvedAction {
  actor: EntityRef | null
  capability: CapabilityRef | null
  capabilities: CapabilityRef[]
  policies: PolicyRef[]
  policyRevisions: Array<{ id: string; revision: string }>
  evidence: EvidenceRef[]
}

function entityRef(record: OntologyRecord | undefined): EntityRef | null {
  if (record === undefined) return null
  return {
    id: record.id,
    name: text(record.fields.name) ?? record.id,
    entityType: (text(record.fields.kind) ?? 'unknown') as EntityRef['entityType'],
    capabilityIds: ids(record.fields.capabilities),
    ...(text(record.fields.reportsTo) === null ? {} : { reportsToId: text(record.fields.reportsTo) }),
  }
}

function capabilityRef(record: OntologyRecord): CapabilityRef {
  const inherits = ids(record.fields.inherits)
  const requires = ids(record.fields.requires)
  const conflictsWith = ids(record.fields.conflictsWith)
  return {
    id: record.id,
    name: text(record.fields.name) ?? record.id,
    baseRiskLevel: risk(record.fields.baseRiskLevel, 2),
    authorizedEntityIds: ids(record.fields.entities),
    policyScopes: ids(record.fields.policyScopes),
    ...(inherits.length ? { inherits } : {}),
    ...(requires.length ? { requires } : {}),
    ...(conflictsWith.length ? { conflictsWith } : {}),
    ...(typeof record.fields.riskMultiplier === 'number' ? { riskMultiplier: record.fields.riskMultiplier } : {}),
  }
}

function policyRef(record: OntologyRecord): PolicyRef {
  const rules = asRecord(record.fields.rules)
  const whenAll = Array.isArray(rules.whenAll) ? rules.whenAll : Array.isArray(record.fields.whenAll) ? record.fields.whenAll : []
  return {
    id: record.id,
    name: text(record.fields.name) ?? record.id,
    scope: text(record.fields.scope) ?? 'global',
    priority: typeof record.fields.priority === 'number' ? record.fields.priority : 0,
    ...(text(record.fields.effectiveDate) === null ? {} : { effectiveDate: text(record.fields.effectiveDate)! }),
    expirationDate: text(record.fields.expirationDate),
    supersedesIds: ids(record.fields.supersedes),
    approvalRequirementIds: ids(record.fields.approvalRequirements),
    appliesToEntityIds: ids(record.fields.appliesTo),
    effect: (text(record.fields.effect) ?? null) as PolicyRef['effect'],
    maxRiskLevel: typeof record.fields.maxRiskLevel === 'number' ? risk(record.fields.maxRiskLevel, 0) : null,
    when: whenAll.length
      ? { all: whenAll.map((entry) => asRecord(entry)) as PolicyRef['when'] extends { all: infer T } ? T : never }
      : null,
    ...(typeof record.fields.version === 'number' ? { version: record.fields.version } : {}),
    ...(text(record.fields.lineageId) === null ? {} : { lineageId: text(record.fields.lineageId)! }),
  }
}

/** Resolve a planner action from the tenant's native records, not from Sanity. */
export async function resolveNativePlanAction(
  domain: NativeDecisionDomain,
  action: ProposedAction,
): Promise<NativeResolvedAction> {
  const [actorRecord, capabilityRecords, evidenceRecords] = await Promise.all([
    domain.repository.get(domain.scope, 'entity', action.actorId),
    domain.repository.list(domain.scope, 'capability'),
    Promise.all(action.evidenceIds.map((id) => domain.repository.get(domain.scope, 'evidence', id))),
  ])
  const policyRecords = await domain.repository.list(domain.scope, 'policy')
  const capabilities = capabilityRecords.map(capabilityRef)
  const policies = policyRecords.map(policyRef)
  return {
    actor: entityRef(actorRecord),
    capability: capabilities.find((entry) => entry.id === action.capabilityId) ?? null,
    capabilities,
    policies,
    policyRevisions: policyRecords.map((record) => ({ id: record.id, revision: record.updatedAt })),
    evidence: evidenceRecords.flatMap((record) =>
      record === undefined
        ? []
        : [{ id: record.id, title: text(record.fields.title) ?? record.id, confidence: typeof record.fields.confidence === 'number' ? record.fields.confidence : 0 }],
    ),
  }
}

export interface NativePlanDecisionInput {
  id: string
  title: string
  description: string
  selectedAction: string
  actorId: string
  capabilityId: string
  policyIds: string[]
  evidenceIds: string[]
  riskLevel: number
  requiredApproval: boolean
  policyChecks: unknown[]
  policyResolutions?: unknown[]
  recommendation: 'execute-autonomously' | 'request-approval' | 'reject'
}

/**
 * Store one planned decision through the native lifecycle. The lifecycle owns
 * the policy snapshot, the audit entry and the proposed status; a rejected
 * plan is recorded as rejected with a second audit entry, never silently
 * dropped.
 */
export async function persistNativePlanDecision(
  domain: NativeDecisionDomain,
  input: NativePlanDecisionInput,
): Promise<OntologyRecord> {
  await ensureDecisionProcess(domain)
  const proposed = await domain.lifecycle.propose(domain.scope, {
    id: input.id,
    title: input.title,
    description: input.description,
    selectedAction: input.selectedAction,
    actorId: input.actorId,
    capabilityId: input.capabilityId,
    policyIds: input.policyIds,
    evidenceIds: input.evidenceIds,
    riskLevel: input.riskLevel,
    requiredApproval: input.requiredApproval,
    policyChecks: input.policyChecks,
    ...(input.policyResolutions === undefined ? {} : { policyResolutions: input.policyResolutions }),
  })
  const stored: OntologyRecord = {
    ...proposed,
    fields: {
      ...proposed.fields,
      authorization: { recommendation: input.recommendation },
      ...(input.recommendation === 'reject'
        ? {
            status: 'rejected',
            audit: [
              ...(Array.isArray(proposed.fields.audit) ? proposed.fields.audit : []),
              { at: domain.repository.now().toISOString(), event: 'rejected', actorId: 'quicksilver-kernel', status: 'rejected', detail: 'The kernel rejected this action.' },
            ],
          }
        : {}),
    },
  }
  return domain.repository.put(domain.scope, { id: stored.id, type: 'decision', fields: stored.fields })
}
