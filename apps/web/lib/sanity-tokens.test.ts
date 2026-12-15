/**
 * Threat model A-7: separate Sanity read and write tokens, and one auditable
 * place per package that creates Sanity clients. Run by `seed:test`.
 *
 * The web app no longer has a Sanity client helper. Its files must neither
 * create a Sanity client nor read the Sanity token variables.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))

/** The only files allowed to call @sanity/client's createClient or read the Sanity token variables, and why. */
const CLIENT_HELPERS = new Map([
  ['packages/host/src/sanity-client.ts', 'the host\'s one client helper'],
  ['packages/kernel/src/sanity-tokens.ts', 'the shared read/write token choice (reads env, creates no client)'],
  ['apps/studio/scripts/deploy-schema.ts', 'schema deploys: clears SANITY_AUTH_TOKEN so the Sanity CLI uses SANITY_DEPLOY_TOKEN or a login session; creates no client'],
])

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    return /\.(ts|tsx|mjs|js)$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : []
  })
}

test('Sanity clients (A-7): only the per-package helpers create clients or read SANITY_*_TOKEN', () => {
  const offenders: string[] = []
  for (const root of ['apps/web', 'apps/studio', 'packages/host', 'packages/kernel/src']) {
    for (const file of sourceFiles(join(REPO, root))) {
      const rel = relative(REPO, file).split('\\').join('/')
      if (CLIENT_HELPERS.has(rel)) continue
      const text = readFileSync(file, 'utf8')
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      if (/\bcreateClient\s*\(/.test(code) && /@sanity\/client/.test(code)) offenders.push(`${rel}: createClient`)
      if (/process\.env\.SANITY_(AUTH|READ|WRITE)_TOKEN|env\.SANITY_(AUTH|READ|WRITE)_TOKEN/.test(code)) offenders.push(`${rel}: reads a Sanity token variable`)
    }
  }
  assert.deepEqual(offenders, [], 'create Sanity clients through the package helper (sanity-client.ts) so read and write tokens stay separate; apps/web has no Sanity client')
})
