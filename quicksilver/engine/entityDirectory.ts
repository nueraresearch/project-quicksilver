/**
 * The native entity directory: one validated write path and one joined read
 * path over the tenant repository.
 *
 * Entities are people, agents, robots, services, contractors and systems. The
 * module owns the allowed kinds, the relation checks and the audit entry, so a
 * route, a console store or a test cannot write a malformed or cross-tenant
 * entity by reaching the repository directly. It never authorizes anything: the
 * caller supplies the authenticated `TenantScope`.
 */
import { randomUUID } from 'node:crypto'

import { assertId, type OntologyRepository } from '../repository/index.ts'
import { isPlainObject, refuse } from '../utils/refusal.ts'
import type { NewOntologyRecord, OntologyRecord, TenantScope } from '../utils/types.ts'

export const ENTITY_KINDS = ['human', 'agent', 'robot', 'service', 'contractor', 'system'] as const

export type EntityKind = (typeof ENTITY_KINDS)[number]

export const ENTITY_KIND_SET: ReadonlySet<string> = new Set(ENTITY_KINDS)

export interface EntityInput {
  name: string
  entityType: EntityKind
  capabilities?: string[]
  permissions?: string[]
  constraints?: string[]
  reportsToId: string | null
  departmentId: string | null
  availability?: string | null
  riskProfile?: number | null
  costProfile?: string | null
}

export interface EntityDirectoryEntry {
  id: string
  name: string
  entityType: string
  availability: string | null
  riskProfile: number | null
  costProfile: string | null
  department: string | null
  reportsTo: { id: string; name: string } | null
  capabilities: Array<{ id: string; name: string }>
}

export interface EntityDirectoryPage {
  total: number
  entities: EntityDirectoryEntry[]
  truncated: boolean
}

export type EntityWriteMode = 'create' | 'update'

const LEGACY_SANITY_SELECTORS = [
  'QUICKSILVER_ENTITY_SOURCE',
  'QUICKSILVER_ENTITY_STORE',
  'QUICKSILVER_READ_SOURCE',
  'QUICKSILVER_DECISION_SOURCE',
  'QUICKSILVER_OPERATOR_SOURCE',
  'QUICKSILVER_OPERATOR_STORE',
  'QUICKSILVER_SHADOW_SOURCE',
  'QUICKSILVER_SHADOW_STORE',
  'QUICKSILVER_SEED_SOURCE',
  'QUICKSILVER_SEED_STORE',
  'QUICKSILVER_CONTENT_SOURCE',
  'QUICKSILVER_CONTENT_STORE',
  'QUICKSILVER_CMS_SOURCE',
  'QUICKSILVER_CMS_STORE',
  'QUICKSILVER_STUDIO_SOURCE',
  'QUICKSILVER_STUDIO_STORE',
] as const

/** The first legacy Sanity selection in the environment, or null when none is set. */
export function legacySanitySelection(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  for (const name of LEGACY_SANITY_SELECTORS) {
    const value = env[name]?.trim().toLowerCase()
    if (value === 'sanity') return name
  }
  return null
}

/**
 * Refuse an explicit legacy Sanity selection before opening a native store.
 * The Sanity adapters are deleted; silently reading or writing a different
 * native store than the operator selected would hide a stale deployment config.
 */
export function assertNativeEntitySelection(env: Readonly<Record<string, string | undefined>> = process.env): void {
  const name = legacySanitySelection(env)
  if (name !== null) {
    throw new Error(`${name}=sanity is retired; entities, decisions, operator, shadow, content and seed paths use native storage.`)
  }
}

/** A fresh repository-safe id for an entity created without a caller id. */
export function newEntityId(): string {
  return `entity-${randomUUID()}`
}

const ALLOWED_KEYS = new Set([
  'name',
  'entityType',
  'capabilities',
  'permissions',
  'constraints',
  'reportsToId',
  'departmentId',
  'availability',
  'riskProfile',
  'costProfile',
])

function requiredText(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') refuse('invalid-input', `${what} is required.`)
  return value.trim()
}

function optionalText(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') refuse('invalid-input', `${what} must be text when given.`)
  return value.trim() === '' ? null : value.trim()
}

function optionalId(value: unknown, what: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') refuse('invalid-input', `${what} must be an id when given.`)
  return assertId(value.trim(), what)
}

function optionalIdList(value: unknown, what: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) refuse('invalid-input', `${what} must be a list of ids.`)
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') refuse('invalid-input', `${what} must contain only non-empty ids.`)
    return assertId(entry.trim(), what)
  })
}

function optionalRisk(value: unknown): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 5) {
    refuse('invalid-input', 'riskProfile must be a whole number from 0 to 5 when given.')
  }
  return value
}

/** Structural validation. Relation existence is checked by `writeEntity`. */
export function validateEntityInput(input: unknown): EntityInput {
  if (!isPlainObject(input)) refuse('invalid-input', 'An entity body must be an object.')
  for (const key of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(key)) refuse('invalid-input', `Unknown entity field ${key}.`)
  }
  const name = requiredText(input.name, 'An entity name')
  const entityType = requiredText(input.entityType, 'An entity type')
  if (!ENTITY_KIND_SET.has(entityType)) {
    refuse('invalid-input', `Unknown entity type ${entityType}; expected one of ${ENTITY_KINDS.join(', ')}.`)
  }
  return {
    name,
    entityType: entityType as EntityKind,
    capabilities: optionalIdList(input.capabilities, 'capabilities'),
    permissions: optionalIdList(input.permissions, 'permissions'),
    constraints: optionalIdList(input.constraints, 'constraints'),
    reportsToId: optionalId(input.reportsToId, 'reportsToId'),
    departmentId: optionalId(input.departmentId, 'departmentId'),
    availability: optionalText(input.availability, 'availability'),
    riskProfile: optionalRisk(input.riskProfile),
    costProfile: optionalText(input.costProfile, 'costProfile'),
  }
}

async function requireRecord(
  repository: OntologyRepository,
  scope: TenantScope,
  type: 'entity' | 'capability' | 'policy' | 'department',
  id: string,
  what: string,
): Promise<OntologyRecord> {
  const record = await repository.get(scope, type, id)
  if (record === undefined) refuse('unknown-record', `${what} ${id} is not in tenant ${scope.tenantId}.`)
  return record
}

function entityAudit(record: OntologyRecord): unknown[] {
  return Array.isArray(record.fields.audit) ? record.fields.audit : []
}

/**
 * Create or replace one entity. A create refuses an existing id; an update
 * refuses a missing one. Every referenced record must exist in the same tenant,
 * and the audit trail is appended, never rewritten.
 */
export async function writeEntity(
  repository: OntologyRepository,
  scope: TenantScope,
  id: string,
  input: unknown,
  mode: EntityWriteMode,
): Promise<OntologyRecord> {
  const entityId = assertId(id, 'entity id')
  const parsed = validateEntityInput(input)
  const existing = await repository.get(scope, 'entity', entityId)

  if (mode === 'create' && existing !== undefined) {
    refuse('conflict', `Entity ${entityId} already exists in tenant ${scope.tenantId}.`)
  }
  if (mode === 'update' && existing === undefined) {
    refuse('unknown-record', `Entity ${entityId} is not in tenant ${scope.tenantId}.`)
  }
  if (parsed.reportsToId !== null) {
    if (parsed.reportsToId === entityId) refuse('invalid-input', `Entity ${entityId} cannot report to itself.`)
    await requireRecord(repository, scope, 'entity', parsed.reportsToId, 'Reporting entity')
  }
  if (parsed.departmentId !== null) {
    await requireRecord(repository, scope, 'department', parsed.departmentId, 'Department')
  }
  for (const capabilityId of parsed.capabilities ?? []) {
    await requireRecord(repository, scope, 'capability', capabilityId, 'Capability')
  }
  for (const policyId of [...(parsed.permissions ?? []), ...(parsed.constraints ?? [])]) {
    await requireRecord(repository, scope, 'policy', policyId, 'Policy')
  }

  const at = repository.now().toISOString()
  const fields: Record<string, unknown> = {
    ...(existing?.fields ?? {}),
    name: parsed.name,
    kind: parsed.entityType,
    capabilities: [...(parsed.capabilities ?? [])],
    permissions: [...(parsed.permissions ?? [])],
    constraints: [...(parsed.constraints ?? [])],
    departments: parsed.departmentId === null ? [] : [parsed.departmentId],
    availability: parsed.availability,
    riskProfile: parsed.riskProfile,
    costProfile: parsed.costProfile,
    audit: [
      ...(existing === undefined ? [] : entityAudit(existing)),
      {
        at,
        event: mode === 'create' ? 'entity-created' : 'entity-updated',
        actorId: scope.principalId,
        status: 'active',
      },
    ],
  }
  if (parsed.reportsToId === null) delete fields.reportsTo
  else fields.reportsTo = parsed.reportsToId
  // The seed writes one `department`; the directory reads `departments`. A write
  // keeps the one shape so the row cannot disagree with itself.
  delete fields.department

  const record: NewOntologyRecord = { id: entityId, type: 'entity', fields }
  return repository.put(scope, record)
}

/** Create one entity, generating a native id when the caller does not supply one. */
export async function createEntity(
  repository: OntologyRepository,
  scope: TenantScope,
  input: unknown,
  id: string = newEntityId(),
): Promise<OntologyRecord> {
  return writeEntity(repository, scope, id, input, 'create')
}

/** Update one existing entity through the same validation and audit path. */
export async function updateEntity(
  repository: OntologyRepository,
  scope: TenantScope,
  id: string,
  input: unknown,
): Promise<OntologyRecord> {
  return writeEntity(repository, scope, id, input, 'update')
}

function textField(record: OntologyRecord, key: string): string | null {
  const value = record.fields[key]
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function idsField(record: OntologyRecord, key: string): string[] {
  const value = record.fields[key]
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

type EntityNames = { entities: Map<string, string>; capabilities: Map<string, string>; departments: Map<string, string> }

function nameMap(records: OntologyRecord[]): Map<string, string> {
  return new Map(records.map((record) => [record.id, textField(record, 'name') ?? record.id]))
}

function directoryNames(entities: OntologyRecord[], capabilities: OntologyRecord[], departments: OntologyRecord[]): EntityNames {
  return { entities: nameMap(entities), capabilities: nameMap(capabilities), departments: nameMap(departments) }
}

/** One stored entity as the directory's row, with its relations resolved by name. */
export function entityDirectoryEntry(record: OntologyRecord, names: EntityNames): EntityDirectoryEntry {
  const departmentId = idsField(record, 'departments')[0] ?? textField(record, 'department')
  const reportsToId = textField(record, 'reportsTo')
  const risk = record.fields.riskProfile
  return {
    id: record.id,
    name: textField(record, 'name') ?? record.id,
    entityType: textField(record, 'kind') ?? 'unknown',
    availability: textField(record, 'availability'),
    riskProfile: typeof risk === 'number' && Number.isFinite(risk) ? risk : null,
    costProfile: textField(record, 'costProfile'),
    department: departmentId === null ? null : names.departments.get(departmentId) ?? departmentId,
    reportsTo: reportsToId === null ? null : { id: reportsToId, name: names.entities.get(reportsToId) ?? reportsToId },
    capabilities: idsField(record, 'capabilities').map((capabilityId) => ({
      id: capabilityId,
      name: names.capabilities.get(capabilityId) ?? capabilityId,
    })),
  }
}

/** The directory, first `limit` entities by name, with a true truncation flag. */
export async function listEntityDirectory(
  repository: OntologyRepository,
  scope: TenantScope,
  limit = 500,
): Promise<EntityDirectoryPage> {
  if (!Number.isInteger(limit) || limit < 1) refuse('invalid-input', 'The entity directory limit must be a positive integer.')
  const [entities, capabilities, departments] = await Promise.all([
    repository.list(scope, 'entity'),
    repository.list(scope, 'capability'),
    repository.list(scope, 'department'),
  ])
  const names = directoryNames(entities, capabilities, departments)
  const rows = entities
    .map((record) => entityDirectoryEntry(record, names))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  return { total: rows.length, entities: rows.slice(0, limit), truncated: rows.length > limit }
}

/** One entity as a directory row, or null when it is not in this tenant. */
export async function getEntityRow(
  repository: OntologyRepository,
  scope: TenantScope,
  id: string,
): Promise<EntityDirectoryEntry | null> {
  const record = await repository.get(scope, 'entity', assertId(id, 'entity id'))
  if (record === undefined) return null
  const [entities, capabilities, departments] = await Promise.all([
    repository.list(scope, 'entity'),
    repository.list(scope, 'capability'),
    repository.list(scope, 'department'),
  ])
  return entityDirectoryEntry(record, directoryNames(entities, capabilities, departments))
}
