/**
 * The host's native content administration store.
 *
 * Studio was the only surface that could list, edit, publish, archive, delete
 * and restore CMS records. This module serves those operations over the same
 * tenant-scoped C1 repositories the rest of the native module uses. It is a
 * store surface, not an authority: the host still authenticates the caller and
 * takes the tenant from that verified principal.
 *
 * Only C1 collections are editable. Derived and audit stores stay append-only
 * and can be inspected, never rewritten.
 */
import { C1_COLLECTIONS, C1_STORES } from '../cms/catalog.ts'
import { contentSections, type ContentSection } from '../cms/catalog-sections.ts'
import { FileStore } from '../cms/file-store.ts'
import { createRepositories, type ContentRecord, type RepositoryMap } from '../cms/repositories.ts'
import { refuse } from '../utils/refusal.ts'
import { TENANT_ID_PATTERN } from '../utils/types.ts'

const EDITABLE = new Set(C1_COLLECTIONS.map((store) => store.name))
const STORE_BY_NAME = new Map(C1_STORES.map((store) => [store.name, store]))
const RESERVED_FIELDS = new Set([
  'id',
  'tenant_id',
  'revision',
  'published_revision',
  'created_at',
  'created_by',
  'updated_at',
  'updated_by',
  'deleted_at',
  'deleted_by',
  'delete_reason',
  'purge_after',
  'lifecycle',
])

export interface ContentStoreDescription {
  name: string
  section: string
  title: string
  editable: boolean
}

export interface ContentAdminPage {
  records: Record<string, unknown>[]
  nextCursor: string | null
  truncated: boolean
}

export interface HostContentStore {
  sections(): ContentSection[]
  stores(): ContentStoreDescription[]
  list(tenantId: string, store: string, options?: { includeDeleted?: boolean; cursor?: string; limit?: number }): Promise<ContentAdminPage>
  get(tenantId: string, store: string, id: string): Promise<Record<string, unknown>>
  revisions(tenantId: string, store: string, id: string, limit?: number): Promise<Record<string, unknown>[]>
  create(tenantId: string, store: string, fields: Record<string, unknown>, actorId: string, id?: string): Promise<Record<string, unknown>>
  update(tenantId: string, store: string, id: string, fields: Record<string, unknown>, expectedRevision: number, actorId: string): Promise<Record<string, unknown>>
  publish(tenantId: string, store: string, id: string, revision: number, expectedRevision: number, actorId: string): Promise<Record<string, unknown>>
  archive(tenantId: string, store: string, id: string, expectedRevision: number, actorId: string): Promise<Record<string, unknown>>
  softDelete(tenantId: string, store: string, id: string, expectedRevision: number, actorId: string): Promise<Record<string, unknown>>
  restore(tenantId: string, store: string, id: string, expectedRevision: number, actorId: string): Promise<Record<string, unknown>>
}

function assertTenant(tenantId: string): string {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    refuse('invalid-input', 'A valid tenant is required for content administration.')
  }
  return tenantId
}

function requireStore(store: string): string {
  if (!STORE_BY_NAME.has(store)) refuse('unknown-record', `Unknown content store ${store}.`)
  return store
}

function requireEditable(store: string): string {
  requireStore(store)
  if (!EDITABLE.has(store)) refuse('invalid-input', `${store} is append-only and cannot be edited.`)
  return store
}

function publicRow(row: ContentRecord): Record<string, unknown> {
  const { tenant_id: _tenantId, ...rest } = row
  return rest
}

function requireFields(fields: unknown): Record<string, unknown> {
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    refuse('invalid-input', 'fields must be an object.')
  }
  const input = fields as Record<string, unknown>
  for (const key of Object.keys(input)) {
    if (RESERVED_FIELDS.has(key)) refuse('invalid-input', `${key} is not an editable field.`)
  }
  return input
}

function requireRevision(value: unknown, name = 'expectedRevision'): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    refuse('invalid-input', `${name} must be a positive integer.`)
  }
  return value
}

function mapError(error: unknown): never {
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : ''
  if (code === 'NotFound') refuse('unknown-record', 'The record was not found in this tenant.')
  if (code === 'RevisionConflict') refuse('conflict', 'The record changed since it was read; reload and retry.')
  if (code === 'CrossTenantRelation') refuse('tenant-mismatch', 'The record belongs to another tenant.')
  if (code === 'MalformedQuery' || code === 'UnresolvedRelation') {
    refuse('invalid-input', error instanceof Error ? error.message : 'The content request is invalid.')
  }
  if (code === 'AppendOnlyViolation') refuse('invalid-input', 'This store is append-only and cannot be rewritten.')
  if (code === 'AuditWriteFailed') refuse('store-failure', 'The audit record could not be written, so the change was refused.')
  throw error
}

export function createHostContentStore(root: string): HostContentStore {
  if (typeof root !== 'string' || root.trim() === '') {
    refuse('invalid-input', 'The content store needs a data directory.')
  }
  const directory = root.trim()

  function repositories(): RepositoryMap {
    return createRepositories(new FileStore({ root: directory }))
  }

  /** True when another tenant holds this id in this store. Used only to refuse a cross-tenant id. */
  function foreignTenantHolds(store: string, tenantId: string, id: string): boolean {
    return new FileStore({ root: directory }).rows(store).some((row) => row.tenant_id !== tenantId && row.id === id)
  }

  function repositoryFor(store: string, editable = false) {
    if (editable) requireEditable(store)
    else requireStore(store)
    const repository = repositories()[STORE_BY_NAME.get(store)!.repository]
    if (repository === undefined) refuse('store-failure', `The content catalog has no repository for ${store}.`)
    return repository
  }

  return {
    sections() {
      return contentSections()
    },

    stores() {
      return contentSections().flatMap((section) =>
        section.stores.map((name) => {
          const label = name.replace(/^qs_/, '').replaceAll('_', ' ')
          return {
            name,
            section: section.id,
            title: label.charAt(0).toUpperCase() + label.slice(1),
            editable: EDITABLE.has(name),
          }
        }),
      )
    },

    async list(tenantId, store, options = {}) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store)
      const limit = options.limit ?? 50
      try {
        const page = await repository.list(tenant, {
          limit,
          includeDeleted: options.includeDeleted === true,
          ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
        })
        return {
          records: page.items.map(publicRow),
          nextCursor: page.nextCursor,
          truncated: page.truncated,
        }
      } catch (error) {
        mapError(error)
      }
    },

    async get(tenantId, store, id) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store)
      try {
        return publicRow(await repository.get(tenant, id, { includeDraft: true }))
      } catch (error) {
        // A foreign id is a boundary refusal, not a missing row: the caller must
        // not be able to tell a record it may never read from one that is absent.
        if ((error as { code?: unknown })?.code === 'NotFound' && foreignTenantHolds(store, tenant, id)) {
          refuse('tenant-mismatch', `Content record ${id} belongs to another tenant.`)
        }
        mapError(error)
      }
    },

    async revisions(tenantId, store, id, limit = 50) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store)
      try {
        const page = await repository.revisions(tenant, id, { limit })
        return page.items
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'NotFound' && foreignTenantHolds(store, tenant, id)) {
          refuse('tenant-mismatch', `Content record ${id} belongs to another tenant.`)
        }
        mapError(error)
      }
    },

    async create(tenantId, store, fields, actorId, id) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store, true)
      try {
        const created = await repository.create(tenant, requireFields(fields), {
          actorId,
          ...(id === undefined ? {} : { id }),
        })
        return publicRow(created)
      } catch (error) {
        mapError(error)
      }
    },

    async update(tenantId, store, id, fields, expectedRevision, actorId) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store, true)
      try {
        return publicRow(
          await repository.update(tenant, id, requireFields(fields), {
            actorId,
            expectedRevision: requireRevision(expectedRevision),
          }),
        )
      } catch (error) {
        if ((error as { code?: unknown })?.code === 'NotFound' && foreignTenantHolds(store, tenant, id)) {
          refuse('tenant-mismatch', `Content record ${id} belongs to another tenant.`)
        }
        mapError(error)
      }
    },

    async publish(tenantId, store, id, revision, expectedRevision, actorId) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store, true)
      try {
        return publicRow(
          await repository.publish(tenant, id, requireRevision(revision, 'revision'), {
            actorId,
            expectedRevision: requireRevision(expectedRevision),
          }),
        )
      } catch (error) {
        mapError(error)
      }
    },

    async archive(tenantId, store, id, expectedRevision, actorId) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store, true)
      try {
        return publicRow(
          await repository.archive(tenant, id, {
            actorId,
            expectedRevision: requireRevision(expectedRevision),
          }),
        )
      } catch (error) {
        mapError(error)
      }
    },

    async softDelete(tenantId, store, id, expectedRevision, actorId) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store, true)
      try {
        return publicRow(
          await repository.softDelete(tenant, id, {
            actorId,
            expectedRevision: requireRevision(expectedRevision),
          }),
        )
      } catch (error) {
        mapError(error)
      }
    },

    async restore(tenantId, store, id, expectedRevision, actorId) {
      const tenant = assertTenant(tenantId)
      const repository = repositoryFor(store, true)
      try {
        return publicRow(
          await repository.restore(tenant, id, {
            actorId,
            expectedRevision: requireRevision(expectedRevision),
          }),
        )
      } catch (error) {
        mapError(error)
      }
    },
  }
}
