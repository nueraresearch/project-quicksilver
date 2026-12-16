/**
 * Reset the public demo tenant in the native store.
 *
 *   npm run demo:reset              # dry run: shows what would be deleted
 *   npm run demo:reset -- --confirm # delete and re-seed
 *
 * Native is the only store. Any legacy Sanity source or store selection refuses
 * rather than handing off to a Sanity reset: the legacy script is deleted.
 *
 * The native guard is deliberately strict: demo mode must be on, the data
 * directory must be named explicitly (no repository default), and the tenant
 * id must start with `demo`. That keeps a copied environment from wiping a
 * private tenant. No Sanity client, GROQ or write token is imported here.
 */
import { legacySanitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { ONTOLOGY_TYPES } from '../../../quicksilver/utils/types.ts'
import { resolveNativeOntologyStoreDir } from '../../../quicksilver/utils/store-root.ts'
import { demoModeOn } from '../../web/lib/demo-mode.ts'
import { resetDemoNatively } from '../lib/native-demo-reset.ts'

const confirm = process.argv.includes('--confirm')

function fail(message: string): never {
  console.error(`Refusing to reset: ${message}`)
  process.exit(1)
}

async function main(): Promise<void> {
  const retired = legacySanitySelection(process.env)
  if (retired !== null) {
    fail(`${retired}=sanity is retired; the demo reset is native only.`)
  }
  if (!demoModeOn(process.env)) fail('NEXT_PUBLIC_QUICKSILVER_DEMO_MODE=on is required; this resets a public demo tenant only.')
  const root = resolveNativeOntologyStoreDir(process.env, '')
  if (root === '') {
    fail(
      'QUICKSILVER_NATIVE_ENTITY_STORE_DIR, QUICKSILVER_NATIVE_DECISION_STORE_DIR, QUICKSILVER_NATIVE_DATA_DIR or QUICKSILVER_DATA_DIR must name the demo data directory; there is no default on purpose.',
    )
  }
  const tenantId = (process.env.QUICKSILVER_TENANT_ID ?? '').trim()
  if (!/^demo[a-z0-9._-]*$/i.test(tenantId)) fail('QUICKSILVER_TENANT_ID must start with "demo"; a private tenant is never reset.')

  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: 'demo-reset' }
  const counts: Record<string, number> = {}
  for (const type of ONTOLOGY_TYPES) counts[type] = (await repository.list(scope, type)).length
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
  console.log(`Demo reset (native): ${root} tenant ${tenantId} (${confirm ? 'LIVE RUN' : 'DRY RUN, add -- --confirm'})`)
  console.log(`Records to delete: ${total}`)
  if (!confirm) {
    console.log('Run again with:  npm run demo:reset -- --confirm')
    return
  }

  const result = await resetDemoNatively({ root, tenantId, actorId: 'demo-reset' })
  console.log(`Deleted: ${Object.entries(result.deleted).map(([type, count]) => `${type} ${count}`).join(', ')}`)
  console.log(`Seeded: ${Object.entries(result.counts).map(([type, count]) => `${type} ${count}`).join(', ')}`)
  console.log('Demo reset complete. The native tenant holds only the seed corpus.')
}

main().catch((error) => {
  console.error(`Demo reset failed: ${error instanceof Error ? error.message : 'UnknownError'}.`)
  process.exit(1)
})
