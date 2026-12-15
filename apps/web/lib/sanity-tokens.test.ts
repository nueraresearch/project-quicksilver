/**
 * Threat model A-7: separate Sanity read and write tokens, and one auditable
 * place per package that creates Sanity clients. Run by `seed:test`.
 *
 * Neither the web app nor the host has a Sanity client helper or dependency.
 * No runtime file may create a Sanity client or read the Sanity token variables.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, relative } from 'node:path'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))

/** The only files allowed to call @sanity/client's createClient or read the Sanity token variables, and why. */
const CLIENT_HELPERS = new Map([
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
  assert.deepEqual(offenders, [], 'no runtime package may create a Sanity client or read SANITY_*_TOKEN; web and host Sanity storage are retired')
})
