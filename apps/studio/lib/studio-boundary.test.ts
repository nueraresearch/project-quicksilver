/**
 * The Studio/seeding boundary.
 *
 * `apps/studio` is native seeding, smoke and demo tooling only. The legacy
 * Sanity authoring app (schemas, config, CLI and schema deploy) is deleted, and
 * no file in this package may import a Sanity package, create a Sanity client,
 * carry a GROQ query, read an API token or call a Sanity write API. This test is
 * the ratchet: a new script that reintroduces any of those fails here, and the
 * web Sanity boundary ledger must never list a Studio or seeding file.
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const STUDIO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

const SKIP = new Set(['node_modules', '.next', 'dist'])

const FORBIDDEN = [
  '@sanity/client',
  '@sanity/',
  "from 'sanity'",
  'getSanityClient',
  'requireStudioSanityClient',
  'sanity-client',
  'client.fetch(',
  '*[_type',
  'createOrReplace',
  'createIfNotExists',
  'SANITY_READ_TOKEN',
  'SANITY_WRITE_TOKEN',
  'SANITY_AUTH_TOKEN',
  'SANITY_DEPLOY_TOKEN',
  'SANITY_STUDIO_PROJECT_ID',
] as const

function runtimeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name)) return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return runtimeFiles(full)
    if (!/\.(ts|tsx|mts|js|mjs)$/.test(name)) return []
    if (name.includes('.test.')) return []
    return [full]
  })
}

test('no Studio or seeding file reaches Sanity, a token or a write API', () => {
  const offenders: string[] = []
  for (const file of runtimeFiles(STUDIO_ROOT)) {
    const source = readFileSync(file, 'utf8')
    for (const token of FORBIDDEN) {
      if (source.includes(token)) offenders.push(`${relative(STUDIO_ROOT, file).split(sep).join('/')} → ${token}`)
    }
  }
  assert.deepEqual(offenders, [], 'The seed, reset, smoke and demo scripts read the native store; do not add a Sanity client, token, GROQ query or write API.')
})

test('the Studio package declares no Sanity dependency or authoring script', () => {
  const manifest = JSON.parse(readFileSync(join(STUDIO_ROOT, 'package.json'), 'utf8')) as {
    scripts?: Record<string, string>
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
  assert.deepEqual(declared.filter((name) => /sanity/i.test(name)), [], 'remove Sanity packages from apps/studio/package.json')
  for (const script of ['dev', 'start', 'build', 'deploy', 'schema:deploy']) {
    assert.equal(manifest.scripts?.[script], undefined, `the Sanity Studio script ${script} must stay deleted`)
  }
})

test('the deleted Sanity Studio files stay deleted', () => {
  const gone = [
    'lib/sanity-client.ts',
    'lib/sanity-project-id.ts',
    'lib/exposure-audit.ts',
    'sanity.config.ts',
    'sanity.cli.ts',
    'schemas/index.ts',
    'scripts/deploy-schema.ts',
    'scripts/dev-preflight.ts',
    'scripts/smoke-test-sanity.ts',
    'scripts/demo-reset-sanity.ts',
    'scripts/reset-history-sanity.ts',
    'scripts/audit-exposure.ts',
    'scripts/e2e-live.ts',
  ]
  for (const path of gone) {
    assert.equal(existsSync(join(STUDIO_ROOT, path)), false, `${path} must not come back`)
  }
})

test('the web Sanity boundary ledger names no Studio or seeding file', () => {
  const allowlist = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/web/lib/sanity-boundary.allowlist.json'), 'utf8')) as { entries: Array<{ path: string }> }
  for (const entry of allowlist.entries) {
    assert.doesNotMatch(entry.path, /studio|seed|smoke/, `${entry.path} is not a Studio or seeding module`)
  }
})
