/**
 * Native seeding.
 *
 * The seed dataset is written through the same tenant ontology repository the
 * host and the console read. There is no GROQ, no Sanity client and no
 * transaction: every document becomes one ontology record with the field names
 * the kernel and the native reads already consume.
 *
 * The seed's Sanity-shaped references are flattened to id arrays on the way in
 * (`capabilities`, `members`, `policyIds`, ...), which is what the native
 * records use. A workflow is still validated by the kernel's process validator
 * before it is written, so an invalid definition never lands.
 */
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

import { validateProcessDefinition } from '../../../packages/kernel/src/process.ts'
import { assertNativeEntitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import type { NewOntologyRecord, OntologyType } from '../../../quicksilver/utils/types.ts'
import { refuse } from '../../../quicksilver/utils/refusal.ts'
import { resolveNativeOntologyStoreDir } from '../../../quicksilver/utils/store-root.ts'
import { organization } from './organization.ts'
import { departments } from './departments.ts'
import { capabilities } from './capabilities.ts'
import { entities } from './entities.ts'
import { policies } from './policies.ts'
import { objectives } from './objectives.ts'
import { workflows } from './workflows.ts'
import { evidence } from './evidence.ts'
import { decisions } from './decisions.ts'
import type {
  CapabilitySeed,
  DecisionSeed,
  DepartmentSeed,
  EntitySeed,
  EvidenceSeed,
  ObjectiveSeed,
  OrganizationSeed,
  PolicySeed,
  WorkflowSeed,
} from './types.ts'

const seed = { organization, departments, capabilities, entities, policies, objectives, workflows, evidence, decisions }

/**
 * The repo-root native data directory, so `npm run seed` and the host agree.
 * It resolves through the shared ontology resolver: entity/decision store
 * overrides, then `QUICKSILVER_NATIVE_DATA_DIR`, then `QUICKSILVER_DATA_DIR`.
 */
export function nativeSeedRoot(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return resolveNativeOntologyStoreDir(env, fileURLToPath(new URL('../../../data/native', import.meta.url)))
}

export function nativeSeedTenant(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.QUICKSILVER_TENANT_ID?.trim() || 'default'
}

export interface NativeSeedOptions {
  root?: string
  tenantId?: string
  actorId?: string
  env?: Readonly<Record<string, string | undefined>>
}

export interface NativeSeedResult {
  root: string
  tenantId: string
  counts: Record<string, number>
  /** Records written on this run, and records that already matched the corpus. */
  written?: number
  unchanged?: number
}

function organizationRecord(entry: OrganizationSeed): NewOntologyRecord {
  return {
    id: entry._id,
    type: 'organization',
    fields: {
      name: entry.name,
      description: entry.mission,
      objectives: entry.objectiveIds,
      departments: entry.departmentIds,
      policies: entry.policyIds,
      resources: entry.resourceEntityIds,
    },
  }
}

function capabilityRecord(entry: CapabilitySeed): NewOntologyRecord {
  return {
    id: entry._id,
    type: 'capability',
    fields: {
      name: entry.name,
      description: entry.description,
      requiredSkills: entry.requiredSkills,
      baseRiskLevel: entry.riskLevel,
      entities: entry.authorizedEntityIds,
      requiredTools: entry.requiredTools,
      policyScopes: entry.policyScopes ?? [],
    },
  }
}

function policyRecord(entry: PolicySeed): NewOntologyRecord {
  // Native policies need a rules object with a scope. Extra conditions stay on
  // the record, and the authorization adapter already refuses to let an
  // `allow` with unevaluated conditions permit autonomously.
  const rules: Record<string, unknown> = { scope: entry.scope }
  if (entry.whenAll !== undefined && entry.whenAll.length > 0) rules.whenAll = entry.whenAll
  if (entry.rules.length > 0) rules.notes = entry.rules
  const effect = entry.effect === 'require-approval' ? 'review' : entry.effect ?? 'review'
  return {
    id: entry._id,
    type: 'policy',
    fields: {
      name: entry.name,
      scope: entry.scope,
      priority: entry.priority,
      rules,
      effect,
      ...(entry.maxRiskLevel === undefined ? {} : { maxRiskLevel: entry.maxRiskLevel }),
      effectiveDate: entry.effectiveDate,
      expirationDate: entry.expirationDate,
      supersedes: entry.supersedesIds,
      approvalRequirements: entry.approvalRequirementIds,
      capabilities: [],
    },
  }
}

function entityRecord(entry: EntitySeed): NewOntologyRecord {
  return {
    id: entry._id,
    type: 'entity',
    fields: {
      name: entry.name,
      title: entry.title,
      kind: entry.entityType,
      capabilities: entry.capabilityIds,
      permissions: entry.permissionIds,
      constraints: entry.constraintIds,
      ...(entry.reportsToId === null ? {} : { reportsTo: entry.reportsToId }),
      departments: entry.departmentId === null ? [] : [entry.departmentId],
      availability: entry.availability,
      riskProfile: entry.riskProfile,
      costProfile: entry.costProfile,
    },
  }
}

function departmentRecord(entry: DepartmentSeed): NewOntologyRecord {
  return {
    id: entry._id,
    type: 'department',
    fields: {
      name: entry.name,
      purpose: entry.purpose,
      ...(entry.parentDepartmentId === null ? {} : { parentDepartment: entry.parentDepartmentId }),
      leader: entry.leaderId,
      members: entry.memberIds,
      capabilities: entry.capabilityIds,
      objectives: entry.objectiveIds,
      organization: seed.organization._id,
    },
  }
}

function objectiveRecord(entry: ObjectiveSeed): NewOntologyRecord {
  return {
    id: entry._id,
    type: 'objective',
    fields: {
      title: entry.name,
      description: entry.description,
      owner: entry.ownerId,
      priority: entry.priority,
      deadline: entry.deadline,
      constraints: entry.constraints,
      successMetrics: entry.successMetrics,
      budget: entry.budget,
      status: entry.status,
      organization: seed.organization._id,
    },
  }
}

function workflowRecord(entry: WorkflowSeed): NewOntologyRecord {
  const definition = {
    id: entry._id,
    name: entry.name,
    version: entry.version,
    initialState: entry.initialState,
    states: entry.states,
    transitions: entry.transitions,
  }
  const validation = validateProcessDefinition(definition)
  if (!validation.valid) {
    refuse('invalid-input', `Seed workflow ${entry._id} is invalid: ${validation.errors.join('; ')}`)
  }
  return {
    id: entry._id,
    type: 'workflow',
    fields: {
      name: entry.name,
      trigger: entry.trigger,
      status: 'published',
      definition,
      requiredCapabilities: entry.requiredCapabilityIds,
      approvalRequirements: entry.approvalRequirementIds,
      failureHandlers: entry.failureHandlers,
      rollbackProcedure: entry.rollbackProcedure,
    },
  }
}

function evidenceRecord(entry: EvidenceSeed): NewOntologyRecord {
  return {
    id: entry._id,
    type: 'evidence',
    fields: {
      title: entry.title,
      kind: entry.type === 'metric' ? 'measurement' : 'document',
      source: entry.source,
      claim: entry.claim,
      confidence: entry.confidence,
      observedAt: entry.effectiveDate,
      content: { claim: entry.claim, source: entry.source, confidence: entry.confidence },
      entities: entry.relatedEntityIds,
      objectives: entry.supportsObjectiveIds,
      contradicts: entry.contradictsEvidenceIds,
    },
  }
}

function decisionRecord(entry: DecisionSeed): NewOntologyRecord {
  const actorId = entry.candidateActions[0]?.actorId ?? seed.organization._id
  const capabilityId = entry.candidateActions[0]?.capabilityId ?? seed.capabilities[0]?._id
  return {
    id: entry._id,
    type: 'decision',
    fields: {
      title: entry.question,
      description: entry.reasoningSummary,
      status: entry.status,
      kind: 'plan',
      proposedBy: actorId,
      submittedBy: actorId,
      selectedAction: entry.selectedAction,
      riskLevel: entry.riskLevel,
      requiredApproval: entry.requiredApproval,
      proposal: {
        actorId,
        ...(capabilityId === undefined ? {} : { capabilityId }),
        policyIds: entry.contextPolicyIds,
        evidenceIds: entry.evidenceIds,
      },
      contextEntityIds: entry.contextEntityIds,
      contextCapabilityIds: entry.contextCapabilityIds,
      policyIds: entry.contextPolicyIds,
      evidenceIds: entry.evidenceIds,
      constraints: entry.constraints,
      policyChecks: entry.policyChecks.map((check) => ({
        policyId: check.policyId,
        result: check.result,
        reason: check.reason,
      })),
      candidateActions: entry.candidateActions,
      ...(entry.approvedById === null ? {} : { approvedBy: entry.approvedById }),
      ...(entry.executedAt === null ? {} : { executedAt: entry.executedAt }),
      proposedAt: entry.createdAt,
      createdAt: entry.createdAt,
    },
  }
}

/**
 * The seed dataset as native records, in dependency order. Exported for the
 * migration rehearsal, which imports the same corpus the seed writes.
 */
export function seedOntologyRecords(): Array<{ name: string; type: OntologyType; records: NewOntologyRecord[] }> {
  return [
    { name: 'organization', type: 'organization', records: [organizationRecord(seed.organization)] },
    { name: 'capabilities', type: 'capability', records: seed.capabilities.map(capabilityRecord) },
    { name: 'policies', type: 'policy', records: seed.policies.map(policyRecord) },
    { name: 'entities', type: 'entity', records: seed.entities.map(entityRecord) },
    { name: 'departments', type: 'department', records: seed.departments.map(departmentRecord) },
    { name: 'objectives', type: 'objective', records: seed.objectives.map(objectiveRecord) },
    { name: 'workflows', type: 'workflow', records: seed.workflows.map(workflowRecord) },
    { name: 'evidence', type: 'evidence', records: seed.evidence.map(evidenceRecord) },
    { name: 'decisions', type: 'decision', records: seed.decisions.map(decisionRecord) },
  ]
}

function writer(options: NativeSeedOptions) {
  const env = options.env ?? process.env
  assertNativeEntitySelection(env)
  const root = options.root ?? nativeSeedRoot(env)
  const tenantId = options.tenantId ?? nativeSeedTenant(env)
  const actorId = options.actorId ?? env.QUICKSILVER_SEED_ACTOR_ID?.trim() ?? 'seed'
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: actorId }
  return { root, tenantId, repository, scope }
}

/**
 * Write a seed record only when its content differs from the stored record, so a
 * second seed changes no file and no timestamp. Content equality ignores only
 * the storage timestamps the repository owns.
 */
async function writeIfChanged(
  repository: TenantRepository,
  scope: { tenantId: string; principalId: string },
  record: NewOntologyRecord,
  run: { written: number; unchanged: number },
): Promise<void> {
  const existing = await repository.get(scope, record.type, record.id)
  if (existing !== undefined && JSON.stringify(existing.fields) === JSON.stringify(record.fields)) {
    run.unchanged += 1
    return
  }
  await repository.put(scope, record)
  run.written += 1
}

/** Write the whole seed dataset through the native ontology repository. */
export async function seedNatively(options: NativeSeedOptions = {}): Promise<NativeSeedResult> {
  const { root, tenantId, repository, scope } = writer(options)
  const counts: Record<string, number> = {}
  const run = { written: 0, unchanged: 0 }
  for (const group of seedOntologyRecords()) {
    for (const record of group.records) await writeIfChanged(repository, scope, record, run)
    counts[group.name] = group.records.length
  }
  return { root, tenantId, counts, ...run }
}

/** Write only the process definitions, leaving every other record untouched. */
export async function seedProcessesNatively(options: NativeSeedOptions = {}): Promise<NativeSeedResult> {
  const { root, tenantId, repository, scope } = writer(options)
  const records = seed.workflows.map(workflowRecord)
  const run = { written: 0, unchanged: 0 }
  for (const record of records) await writeIfChanged(repository, scope, record, run)
  return { root, tenantId, counts: { workflows: records.length }, ...run }
}
