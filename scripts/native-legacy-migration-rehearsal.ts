#!/usr/bin/env node
/**
 * Legacy Sanity export to native store rehearsal.
 *
 * This script proves parity between the legacy Sanity document shape and the
 * native stores for the decision, entity, host shadow and content/seed domains.
 * It reads a JSONL export keyed by `_id` and `_type`, maps each legacy document
 * to its native record, writes the record through the native store, reads it
 * back from disk, and prints a per-domain record count and SHA-256 content
 * digest for both sides.
 *
 * The checked-in fixture is `scripts/fixtures/legacy-sanity-export.jsonl`. It
 * uses Sanity document shape (`_id`, `_type` and `{_type: 'reference', _ref}`
 * references) and covers:
 * - decisions, policy snapshots, approvals, audit entries, rollbacks and the
 *   decision process definition;
 * - entities and the seed content corpus;
 * - the host shadow log and its owner overlay;
 * - content records: contacts, commitments, scheduled items, reviews, metrics
 *   and content reviews.
 *
 * A real Sanity JSONL export can be supplied with `--source <path>`. No Sanity
 * client, credential or network call is used or needed.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings \
 *     scripts/native-legacy-migration-rehearsal.ts --root <dir> \
 *     [--source <legacy-sanity-export.jsonl>] [--tenant <id>]
 *
 * Exit: 0 rehearsal passed · 1 count/digest mismatch or store failure ·
 *       2 invalid input or missing export.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { legacySanitySelection } from '../quicksilver/engine/entityDirectory.ts'
import { DecisionLifecycle, type DecisionProcessDefinition } from '../quicksilver/engine/decisionLifecycle.ts'
import { FileStore as CmsFileStore } from '../quicksilver/cms/file-store.ts'
import { NotFoundError } from '../quicksilver/cms/errors.ts'
import { createRepositories, type RepositoryMap } from '../quicksilver/cms/repositories.ts'
import { createHostShadowStore } from '../quicksilver/host/shadow-store.ts'
import { FileStore, TenantRepository } from '../quicksilver/repository/index.ts'
import type { NewOntologyRecord, OntologyType } from '../quicksilver/utils/types.ts'

class RehearsalInputError extends Error {}

function fail(message: string): never {
  throw new RehearsalInputError(message)
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`
}

const byId = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

interface Row {
  id: string
  content: unknown
}

interface DomainResult {
  domain: string
  count: number
  digest: string
  fields: string[]
}

interface WriteRun {
  written: number
  unchanged: number
  drifted: number
}

type LegacyDoc = Record<string, unknown> & { _id: string; _type: string }

const ACTOR = 'legacy-rehearsal-operator'
const DEFAULT_TENANT = 'tenant-rehearsal'
const DEFAULT_SOURCE = fileURLToPath(new URL('./fixtures/legacy-sanity-export.jsonl', import.meta.url))
const ASSET_DOCUMENT_TYPES = new Set(['sanity.imageAsset', 'sanity.fileAsset'])
const ASSET_REF_PATTERN = /^(?:image|file)-/
const LIFECYCLE_EVIDENCE_FIELDS = [
  'deletedAt',
  'deletedBy',
  'deletionEvidence',
  'restoredAt',
  'restoredBy',
  'restorationEvidence',
]

const STORAGE_COLUMNS = new Set(['id', 'tenant_id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by'])

function businessContent(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !STORAGE_COLUMNS.has(key)))
}

function compact(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
}

function objectOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function fieldNames(rows: Row[]): string[] {
  const names = new Set<string>()
  for (const row of rows) {
    const content = objectOf(row.content)
    if (content === undefined) continue
    for (const key of Object.keys(content)) names.add(key)
  }
  return [...names].sort(byId)
}

function domainDigest(rows: Row[]): string {
  const lines = [...rows]
    .sort((left, right) => byId(left.id, right.id))
    .map((row) => `${row.id}:${digest(row.content)}`)
  return digest(lines)
}

function totalDigest(results: DomainResult[]): string {
  return digest(
    [...results]
      .sort((left, right) => byId(left.domain, right.domain))
      .map((row) => `${row.domain}:${row.count}:${row.digest}`),
  )
}

function resultOf(domain: string, rows: Row[]): DomainResult {
  return { domain, count: rows.length, digest: domainDigest(rows), fields: fieldNames(rows) }
}

const DOMAIN_ORDER = [
  'decisions',
  'decision.policy-snapshots',
  'decision.approvals',
  'decision.audit',
  'decision.rollbacks',
  'decision.process-definitions',
  'entities',
  'content.seed.organization',
  'content.seed.capabilities',
  'content.seed.policies',
  'content.seed.departments',
  'content.seed.objectives',
  'content.seed.workflows',
  'content.seed.evidence',
  'content.records.contacts',
  'content.records.commitments',
  'content.records.scheduled-items',
  'content.records.reviews',
  'content.records.metrics',
  'content.records.content-reviews',
  'host.shadow',
] as const

interface C1Descriptor {
  domain: string
  repository: string
  table: string
}

const C1_DESCRIPTORS: C1Descriptor[] = [
  { domain: 'content.records.contacts', repository: 'ContactRepository', table: 'qs_contacts' },
  { domain: 'content.records.commitments', repository: 'CommitmentRepository', table: 'qs_commitments' },
  { domain: 'content.records.scheduled-items', repository: 'ScheduledItemRepository', table: 'qs_scheduled_items' },
  { domain: 'content.records.reviews', repository: 'OperatorReviewRepository', table: 'qs_reviews' },
  { domain: 'content.records.metrics', repository: 'MetricRepository', table: 'qs_metrics' },
  { domain: 'content.records.content-reviews', repository: 'ContentReviewRepository', table: 'qs_content_reviews' },
]

function refId(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim() !== '') return value
  const object = objectOf(value)
  if (object !== undefined && typeof object._ref === 'string' && object._ref.trim() !== '') return object._ref
  return undefined
}

function requireRefId(value: unknown, where: string): string {
  const id = refId(value)
  if (id === undefined) fail(`${where} is not a reference`)
  return id
}

function refIds(value: unknown, where: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(`${where} must be a list of references`)
  return value.map((entry, index) => requireRefId(entry, `${where}[${index}]`))
}

function requiredText(value: unknown, where: string): string {
  if (typeof value !== 'string' || value.trim() === '') fail(`${where} must be a non-empty string`)
  return value
}

function loadLegacyExport(source: string): LegacyDoc[] {
  if (!existsSync(source)) {
    fail(
      `legacy Sanity export not found: ${source}. ` +
        `Pass --source <path> to a Sanity JSONL export; the repository fixture is ${DEFAULT_SOURCE}.`,
    )
  }
  let raw: string
  try {
    raw = readFileSync(source, 'utf8')
  } catch (error) {
    fail(`cannot read legacy Sanity export ${source}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (raw.trim() === '') fail(`legacy Sanity export is empty, which is not rehearsal evidence: ${source}`)
  const docs: LegacyDoc[] = []
  const seen = new Set<string>()
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (line.trim() === '') continue
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (error) {
      fail(`${source}:${index + 1} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    const doc = objectOf(value)
    if (doc === undefined) fail(`${source}:${index + 1} is not an object`)
    if (typeof doc._id !== 'string' || doc._id.trim() === '') {
      fail(`${source}:${index + 1} has no non-empty _id`)
    }
    if (typeof doc._type !== 'string' || doc._type.trim() === '') {
      fail(`${source}:${index + 1} (${doc._id}) has no non-empty _type`)
    }
    if (seen.has(doc._id)) fail(`${source} repeats _id ${doc._id}`)
    seen.add(doc._id)
    docs.push(doc as LegacyDoc)
  }
  if (docs.length === 0) fail(`legacy Sanity export has no records: ${source}`)
  return docs
}

function mapOrganization(doc: LegacyDoc): NewOntologyRecord {
  return {
    id: doc._id,
    type: 'organization',
    fields: compact({
      name: doc.name,
      description: doc.mission,
      objectives: refIds(doc.objectives, `${doc._id}.objectives`),
      departments: refIds(doc.departments, `${doc._id}.departments`),
      policies: refIds(doc.policies, `${doc._id}.policies`),
      resources: refIds(doc.resources, `${doc._id}.resources`),
    }),
  }
}

function mapCapability(doc: LegacyDoc): NewOntologyRecord {
  return {
    id: doc._id,
    type: 'capability',
    fields: compact({
      name: doc.name,
      description: doc.description,
      requiredSkills: doc.requiredSkills ?? [],
      baseRiskLevel: doc.riskLevel,
      entities: refIds(doc.authorizedEntities, `${doc._id}.authorizedEntities`),
      requiredTools: doc.requiredTools ?? [],
      policyScopes: doc.policyScopes ?? [],
    }),
  }
}

function mapPolicy(doc: LegacyDoc): NewOntologyRecord {
  const rules: Record<string, unknown> = { scope: doc.scope }
  if (Array.isArray(doc.whenAll) && doc.whenAll.length > 0) rules.whenAll = doc.whenAll
  if (Array.isArray(doc.rules) && doc.rules.length > 0) rules.notes = doc.rules
  const effect = doc.effect === 'require-approval' ? 'review' : typeof doc.effect === 'string' ? doc.effect : 'review'
  return {
    id: doc._id,
    type: 'policy',
    fields: compact({
      name: doc.name,
      scope: doc.scope,
      priority: doc.priority,
      rules,
      effect,
      ...(doc.maxRiskLevel === undefined ? {} : { maxRiskLevel: doc.maxRiskLevel }),
      effectiveDate: doc.effectiveDate,
      expirationDate: doc.expirationDate,
      supersedes: refIds(doc.supersedes, `${doc._id}.supersedes`),
      approvalRequirements: refIds(doc.approvalRequirements, `${doc._id}.approvalRequirements`),
      capabilities: [],
    }),
  }
}

function mapEntity(doc: LegacyDoc): NewOntologyRecord {
  const department = refId(doc.department)
  const reportsTo = refId(doc.reportsTo)
  return {
    id: doc._id,
    type: 'entity',
    fields: compact({
      name: doc.name,
      title: doc.title,
      kind: doc.entityType,
      capabilities: refIds(doc.capabilities, `${doc._id}.capabilities`),
      permissions: refIds(doc.permissions, `${doc._id}.permissions`),
      constraints: refIds(doc.constraints, `${doc._id}.constraints`),
      ...(reportsTo === undefined ? {} : { reportsTo }),
      departments: department === undefined ? [] : [department],
      availability: doc.availability,
      riskProfile: doc.riskProfile,
      costProfile: doc.costProfile,
    }),
  }
}

function mapDepartment(doc: LegacyDoc, organizationId: string | undefined): NewOntologyRecord {
  const parentDepartment = refId(doc.parentDepartment)
  return {
    id: doc._id,
    type: 'department',
    fields: compact({
      name: doc.name,
      purpose: doc.purpose,
      ...(parentDepartment === undefined ? {} : { parentDepartment }),
      leader: refId(doc.leader),
      members: refIds(doc.members, `${doc._id}.members`),
      capabilities: refIds(doc.capabilities, `${doc._id}.capabilities`),
      objectives: refIds(doc.objectives, `${doc._id}.objectives`),
      organization: typeof doc.companyId === 'string' ? doc.companyId : organizationId,
    }),
  }
}

function mapObjective(doc: LegacyDoc, organizationId: string | undefined): NewOntologyRecord {
  return {
    id: doc._id,
    type: 'objective',
    fields: compact({
      title: doc.name,
      description: doc.description,
      owner: refId(doc.owner),
      priority: doc.priority,
      deadline: doc.deadline,
      constraints: doc.constraints ?? [],
      successMetrics: doc.successMetrics ?? [],
      budget: doc.budget,
      status: doc.status,
      organization: organizationId,
    }),
  }
}

function normalizeGuardCondition(value: unknown, where: string): Record<string, unknown> {
  const condition = objectOf(value)
  if (condition === undefined) fail(`${where} must be an object`)
  const { fact, op, value: directValue, valueString, valueNumber, valueBoolean, valueList } = condition
  const result: Record<string, unknown> = { fact, op }
  if (directValue !== undefined) result.value = directValue
  else if (valueString !== undefined) result.value = valueString
  else if (valueNumber !== undefined) result.value = valueNumber
  else if (valueBoolean !== undefined) result.value = valueBoolean
  else if (valueList !== undefined) result.value = valueList
  return result
}

function normalizeTransition(value: unknown, where: string): Record<string, unknown> {
  const transition = objectOf(value)
  if (transition === undefined) fail(`${where} must be an object`)
  const result: Record<string, unknown> = {}
  for (const key of ['id', 'label', 'from', 'to', 'automatic', 'requiresHumanApproval']) {
    if (transition[key] !== undefined) result[key] = transition[key]
  }
  const guard: Record<string, unknown> = {}
  if (Array.isArray(transition.guardAll) && transition.guardAll.length > 0) {
    guard.all = transition.guardAll.map((entry, index) => normalizeGuardCondition(entry, `${where}.guardAll[${index}]`))
  }
  if (Array.isArray(transition.guardAny) && transition.guardAny.length > 0) {
    guard.any = transition.guardAny.map((entry, index) => normalizeGuardCondition(entry, `${where}.guardAny[${index}]`))
  }
  const legacyGuard = objectOf(transition.guard)
  if (Object.keys(guard).length === 0 && legacyGuard !== undefined) {
    if (Array.isArray(legacyGuard.all) && legacyGuard.all.length > 0) {
      guard.all = legacyGuard.all.map((entry, index) => normalizeGuardCondition(entry, `${where}.guard.all[${index}]`))
    }
    if (Array.isArray(legacyGuard.any) && legacyGuard.any.length > 0) {
      guard.any = legacyGuard.any.map((entry, index) => normalizeGuardCondition(entry, `${where}.guard.any[${index}]`))
    }
  }
  if (Object.keys(guard).length > 0) result.guard = guard
  return result
}

function mapWorkflow(doc: LegacyDoc): NewOntologyRecord {
  const states = Array.isArray(doc.states) ? doc.states : []
  const transitions = Array.isArray(doc.transitions)
    ? doc.transitions.map((transition, index) => normalizeTransition(transition, `${doc._id}.transitions[${index}]`))
    : []
  const definition = {
    id: doc._id,
    name: doc.name,
    version: doc.version,
    initialState: doc.initialState,
    states,
    transitions,
  }
  return {
    id: doc._id,
    type: 'workflow',
    fields: compact({
      name: doc.name,
      trigger: doc.trigger,
      status: 'published',
      definition,
      requiredCapabilities: refIds(doc.requiredCapabilities, `${doc._id}.requiredCapabilities`),
      approvalRequirements: refIds(doc.approvalRequirements, `${doc._id}.approvalRequirements`),
      failureHandlers: doc.failureHandlers ?? [],
      rollbackProcedure: doc.rollbackProcedure ?? '',
    }),
  }
}

function mapEvidence(doc: LegacyDoc): NewOntologyRecord {
  return {
    id: doc._id,
    type: 'evidence',
    fields: compact({
      title: doc.title,
      kind: doc.type === 'metric' ? 'measurement' : 'document',
      source: doc.source,
      claim: doc.claim,
      confidence: doc.confidence,
      observedAt: doc.effectiveDate,
      content: compact({ claim: doc.claim, source: doc.source, confidence: doc.confidence }),
      entities: refIds(doc.relatedEntities, `${doc._id}.relatedEntities`),
      objectives: refIds(doc.supports, `${doc._id}.supports`),
      contradicts: refIds(doc.contradicts, `${doc._id}.contradicts`),
    }),
  }
}

function classifyReference(id: string, docsById: Map<string, LegacyDoc>): 'entity' | 'capability' | 'policy' | undefined {
  const type = docsById.get(id)?._type
  if (type === 'entity') return 'entity'
  if (type === 'capability') return 'capability'
  if (type === 'policy') return 'policy'
  if (id.startsWith('entity-')) return 'entity'
  if (id.startsWith('cap-')) return 'capability'
  if (id.startsWith('policy-')) return 'policy'
  return undefined
}

function mapDecision(doc: LegacyDoc, docsById: Map<string, LegacyDoc>, organizationId: string | undefined): NewOntologyRecord {
  const contextIds = refIds(doc.context, `${doc._id}.context`)
  const contextEntityIds = contextIds.filter((id) => classifyReference(id, docsById) === 'entity')
  const contextCapabilityIds = contextIds.filter((id) => classifyReference(id, docsById) === 'capability')
  const contextPolicyIds = contextIds.filter((id) => classifyReference(id, docsById) === 'policy')
  const candidateActions = (Array.isArray(doc.candidateActions) ? doc.candidateActions : []).map((value, index) => {
    const action = objectOf(value)
    if (action === undefined) fail(`${doc._id}.candidateActions[${index}] must be an object`)
    return compact({
      description: action.description,
      actorId: refId(action.actor),
      capabilityId: refId(action.capability),
    })
  })
  const firstAction = candidateActions[0]
  const actorId =
    (typeof doc.proposedBy === 'string' && doc.proposedBy.trim() !== '' ? doc.proposedBy : undefined) ??
    (typeof firstAction?.actorId === 'string' ? firstAction.actorId : undefined) ??
    organizationId
  const capabilityId =
    (typeof firstAction?.capabilityId === 'string' ? firstAction.capabilityId : undefined) ??
    contextCapabilityIds[0]
  const evidenceIds = refIds(doc.evidence, `${doc._id}.evidence`)
  const policyChecks = (Array.isArray(doc.policyChecks) ? doc.policyChecks : []).map((value, index) => {
    const check = objectOf(value)
    if (check === undefined) fail(`${doc._id}.policyChecks[${index}] must be an object`)
    return {
      policyId: requireRefId(check.policy, `${doc._id}.policyChecks[${index}].policy`),
      result: check.result,
      reason: check.reason,
    }
  })
  const approvedBy = doc.approvedBy === null || doc.approvedBy === undefined ? undefined : refId(doc.approvedBy)
  const rollbackOf = doc.rollbackOf === null || doc.rollbackOf === undefined ? undefined : refId(doc.rollbackOf)
  const fields = compact({
    title: doc.question,
    description: doc.reasoningSummary,
    status: doc.status,
    kind: typeof doc.kind === 'string' ? doc.kind : 'plan',
    proposedBy: actorId,
    submittedBy: actorId,
    selectedAction: doc.selectedAction,
    riskLevel: doc.riskLevel,
    requiredApproval: doc.requiredApproval,
    proposal: compact({
      actorId,
      ...(capabilityId === undefined ? {} : { capabilityId }),
      policyIds: contextPolicyIds,
      evidenceIds,
    }),
    contextEntityIds,
    contextCapabilityIds,
    policyIds: contextPolicyIds,
    evidenceIds,
    constraints: doc.constraints ?? [],
    policyChecks,
    candidateActions,
    ...(approvedBy === undefined ? {} : { approvedBy }),
    ...(doc.executedAt === undefined || doc.executedAt === null ? {} : { executedAt: doc.executedAt }),
    ...(rollbackOf === undefined ? {} : { rollbackOf }),
    ...(objectOf(doc.approvalRecord) === undefined ? {} : { approvalRecord: doc.approvalRecord }),
    ...(objectOf(doc.executionAudit) === undefined ? {} : { executionAudit: doc.executionAudit }),
    ...(Array.isArray(doc.audit) ? { audit: doc.audit } : {}),
    proposedAt: doc.createdAt,
    createdAt: doc.createdAt,
  })
  return { id: doc._id, type: 'decision', fields }
}

function decisionArtifacts(records: Array<{ id: string; fields: Record<string, unknown> }>): Array<{ domain: string; rows: Row[] }> {
  const snapshots: Row[] = []
  const approvals: Row[] = []
  const audit: Row[] = []
  const rollbacks: Row[] = []

  for (const record of records) {
    const fields = record.fields
    const checks = Array.isArray(fields.policyChecks)
      ? fields.policyChecks
      : Array.isArray(fields.policySnapshot)
        ? fields.policySnapshot
        : []
    checks.forEach((check, index) => {
      snapshots.push({
        id: `${record.id}#policy-${index}`,
        content: { decisionId: record.id, ...(objectOf(check) ?? { value: check }) },
      })
    })

    const approval = objectOf(fields.approvalRecord)
    if (approval !== undefined) approvals.push({ id: record.id, content: { decisionId: record.id, ...approval } })
    else if (typeof fields.approvedBy === 'string') {
      approvals.push({
        id: record.id,
        content: { decisionId: record.id, approvedBy: fields.approvedBy, approvedAt: fields.approvedAt ?? null },
      })
    }

    if (Array.isArray(fields.audit)) {
      fields.audit.forEach((entry, index) => {
        audit.push({
          id: `${record.id}#audit-${index}`,
          content: { decisionId: record.id, ...(objectOf(entry) ?? { value: entry }) },
        })
      })
    }

    const snapshot = objectOf(fields.policySnapshot)
    if (!Array.isArray(fields.policyChecks) && !Array.isArray(fields.policySnapshot) && snapshot !== undefined) {
      snapshots.push({ id: `${record.id}#policy`, content: { decisionId: record.id, ...snapshot } })
    }

    if (fields.kind === 'rollback' && typeof fields.rollbackOf === 'string') {
      rollbacks.push({
        id: record.id,
        content: {
          decisionId: record.id,
          rollbackOf: fields.rollbackOf,
          status: fields.status,
          description: fields.description,
          deviation: fields.deviation,
        },
      })
    } else {
      const rollback = objectOf(fields.rollback)
      if (rollback !== undefined) rollbacks.push({ id: record.id, content: { decisionId: record.id, ...rollback } })
      else if (typeof fields.rollbackDecisionId === 'string') {
        rollbacks.push({ id: record.id, content: { decisionId: record.id, rollbackDecisionId: fields.rollbackDecisionId } })
      }
    }
  }

  return [
    { domain: 'decision.policy-snapshots', rows: snapshots },
    { domain: 'decision.approvals', rows: approvals },
    { domain: 'decision.audit', rows: audit },
    { domain: 'decision.rollbacks', rows: rollbacks },
  ]
}

function mapProcessDefinitionDoc(doc: LegacyDoc): { definition: DecisionProcessDefinition; expectedFields: Record<string, unknown> } {
  if (!doc._id.startsWith('process-')) fail(`${doc._id} is a decision process but its id does not start with process-`)
  const states = Array.isArray(doc.states) ? doc.states.map((state) => requiredText(state, `${doc._id}.states`)) : fail(`${doc._id}.states must be a list`)
  const transitions = (Array.isArray(doc.transitions) ? doc.transitions : []).map((value, index) => {
    const transition = objectOf(value)
    if (transition === undefined) fail(`${doc._id}.transitions[${index}] must be an object`)
    return {
      id: requiredText(transition.id, `${doc._id}.transitions[${index}].id`),
      from: requiredText(transition.from, `${doc._id}.transitions[${index}].from`),
      to: requiredText(transition.to, `${doc._id}.transitions[${index}].to`),
      actor: requiredText(transition.actor, `${doc._id}.transitions[${index}].actor`) as 'human' | 'system',
    }
  })
  if (transitions.some((transition) => transition.actor !== 'human' && transition.actor !== 'system')) {
    fail(`${doc._id} has a transition with an unknown actor`)
  }
  const definition: DecisionProcessDefinition = {
    id: doc._id.slice('process-'.length),
    name: requiredText(doc.name, `${doc._id}.name`),
    version: typeof doc.version === 'number' && Number.isInteger(doc.version) ? doc.version : fail(`${doc._id}.version must be an integer`),
    states,
    transitions,
  }
  const expectedFields = {
    kind: 'decision-process',
    name: definition.name,
    version: definition.version,
    states: [...definition.states],
    transitions: definition.transitions.map((transition) => ({ ...transition })),
  }
  return { definition, expectedFields }
}

function mapShadowDoc(doc: LegacyDoc): { id: string; expectedContent: Record<string, unknown>; sourceInput: Record<string, unknown>; overlay: Record<string, unknown> } {
  const kernel = {
    recommendation: requiredText(doc.kernelRecommendation, `${doc._id}.kernelRecommendation`),
    riskLevel: typeof doc.kernelRiskLevel === 'number' ? doc.kernelRiskLevel : fail(`${doc._id}.kernelRiskLevel must be a number`),
  }
  const predictionValue = objectOf(doc.prediction)
  const prediction = predictionValue === undefined
    ? undefined
    : {
        accept: typeof predictionValue.accept === 'number' ? predictionValue.accept : fail(`${doc._id}.prediction.accept must be a number`),
        observations: typeof predictionValue.observations === 'number' ? predictionValue.observations : fail(`${doc._id}.prediction.observations must be a number`),
        model: requiredText(predictionValue.model, `${doc._id}.prediction.model`),
      }
  let features: Record<string, number> | undefined
  if (typeof doc.featuresJson === 'string') {
    let parsed: unknown
    try {
      parsed = JSON.parse(doc.featuresJson)
    } catch (error) {
      fail(`${doc._id}.featuresJson is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    const object = objectOf(parsed)
    if (object === undefined || Object.values(object).some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
      fail(`${doc._id}.featuresJson must be an object of finite numbers`)
    }
    features = object as Record<string, number>
  } else if (objectOf(doc.features) !== undefined) {
    features = objectOf(doc.features) as Record<string, number>
  }
  const verdict = objectOf(doc.verdict)
  const outcome = objectOf(doc.outcome)
  const verdictValue = typeof verdict?.value === 'string' ? verdict.value : null
  const outcomeValue = typeof outcome?.value === 'string' ? outcome.value : null
  const note = typeof verdict?.note === 'string' ? verdict.note : typeof outcome?.note === 'string' ? outcome.note : null
  const expectedContent: Record<string, unknown> = {
    intentId: doc.intentId ?? 'manual',
    department: doc.department,
    description: doc.description,
    proposedAt: doc.proposedAt,
    kernel,
    source: 'human',
    executed: false,
    verdict: verdictValue,
    outcome: outcomeValue,
    note,
  }
  if (prediction !== undefined) expectedContent.prediction = prediction
  if (features !== undefined) expectedContent.features = features
  const sourceInput = compact({
    intentId: doc.intentId ?? 'manual',
    department: doc.department,
    description: doc.description,
    proposedAt: doc.proposedAt,
    kernel,
    ...(prediction === undefined ? {} : { prediction }),
    ...(features === undefined ? {} : { features }),
  })
  const overlay = compact({
    ...(verdictValue === null ? {} : { verdict: verdictValue }),
    ...(outcomeValue === null ? {} : { outcome: outcomeValue }),
    ...(note === null ? {} : { note }),
  })
  return { id: doc._id, expectedContent, sourceInput, overlay }
}

function reviewDecisionRefs(value: unknown, docsById: Map<string, LegacyDoc>, where: string): Array<Record<string, unknown>> {
  return refIds(value, where).map((id) => {
    const target = docsById.get(id)
    const title =
      typeof target?.selectedAction === 'string' && target.selectedAction.trim() !== ''
        ? target.selectedAction
        : typeof target?.question === 'string' && target.question.trim() !== ''
          ? target.question
          : 'Untitled decision'
    return {
      id,
      title,
      status: typeof target?.status === 'string' ? target.status : 'awaiting-approval',
      riskLevel: typeof target?.riskLevel === 'number' ? target.riskLevel : null,
      createdAt: typeof target?.createdAt === 'string' ? target.createdAt : null,
    }
  })
}

function reviewCommitmentRefs(value: unknown, docsById: Map<string, LegacyDoc>, where: string): Array<Record<string, unknown>> {
  return refIds(value, where).map((id) => {
    const target = docsById.get(id)
    const counterpartyId = refId(target?.counterparty)
    const contact = counterpartyId === undefined ? undefined : docsById.get(counterpartyId)
    return {
      id,
      title: typeof target?.title === 'string' ? target.title : 'Untitled commitment',
      direction: target?.direction === 'they-owe' ? 'they-owe' : 'i-owe',
      dueAt: typeof target?.dueAt === 'string' ? target.dueAt : null,
      checkBackAt: typeof target?.checkBackAt === 'string' ? target.checkBackAt : null,
      counterpartyName: typeof contact?.name === 'string' ? contact.name : null,
      context: typeof target?.context === 'string' ? target.context : null,
      createdAt: typeof target?.createdAt === 'string' ? target.createdAt : null,
    }
  })
}

function mapC1Doc(doc: LegacyDoc, docsById: Map<string, LegacyDoc>): { domain: string; repository: string; table: string; id: string; fields: Record<string, unknown> } {
  switch (doc._type) {
    case 'contact':
      return {
        domain: 'content.records.contacts',
        repository: 'ContactRepository',
        table: 'qs_contacts',
        id: doc._id,
        fields: compact({
          name: doc.name,
          kind: doc.kind,
          email: doc.email,
          notes: doc.notes,
          checkBackCadence: doc.checkBackCadence,
          lastInteractionAt: doc.lastInteractionAt,
          status: doc.status,
          externalSync: doc.externalSync,
          deletedAt: doc.deletedAt,
          deletedBy: doc.deletedBy,
          deletionEvidence: doc.deletionEvidence,
          restoredAt: doc.restoredAt,
          restoredBy: doc.restoredBy,
          restorationEvidence: doc.restorationEvidence,
        }),
      }
    case 'commitment':
      return {
        domain: 'content.records.commitments',
        repository: 'CommitmentRepository',
        table: 'qs_commitments',
        id: doc._id,
        fields: compact({
          title: doc.title,
          direction: doc.direction,
          counterpartyId: refId(doc.counterparty),
          dueAt: doc.dueAt,
          checkBackAt: doc.checkBackAt,
          status: doc.status,
          deferredUntil: doc.deferredUntil,
          context: doc.context,
          linkedDecisionId: refId(doc.linkedDecision),
          createdBy: doc.createdBy,
          createdAt: doc.createdAt,
          processHistory: doc.processHistory,
        }),
      }
    case 'scheduledItem':
      return {
        domain: 'content.records.scheduled-items',
        repository: 'ScheduledItemRepository',
        table: 'qs_scheduled_items',
        id: doc._id,
        fields: compact({
          title: doc.title,
          kind: doc.kind,
          startsAt: doc.startsAt,
          endsAt: doc.endsAt,
          allDay: doc.allDay,
          recurrence: doc.recurrence,
          linkedCommitmentId: refId(doc.linkedCommitment),
          linkedDecisionId: refId(doc.linkedDecision),
          linkedContactId: refId(doc.linkedContact),
          notes: doc.notes,
          status: doc.status,
          createdBy: doc.createdBy,
          createdAt: doc.createdAt,
          externalSync: doc.externalSync,
        }),
      }
    case 'review':
      return {
        domain: 'content.records.reviews',
        repository: 'OperatorReviewRepository',
        table: 'qs_reviews',
        id: doc._id,
        fields: compact({
          title: doc.title,
          cadence: doc.cadence,
          periodStart: doc.periodStart,
          periodEnd: doc.periodEnd,
          summary: doc.summary,
          highlights: doc.highlights ?? [],
          metrics: doc.metrics ?? {},
          decisions: reviewDecisionRefs(doc.decisions, docsById, `${doc._id}.decisions`),
          commitments: reviewCommitmentRefs(doc.commitments, docsById, `${doc._id}.commitments`),
          generatedAt: doc.generatedAt,
          generatedBy: doc.generatedBy,
        }),
      }
    case 'metric':
      return {
        domain: 'content.records.metrics',
        repository: 'MetricRepository',
        table: 'qs_metrics',
        id: doc._id,
        fields: compact({
          name: doc.name,
          value: doc.value,
          unit: doc.unit,
          baseline: doc.baseline,
          direction: doc.direction,
          objectiveId: refId(doc.objective),
          relatedDecisionId: refId(doc.relatedDecision),
          updatedAt: doc.updatedAt,
          faultInjection: doc.faultInjection,
        }),
      }
    case 'contentReview':
      return {
        domain: 'content.records.content-reviews',
        repository: 'ContentReviewRepository',
        table: 'qs_content_reviews',
        id: doc._id,
        fields: compact({
          runId: doc.runId,
          reviewId: doc.reviewId,
          kind: doc.kind,
          contentDigest: doc.contentDigest,
          text: doc.text,
          verdict: doc.verdict,
          components: doc.components ?? [],
          reviewer: doc.reviewer,
          reviewerKind: doc.reviewerKind,
          reviewedAt: doc.reviewedAt,
          note: doc.note,
          experimentId: doc.experimentId,
          channel: doc.channel,
        }),
      }
    default:
      fail(`unsupported legacy Sanity document type "${doc._type}" on ${doc._id}`)
  }
}

interface PlannedOntologyRecord {
  domain: string
  record: NewOntologyRecord
}

interface PlannedC1Group extends C1Descriptor {
  records: Array<{ id: string; fields: Record<string, unknown> }>
}

interface Plan {
  ontologyRecords: PlannedOntologyRecord[]
  processDefinitions: Array<{ definition: DecisionProcessDefinition; expectedFields: Record<string, unknown> }>
  c1Groups: PlannedC1Group[]
  shadows: Array<{ id: string; expectedContent: Record<string, unknown>; sourceInput: Record<string, unknown>; overlay: Record<string, unknown> }>
  expectedDomains: Array<{ domain: string; rows: Row[] }>
}

function planRehearsal(docs: LegacyDoc[]): Plan {
  const docsById = new Map(docs.map((doc) => [doc._id, doc]))
  const organization = docs.find((doc) => doc._type === 'organization')
  const organizationId = organization?._id
  const ontologyRecords: PlannedOntologyRecord[] = []
  const processDefinitions: Plan['processDefinitions'] = []
  const shadows: Plan['shadows'] = []
  const decisions: Array<{ id: string; fields: Record<string, unknown> }> = []
  const rowsByDomain = new Map<string, Row[]>()
  const c1ByDomain = new Map<string, PlannedC1Group>()

  const addDomainRow = (domain: string, row: Row): void => {
    const rows = rowsByDomain.get(domain)
    if (rows === undefined) rowsByDomain.set(domain, [row])
    else rows.push(row)
  }
  const addOntology = (domain: string, record: NewOntologyRecord): void => {
    ontologyRecords.push({ domain, record })
    addDomainRow(domain, { id: record.id, content: record.fields })
  }
  const c1Descriptor = (domain: string): PlannedC1Group => {
    const descriptor = C1_DESCRIPTORS.find((entry) => entry.domain === domain)
    if (descriptor === undefined) fail(`the C1 domain ${domain} has no descriptor`)
    let group = c1ByDomain.get(domain)
    if (group === undefined) {
      group = { ...descriptor, records: [] }
      c1ByDomain.set(domain, group)
    }
    return group
  }

  for (const doc of docs) {
    if (ASSET_DOCUMENT_TYPES.has(doc._type)) continue
    switch (doc._type) {
      case 'organization':
        addOntology('content.seed.organization', mapOrganization(doc))
        break
      case 'capability':
        addOntology('content.seed.capabilities', mapCapability(doc))
        break
      case 'policy':
        addOntology('content.seed.policies', mapPolicy(doc))
        break
      case 'entity':
        addOntology('entities', mapEntity(doc))
        break
      case 'department':
        addOntology('content.seed.departments', mapDepartment(doc, organizationId))
        break
      case 'objective':
        addOntology('content.seed.objectives', mapObjective(doc, organizationId))
        break
      case 'evidence':
        addOntology('content.seed.evidence', mapEvidence(doc))
        break
      case 'decision': {
        const record = mapDecision(doc, docsById, organizationId)
        addOntology('decisions', record)
        decisions.push({ id: record.id, fields: record.fields })
        break
      }
      case 'workflow':
        if (doc.kind === 'decision-process') {
          const planned = mapProcessDefinitionDoc(doc)
          processDefinitions.push(planned)
          addDomainRow('decision.process-definitions', { id: `process-${planned.definition.id}`, content: planned.expectedFields })
        } else {
          addOntology('content.seed.workflows', mapWorkflow(doc))
        }
        break
      case 'shadowRecommendation':
        shadows.push(mapShadowDoc(doc))
        break
      case 'contact':
      case 'commitment':
      case 'scheduledItem':
      case 'review':
      case 'metric':
      case 'contentReview': {
        const mapped = mapC1Doc(doc, docsById)
        const group = c1Descriptor(mapped.domain)
        if (group.repository !== mapped.repository || group.table !== mapped.table) {
          fail(`${doc._id} maps to ${mapped.repository}/${mapped.table}, not ${group.repository}/${group.table}`)
        }
        group.records.push({ id: mapped.id, fields: mapped.fields })
        addDomainRow(mapped.domain, { id: mapped.id, content: mapped.fields })
        break
      }
      default:
        fail(`unsupported legacy Sanity document type "${doc._type}" on ${doc._id}`)
    }
  }

  for (const artifact of decisionArtifacts(decisions)) {
    rowsByDomain.set(artifact.domain, artifact.rows)
  }
  rowsByDomain.set(
    'host.shadow',
    [...shadows]
      .sort((left, right) => byId(left.id, right.id))
      .map((shadow) => ({ id: shadow.id, content: shadow.expectedContent })),
  )

  for (const domain of DOMAIN_ORDER) {
    if (!rowsByDomain.has(domain)) rowsByDomain.set(domain, [])
  }
  const expectedDomains = DOMAIN_ORDER.map((domain) => ({ domain, rows: rowsByDomain.get(domain) ?? [] }))
  return {
    ontologyRecords,
    processDefinitions,
    c1Groups: C1_DESCRIPTORS.map((descriptor) => c1ByDomain.get(descriptor.domain) ?? { ...descriptor, records: [] }),
    shadows,
    expectedDomains,
  }
}

function shadowContent(record: Record<string, unknown>): Record<string, unknown> {
  const projection: Record<string, unknown> = {
    intentId: record.intentId,
    department: record.department,
    description: record.description,
    proposedAt: record.proposedAt,
    kernel: record.kernel,
    source: record.source,
    executed: record.executed,
    verdict: record.verdict ?? null,
    outcome: record.outcome ?? null,
    note: record.note ?? null,
  }
  if (record.prediction !== undefined) projection.prediction = record.prediction
  if (record.features !== undefined) projection.features = record.features
  return projection
}

async function importPlan(root: string, tenant: string, plan: Plan): Promise<WriteRun> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId: tenant, principalId: ACTOR }
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }

  for (const planned of plan.ontologyRecords) {
    const record = planned.record
    const existing = await repository.get(scope, record.type, record.id)
    if (existing !== undefined) {
      if (digest(existing.fields) === digest(record.fields)) run.unchanged += 1
      else run.drifted += 1
      continue
    }
    await repository.put(scope, record)
    run.written += 1
  }

  const lifecycle = new DecisionLifecycle({
    repository,
    authorize: () => {
      throw new Error('the legacy rehearsal writes the process definition only')
    },
  })
  for (const planned of plan.processDefinitions) {
    const storedId = `process-${planned.definition.id}`
    const existing = await repository.get(scope, 'workflow', storedId)
    if (existing !== undefined) {
      if (digest(existing.fields) === digest(planned.expectedFields)) run.unchanged += 1
      else run.drifted += 1
      continue
    }
    await lifecycle.defineProcess(scope, planned.definition)
    run.written += 1
  }

  const repositories: RepositoryMap = createRepositories(new CmsFileStore({ root }))
  for (const group of plan.c1Groups) {
    const repositoryForGroup = repositories[group.repository]
    if (repositoryForGroup === undefined) fail(`the C1 catalog has no ${group.repository}`)
    for (const record of group.records) {
      let existing: Record<string, unknown> | undefined
      try {
        existing = (await repositoryForGroup.get(tenant, record.id)) as unknown as Record<string, unknown>
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error
      }
      if (existing !== undefined) {
        if (digest(businessContent(existing)) === digest(record.fields)) run.unchanged += 1
        else run.drifted += 1
        continue
      }
      repositoryForGroup.createSync(tenant, record.fields, { actorId: ACTOR, id: record.id })
      run.written += 1
    }
  }

  const shadowStore = createHostShadowStore(path.join(root, 'host-shadow'))
  const existingShadows = await shadowStore.list(tenant)
  for (const shadow of plan.shadows) {
    const existing = existingShadows.find((row) => row.id === shadow.id)
    if (existing !== undefined) {
      if (digest(shadowContent(existing as unknown as Record<string, unknown>)) === digest(shadow.expectedContent)) run.unchanged += 1
      else run.drifted += 1
      continue
    }
    const created = await shadowStore.create(tenant, shadow.sourceInput, ACTOR, shadow.id)
    if (Object.keys(shadow.overlay).length > 0) {
      await shadowStore.updateOverlay(
        tenant,
        shadow.id,
        { expectedRevision: created.revision, ...shadow.overlay },
        ACTOR,
      )
    }
    run.written += 1
  }

  return run
}

async function readNative(root: string, tenant: string): Promise<Array<{ domain: string; rows: Row[] }>> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId: tenant, principalId: ACTOR }
  const byType = async (type: OntologyType): Promise<Row[]> =>
    (await repository.list(scope, type)).map((record) => ({ id: record.id, content: record.fields }))
  const decisions = await repository.list(scope, 'decision')
  const decisionRows: Row[] = decisions.map((record) => ({ id: record.id, content: record.fields }))
  const workflowRows = await repository.list(scope, 'workflow')
  const rowsByDomain = new Map<string, Row[]>()

  rowsByDomain.set('decisions', decisionRows)
  for (const artifact of decisionArtifacts(decisions.map((record) => ({ id: record.id, fields: record.fields })))) {
    rowsByDomain.set(artifact.domain, artifact.rows)
  }
  rowsByDomain.set('entities', await byType('entity'))
  rowsByDomain.set('content.seed.organization', await byType('organization'))
  rowsByDomain.set('content.seed.capabilities', await byType('capability'))
  rowsByDomain.set('content.seed.policies', await byType('policy'))
  rowsByDomain.set('content.seed.departments', await byType('department'))
  rowsByDomain.set('content.seed.objectives', await byType('objective'))
  rowsByDomain.set(
    'content.seed.workflows',
    workflowRows
      .filter((record) => record.fields.kind !== 'decision-process')
      .map((record) => ({ id: record.id, content: record.fields })),
  )
  rowsByDomain.set('content.seed.evidence', await byType('evidence'))
  rowsByDomain.set(
    'decision.process-definitions',
    workflowRows
      .filter((record) => record.fields.kind === 'decision-process')
      .map((record) => ({ id: record.id, content: record.fields })),
  )

  const repositories = createRepositories(new CmsFileStore({ root }))
  for (const descriptor of C1_DESCRIPTORS) {
    const c1Repository = repositories[descriptor.repository]
    if (c1Repository === undefined) fail(`the C1 catalog has no ${descriptor.repository}`)
    const page = await c1Repository.list(tenant, { limit: 100 })
    rowsByDomain.set(
      descriptor.domain,
      page.items.map((row) => ({
        id: String(row.id),
        content: businessContent(row as unknown as Record<string, unknown>),
      })),
    )
  }

  const shadowStore = createHostShadowStore(path.join(root, 'host-shadow'))
  rowsByDomain.set(
    'host.shadow',
    (await shadowStore.list(tenant)).map((row) => ({
      id: String(row.id),
      content: shadowContent(row as unknown as Record<string, unknown>),
    })),
  )

  return DOMAIN_ORDER.map((domain) => ({ domain, rows: rowsByDomain.get(domain) ?? [] }))
}

function assetRefsIn(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const entry of value) assetRefsIn(entry, found)
    return found
  }
  const object = objectOf(value)
  if (object !== undefined) {
    if (typeof object._ref === 'string' && ASSET_REF_PATTERN.test(object._ref)) found.push(object._ref)
    for (const entry of Object.values(object)) assetRefsIn(entry, found)
  }
  return found
}

function checkProductionCases(
  contentDocs: LegacyDoc[],
  expectedDomains: Array<{ domain: string; rows: Row[] }>,
  nativeDomains: Array<{ domain: string; rows: Row[] }>,
  problems: string[],
): {
  draftCount: number
  storedDrafts: number
  pairedDrafts: number
  sourceAssetRefs: number
  retainedAssetRefs: number
  evidenceCount: number
  preservedEvidenceCount: number
} {
  const expectedIds = new Set(expectedDomains.flatMap((entry) => entry.rows.map((row) => row.id)))
  const nativeIds = new Set(nativeDomains.flatMap((entry) => entry.rows.map((row) => row.id)))
  const draftDocs = contentDocs.filter((doc) => doc._id.startsWith('drafts.'))
  let storedDrafts = 0
  let pairedDrafts = 0
  for (const draft of draftDocs) {
    if (!expectedIds.has(draft._id)) problems.push(`draft ${draft._id} has no expected native record`)
    if (!nativeIds.has(draft._id)) {
      problems.push(`draft ${draft._id} is missing from the native store`)
      continue
    }
    storedDrafts += 1
    const baseId = draft._id.slice('drafts.'.length)
    if (contentDocs.some((doc) => doc._id === baseId)) {
      if (nativeIds.has(baseId)) pairedDrafts += 1
      else problems.push(`published record ${baseId} is missing beside draft ${draft._id}`)
    }
  }

  const sourceAssetRefs = contentDocs.reduce((sum, doc) => sum + assetRefsIn(doc).length, 0)
  const expectedAssetRefs = expectedDomains.reduce(
    (sum, entry) => sum + entry.rows.reduce((count, row) => count + assetRefsIn(row.content).length, 0),
    0,
  )
  const nativeAssetRefs = nativeDomains.reduce(
    (sum, entry) => sum + entry.rows.reduce((count, row) => count + assetRefsIn(row.content).length, 0),
    0,
  )
  if (expectedAssetRefs > 0) problems.push(`${expectedAssetRefs} raw asset reference(s) would be written into native fields`)
  if (nativeAssetRefs > 0) problems.push(`${nativeAssetRefs} raw asset reference(s) remain in native fields`)

  const evidenceDocs = contentDocs.filter((doc) =>
    LIFECYCLE_EVIDENCE_FIELDS.some((field) => doc[field] !== undefined),
  )
  const expectedById = new Map(expectedDomains.flatMap((entry) => entry.rows.map((row) => [row.id, row.content])))
  let preservedEvidenceCount = 0
  for (const doc of evidenceDocs) {
    const content = objectOf(expectedById.get(doc._id))
    if (content === undefined) {
      problems.push(`lifecycle evidence record ${doc._id} has no expected native fields`)
      continue
    }
    let preserved = true
    for (const field of LIFECYCLE_EVIDENCE_FIELDS) {
      if (doc[field] === undefined) continue
      if (digest(doc[field]) !== digest(content[field])) {
        preserved = false
        problems.push(`lifecycle evidence field ${doc._id}.${field} was not preserved`)
      }
    }
    if (preserved) preservedEvidenceCount += 1
  }

  return {
    draftCount: draftDocs.length,
    storedDrafts,
    pairedDrafts,
    sourceAssetRefs,
    retainedAssetRefs: expectedAssetRefs + nativeAssetRefs,
    evidenceCount: evidenceDocs.length,
    preservedEvidenceCount,
  }
}

interface Options {
  root: string
  source: string
  tenant: string
}

function parseOptions(argv: string[]): Options {
  const options: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    if (key === 'apply' || key === 'write') continue
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`missing value for --${key}`)
    options[key] = value
    index += 1
  }
  if (options.root === undefined || options.root.trim() === '') fail('the legacy rehearsal needs --root <dir>')
  const source = options.source === undefined ? DEFAULT_SOURCE : path.resolve(options.source)
  return {
    root: path.resolve(options.root),
    source,
    tenant: options.tenant ?? DEFAULT_TENANT,
  }
}

async function main(): Promise<number> {
  const legacySelector = legacySanitySelection(process.env)
  if (legacySelector !== null) {
    fail(`${legacySelector}=sanity is retired; the legacy migration rehearsal uses native storage only.`)
  }
  const options = parseOptions(process.argv.slice(2))
  const docs = loadLegacyExport(options.source)
  const contentDocs = docs.filter((doc) => !ASSET_DOCUMENT_TYPES.has(doc._type))
  const excludedAssetDocuments = docs.length - contentDocs.length
  const plan = planRehearsal(contentDocs)
  const run = await importPlan(options.root, options.tenant, plan)
  const nativeDomains = await readNative(options.root, options.tenant)
  const expectedResults = plan.expectedDomains.map((entry) => resultOf(entry.domain, entry.rows))
  const nativeResults = nativeDomains.map((entry) => resultOf(entry.domain, entry.rows))
  const problems: string[] = []
  const production = checkProductionCases(contentDocs, plan.expectedDomains, nativeDomains, problems)

  console.log(`legacy export: ${options.source}`)
  console.log(`source records: ${contentDocs.length} documents in ${expectedResults.length} domains`)
  console.log(`asset documents excluded: ${excludedAssetDocuments}`)
  console.log(
    `production cases: ${production.draftCount} drafts (${production.storedDrafts} stored separately, ${production.pairedDrafts} published pairs), ` +
      `${production.sourceAssetRefs} asset references (${production.retainedAssetRefs} retained in native fields), ` +
      `deletion/restoration evidence on ${production.evidenceCount} record(s) (${production.preservedEvidenceCount} preserved)`,
  )
  console.log(`import: ${run.written} writes, ${run.unchanged} already matched, ${run.drifted} drifted`)
  for (const [index, expected] of expectedResults.entries()) {
    const native = nativeResults[index]
    if (native === undefined || native.domain !== expected.domain) fail(`native report is missing domain ${expected.domain}`)
    const relation = expected.count === native.count && expected.digest === native.digest ? '=' : '!='
    console.log(
      `domain ${expected.domain}: legacy ${expected.count}, native ${native.count}, digest ${native.digest} ${relation} legacy ${expected.digest}`,
    )
    if (expected.count !== native.count) {
      problems.push(`${expected.domain}: legacy ${expected.count} records, native ${native.count} records`)
    }
    if (expected.digest !== native.digest) {
      problems.push(`${expected.domain}: legacy digest ${expected.digest} != native digest ${native.digest}`)
    }
    const absentFields = expected.fields.filter((field) => !native.fields.includes(field))
    if (absentFields.length > 0) {
      problems.push(`${expected.domain}: native store is missing field(s) ${absentFields.join(', ')}`)
    }
  }
  if (run.drifted > 0) problems.push(`${run.drifted} stored record(s) differ from the legacy Sanity export`)

  const totalCount = nativeResults.reduce((sum, row) => sum + row.count, 0)
  const nativeTotal = totalDigest(nativeResults)
  const expectedTotal = totalDigest(expectedResults)
  console.log(`total: ${totalCount} records, digest ${nativeTotal}`)
  const absentTotal = expectedResults.reduce(
    (sum, expected) => {
      const native = nativeResults.find((row) => row.domain === expected.domain)
      return sum + expected.fields.filter((field) => !(native?.fields ?? []).includes(field)).length
    },
    0,
  )
  console.log(absentTotal === 0 ? `absent fields: none across ${expectedResults.length} domains` : `absent fields: ${absentTotal}`)
  if (nativeTotal !== expectedTotal) problems.push(`total digest ${nativeTotal} != legacy total digest ${expectedTotal}`)

  if (problems.length > 0) {
    console.log('')
    console.log(`LEGACY SANITY REHEARSAL FAILED: ${problems.length} problem(s).`)
    for (const problem of problems) console.log(`  - ${problem}`)
    console.log('This is not a pass.')
    return 1
  }
  console.log('')
  console.log(
    `LEGACY SANITY REHEARSAL OK: ${nativeResults.length} domains, ${totalCount} records, digest ${nativeTotal}, absent fields: ${absentTotal}.`,
  )
  return 0
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    if (error instanceof RehearsalInputError) {
      console.error(`LEGACY SANITY REHEARSAL FAILED (input): ${error.message}`)
      console.error('This is not a pass.')
      process.exitCode = 2
    } else {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`LEGACY SANITY REHEARSAL FAILED (store): ${message}`)
      console.error('This is not a pass.')
      process.exitCode = 1
    }
  },
)
