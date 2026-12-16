/**
 * Seed loader — writes the seed dataset through the native ontology store.
 *
 * Run with:
 *   npm run seed
 *
 * Where it writes (shared ontology root resolver):
 *   QUICKSILVER_NATIVE_ENTITY_STORE_DIR / QUICKSILVER_NATIVE_DECISION_STORE_DIR
 *   QUICKSILVER_NATIVE_DATA_DIR / QUICKSILVER_DATA_DIR / <repo>/data/native
 *   QUICKSILVER_TENANT_ID        (default: `default`)
 *
 * There is no Sanity client, no GROQ and no write token in this path: the
 * Quicksilver CMS module owns the records now.
 */

// ── Inline .env loader ────────────────────────────────────────────────────
// Walks up from this file looking for `.env`. Existing process.env wins so a
// caller can still override by exporting a variable directly.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertNativeEntitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { seedNatively } from './native.ts'

const __dirname = dirname(fileURLToPath(import.meta.url))
// Load EVERY `.env` from this directory up to the repo root, nearest first.
// Earlier files and real env vars win.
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

async function main() {
  assertNativeEntitySelection(process.env)
  const result = await seedNatively()
  console.log(`Seeded tenant ${result.tenantId} at ${result.root}.`)
  for (const [group, count] of Object.entries(result.counts)) {
    console.log(`  ${group}: ${count}`)
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
