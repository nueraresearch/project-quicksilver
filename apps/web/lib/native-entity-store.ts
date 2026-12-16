/**
 * The console's native entity directory.
 *
 * Entities are read and written through the tenant repository the host and the
 * seed use, with the same owner-only file store as the decision domain. There
 * is no Sanity adapter: a request for Sanity reads is refused, and an unknown
 * or malformed entity is refused before anything is persisted.
 */
import {
  assertNativeEntitySelection,
  createEntity,
  getEntityRow,
  listEntityDirectory,
  updateEntity,
  type EntityDirectoryEntry,
} from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'
import { FileStore, TenantRepository, type OntologyRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'
import type { OntologyRecord, TenantScope } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

import { ENTITY_DIRECTORY_LIMIT, type CapabilityRow, type Company } from './company-model.ts'
import { resolveNativeOntologyStoreDir } from '@quicksilver/strapi-plugin-quicksilver/utils/store-root.ts'
import type { NativeCaller } from './native-host.ts'
import { nativeDataDir } from './native-store-dir.ts'
import { resolveCallerTenant } from './native-tenant.ts'

export { NATIVE_ENTITY_STORE_ENV } from '@quicksilver/strapi-plugin-quicksilver/utils/store-root.ts'

/**
 * The tenant's native entity directory, sharing the console's data root.
 *
 * A deployment that isolates decisions with `QUICKSILVER_NATIVE_DECISION_STORE_DIR`
 * gets entities in the same root: decisions and entities are one store, and a
 * separate directory would let a decision reference an entity the directory
 * cannot see.
 */
export function nativeEntityStoreDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return resolveNativeOntologyStoreDir(env, nativeDataDir(env, 'quicksilver-web-entities'))
}

export interface NativeEntityDomain {
  repository: OntologyRepository
  scope: TenantScope
  tenantId: string
}

/** Open the tenant's native entity store. The principal is required; the body never supplies it. */
export function openNativeEntityDomain(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): NativeEntityDomain {
  assertNativeEntitySelection(env)
  const tenantId = resolveCallerTenant(caller, env)
  return {
    repository: new TenantRepository(new FileStore(nativeEntityStoreDir(env))),
    scope: { tenantId, principalId: caller.principalId },
    tenantId,
  }
}

function capabilityRows(records: OntologyRecord[]): CapabilityRow[] {
  return records
    .map((record): CapabilityRow => {
      const risk = record.fields.baseRiskLevel
      return {
        id: record.id,
        name: typeof record.fields.name === 'string' ? record.fields.name : record.id,
        resource: typeof record.fields.resource === 'string' ? record.fields.resource : null,
        action: typeof record.fields.action === 'string' ? record.fields.action : null,
        riskLevel: typeof risk === 'number' && Number.isFinite(risk) ? risk : null,
        authorizedEntities: Array.isArray(record.fields.entities)
          ? record.fields.entities.filter((entry) => typeof entry === 'string').length
          : 0,
      }
    })
    .sort((left, right) => left.name.localeCompare(right.name))
}

/** The entity directory and capability catalog, joined from native records. */
export async function nativeEntityDirectory(
  domain: NativeEntityDomain,
  limit = ENTITY_DIRECTORY_LIMIT,
): Promise<Company> {
  const [page, capabilityRecords] = await Promise.all([
    listEntityDirectory(domain.repository, domain.scope, limit),
    domain.repository.list(domain.scope, 'capability'),
  ])
  return {
    total: page.total,
    entities: page.entities,
    truncated: page.truncated,
    capabilities: capabilityRows(capabilityRecords),
    source: 'native',
  }
}

/** One native entity as a directory row, or null when it is not in this tenant. */
export async function getNativeEntity(
  domain: NativeEntityDomain,
  id: string,
): Promise<EntityDirectoryEntry | null> {
  // Refuse an id another tenant owns before mapping; an absent id is null.
  await domain.repository.getOwned(domain.scope, 'entity', id)
  return getEntityRow(domain.repository, domain.scope, id)
}

/**
 * Create one entity. An explicit id is preserved for callers that own one; omit
 * it to use a fresh native id. A duplicate id, malformed body or dangling
 * relation refuses.
 */
export async function createNativeEntity(domain: NativeEntityDomain, input: unknown): Promise<OntologyRecord>
export async function createNativeEntity(domain: NativeEntityDomain, id: string, input: unknown): Promise<OntologyRecord>
export async function createNativeEntity(
  domain: NativeEntityDomain,
  idOrInput: string | unknown,
  maybeInput?: unknown,
): Promise<OntologyRecord> {
  if (typeof idOrInput === 'string') return createEntity(domain.repository, domain.scope, maybeInput, idOrInput)
  return createEntity(domain.repository, domain.scope, idOrInput)
}

/** Update one entity. A missing id, a malformed body or a dangling relation refuses. */
export async function updateNativeEntity(domain: NativeEntityDomain, id: string, input: unknown): Promise<OntologyRecord> {
  return updateEntity(domain.repository, domain.scope, id, input)
}

/**
 * An entity's kind from the native store, for a route that must confirm a
 * principal is a human. Null when the entity is absent or the id is malformed;
 * the caller refuses either way.
 */
export async function nativeEntityKind(
  caller: NativeCaller,
  id: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string | null> {
  if (typeof id !== 'string' || id.trim() === '') return null
  const domain = openNativeEntityDomain(caller, env)
  const record = await domain.repository.get(domain.scope, 'entity', id)
  return typeof record?.fields.kind === 'string' ? record.fields.kind : null
}

/** An entity as the planner's actor reference, read from the native store. */
export async function nativeEntityActor(
  caller: NativeCaller,
  id: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ id: string; name: string; entityType: string; capabilityIds: string[] } | null> {
  const domain = openNativeEntityDomain(caller, env)
  const record = await domain.repository.get(domain.scope, 'entity', id)
  if (record === undefined) return null
  const name = typeof record.fields.name === 'string' && record.fields.name.trim() !== '' ? record.fields.name : record.id
  const entityType = typeof record.fields.kind === 'string' ? record.fields.kind : 'unknown'
  const capabilityIds = Array.isArray(record.fields.capabilities)
    ? record.fields.capabilities.filter((entry): entry is string => typeof entry === 'string')
    : []
  return { id: record.id, name, entityType, capabilityIds }
}
