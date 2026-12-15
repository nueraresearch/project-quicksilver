/**
 * Reset the demo tenant's native records and write the seed corpus again.
 *
 * There is no Sanity client, GROQ or write token in this path. The reset opens
 * the same tenant repository the host and the console read, deletes every
 * ontology record in the tenant, then writes the seed with `seedNatively`.
 * A second tenant is never touched: every delete and write carries the scope.
 */
import { assertNativeEntitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { ONTOLOGY_TYPES } from '../../../quicksilver/utils/types.ts'
import { seedNatively } from '../seed/native.ts'

export interface NativeDemoResetOptions {
  root: string
  tenantId: string
  actorId?: string
  env?: Readonly<Record<string, string | undefined>>
}

export interface NativeDemoResetResult {
  root: string
  tenantId: string
  deleted: Record<string, number>
  counts: Record<string, number>
}

/** Delete every ontology record in one tenant, then write the seed corpus. */
export async function resetDemoNatively(options: NativeDemoResetOptions): Promise<NativeDemoResetResult> {
  assertNativeEntitySelection(options.env ?? process.env)
  const actorId = options.actorId?.trim() || 'demo-reset'
  const repository = new TenantRepository(new FileStore(options.root))
  const scope = { tenantId: options.tenantId, principalId: actorId }
  const deleted: Record<string, number> = {}
  for (const type of ONTOLOGY_TYPES) {
    const records = await repository.list(scope, type)
    for (const record of records) await repository.delete(scope, type, record.id)
    deleted[type] = records.length
  }
  const seeded = await seedNatively({ root: options.root, tenantId: options.tenantId, actorId })
  return { root: seeded.root, tenantId: seeded.tenantId, deleted, counts: seeded.counts }
}
