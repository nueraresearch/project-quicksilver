/**
 * Write ONLY the process definitions (seed/workflows.ts) natively.
 *
 * Use this instead of the full `npm run seed` when you just want the kernel's
 * process definitions in the native store -- it touches the `workflow` records
 * and nothing else, so it cannot overwrite decisions or other content edited
 * since the original seed.
 *
 * Before writing, every definition is run through the kernel's own validator;
 * an invalid definition is never written.
 *
 * Run with:   npm run seed:processes
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { assertNativeEntitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { seedProcessesNatively } from './native.ts'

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
  const result = await seedProcessesNatively()
  console.log(`Process definitions written to tenant ${result.tenantId} at ${result.root}.`)
  console.log(`  workflows: ${result.counts.workflows}`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
