/**
 * The host's operator shadow store.
 *
 * The console's queue, calendar, reviews, dashboard and inbox need commitments,
 * scheduled items, reviews, metrics and experiments. Those are C1 catalog
 * collections, not ontology types, so the ontology repository the host already
 * serves cannot answer for them. This module opens the C1 store for the tenant
 * on every request — the snapshot is loaded fresh, so a seed or another writer
 * that ran after the host started is visible — and never hands the store to a
 * caller.
 *
 * Tenant identity is the authenticated principal's. A caller cannot name a
 * tenant in this module.
 */
import { FileStore } from '../cms/file-store.ts'
import { createRepositories, type ContentRecord, type RepositoryMap } from '../cms/repositories.ts'
import { refuse } from '../utils/refusal.ts'
import { TENANT_ID_PATTERN } from '../utils/types.ts'

export const HOST_OPERATOR_COLLECTIONS = ['commitments', 'scheduled-items', 'reviews', 'metrics', 'experiments'] as const

export type HostOperatorCollection = (typeof HOST_OPERATOR_COLLECTIONS)[number]

const REPOSITORY_BY_COLLECTION: Record<HostOperatorCollection, string> = {
  commitments: 'CommitmentRepository',
  'scheduled-items': 'ScheduledItemRepository',
  reviews: 'OperatorReviewRepository',
  metrics: 'MetricRepository',
  experiments: 'ExperimentRepository',
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** The commitment's counterparty name, joined from the tenant's contacts. */
async function withCounterpartyNames(
  repositories: RepositoryMap,
  tenantId: string,
  items: ContentRecord[],
): Promise<Record<string, unknown>[]> {
  const contacts = await repositories.ContactRepository?.list(tenantId, { limit: READ_LIMIT })
  const names = new Map(
    (contacts?.items ?? []).map((contact) => [contact.id, text(contact.name) ?? text(contact.display_name) ?? contact.id]),
  )
  return items.map((row) => {
    const publicRowValue = publicRow(row)
    const counterpartyId = text(row.counterparty_id) ?? text(row.counterpartyId) ?? text(row.linked_contact_id)
    return { ...publicRowValue, counterpartyName: counterpartyId === null ? null : names.get(counterpartyId) ?? null }
  })
}

const READ_LIMIT = 100

export interface HostOperatorStore {
  list(tenantId: string, collection: HostOperatorCollection): Promise<Record<string, unknown>[]>
  create(
    tenantId: string,
    collection: HostOperatorCollection,
    input: Record<string, unknown>,
    actorId: string,
    id?: string,
  ): Promise<Record<string, unknown>>
}

function assertTenant(tenantId: string): string {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    refuse('invalid-input', 'A valid tenant is required for the operator store.')
  }
  return tenantId
}

/** A stored row without its tenant column; the tenant is the request's, not the body's. */
function publicRow(row: ContentRecord): Record<string, unknown> {
  const { tenant_id: _tenantId, ...rest } = row
  return rest
}

export function createHostOperatorStore(root: string): HostOperatorStore {
  if (typeof root !== 'string' || root.trim() === '') {
    refuse('invalid-input', 'The operator store needs a data directory.')
  }
  const directory = root.trim()

  function repositories(): RepositoryMap {
    return createRepositories(new FileStore({ root: directory }))
  }

  return {
    async list(tenantId, collection) {
      const tenant = assertTenant(tenantId)
      const repository = repositories()[REPOSITORY_BY_COLLECTION[collection]]
      if (repository === undefined) refuse('store-failure', `The operator store has no ${collection} repository.`)
      const page = await repository.list(tenant, { limit: READ_LIMIT })
      if (collection === 'commitments') return withCounterpartyNames(repositories(), tenant, page.items)
      return page.items.map(publicRow)
    },

    async create(tenantId, collection, input, actorId, id) {
      const tenant = assertTenant(tenantId)
      const repository = repositories()[REPOSITORY_BY_COLLECTION[collection]]
      if (repository === undefined) refuse('store-failure', `The operator store has no ${collection} repository.`)
      const created = await repository.create(tenant, input, { actorId, ...(id === undefined ? {} : { id }) })
      return publicRow(created)
    },
  }
}
