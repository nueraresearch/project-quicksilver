/**
 * Day 14 smoke test — verify the seed corpus is queryable, the conflict pair
 * resolves correctly, and the entity/capability graph is intact.
 *
 * Run with: npm run smoke
 *
 * Reads the native ontology store the seed wrote. There is no Sanity client, no
 * GROQ and no read token in this path: `npm run seed` writes the same records,
 * so this script checks the corpus the console and the kernel actually read.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertNativeEntitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { ONTOLOGY_TYPES, type OntologyType } from '../../../quicksilver/utils/types.ts'
import { nativeSeedRoot, nativeSeedTenant } from '../seed/native.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))

// Load EVERY `.env` from this directory up to the repo root, nearest first.
// Existing environment variables win.
function findEnvFiles(startDir: string, maxDepth = 6): string[] {
  const found: string[] = []
  let dir = startDir
  for (let i = 0; i < maxDepth; i++) {
    const candidate = join(dir, '.env')
    if (existsSync(candidate)) found.push(candidate)
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return found
}

for (const envPath of findEnvFiles(__dirname)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([^#\s][^=\s]*)\s*=\s*(.+?)\s*$/)
    if (match && !process.env[match[1]]) process.env[match[1]] = match[2]
  }
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null)
const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])

async function main(): Promise<void> {
  assertNativeEntitySelection(process.env)
  const root = nativeSeedRoot()
  const tenantId = nativeSeedTenant()
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: 'smoke-test' }

  console.log(`\nNative store: ${root}, tenant ${tenantId}\n`)

  const counts: Record<string, number> = {}
  for (const type of [...ONTOLOGY_TYPES] as OntologyType[]) counts[type] = (await repository.list(scope, type)).length

  console.log('Record counts:')
  for (const [kind, count] of Object.entries(counts)) console.log(`  ${kind.padEnd(15)} ${count}`)

  // Conflict pair probe: two policies on the same scope are both stored.
  const [ops17, emergency4] = await Promise.all([
    repository.get(scope, 'policy', 'policy-ops-17'),
    repository.get(scope, 'policy', 'policy-emergency-4'),
  ])
  console.log('\nPolicy conflict pair:')
  console.log(`  Ops 17:        ${ops17 ? `${text(ops17.fields.name) ?? 'policy-ops-17'} (priority ${String(ops17.fields.priority ?? '—')})` : '— MISSING —'}`)
  console.log(`  Emergency 4:   ${emergency4 ? `${text(emergency4.fields.name) ?? 'policy-emergency-4'} (priority ${String(emergency4.fields.priority ?? '—')})` : '— MISSING —'}`)
  const opsScope = ops17 ? text(ops17.fields.scope) ?? text((ops17.fields.rules as Record<string, unknown> | undefined)?.scope) : null
  const emergencyScope = emergency4 ? text(emergency4.fields.scope) ?? text((emergency4.fields.rules as Record<string, unknown> | undefined)?.scope) : null
  if (opsScope !== null && emergencyScope !== null && opsScope === emergencyScope) {
    console.log(`  ✓ Same scope: ${opsScope}`)
  } else {
    console.log('  ✗ Conflict pair broken or scopes diverged')
  }

  // Capability chain probe: the capability names the entities it authorizes.
  const capability = await repository.get(scope, 'capability', 'cap-process-param')
  if (!capability) {
    console.log('\nCapability resolution:\n  — MISSING —')
  } else {
    console.log(`\nCapability resolution:\n  ${text(capability.fields.name) ?? 'cap-process-param'} authorizes:`)
    const authorized = ids(capability.fields.entities)
    for (const id of authorized) {
      const entity = await repository.get(scope, 'entity', id)
      console.log(`    • ${text(entity?.fields.name ?? null) ?? id}`)
    }
    if (authorized.length === 0) console.log('    — none —')
  }

  // Decision probe: one seeded decision carries its status and risk.
  const decision = await repository.get(scope, 'decision', 'decision-cnc2-param')
  console.log('\nSeed decision:')
  if (decision) {
    console.log(`  ${text(decision.fields.title) ?? text(decision.fields.description) ?? 'decision-cnc2-param'}`)
    console.log(`  status=${text(decision.fields.status) ?? '—'}  risk=${String(decision.fields.riskLevel ?? '—')}/5  requiresApproval=${String(decision.fields.requiredApproval ?? false)}`)
  } else {
    console.log('  — MISSING —')
  }

  console.log('\n✓ Smoke test complete\n')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
