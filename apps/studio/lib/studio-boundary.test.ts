/**
 * The Studio/seeding boundary.
 *
 * The Studio is schema authoring: `schemas/` and `sanity.config.ts` describe the
 * legacy content model and are allowed to import the `sanity` package. Every
 * other file in `apps/studio` is runtime — the seed, the reset, the smoke test,
 * the demo scripts and the post-check — and none may reach Sanity. This test is
 * the ratchet: a new script that imports a Sanity client, carries a GROQ query
 * or names the Studio client helper fails here, and the web Sanity boundary
 * ledger must never list a Studio runtime file.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const STUDIO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url))

/** The Studio authoring app: schema definitions and the config that registers them. */
const AUTHORING = new Set(['schemas', '.sanity', 'node_modules', '.next'])

const FORBIDDEN = ['@sanity/client', 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'client.fetch(', '*[_type', 'createOrReplace'] as const

function runtimeFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (AUTHORING.has(name)) return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return runtimeFiles(full)
    if (!/\.(ts|tsx|mts|js|mjs)$/.test(name)) return []
    if (name.includes('.test.')) return []
    if (name === 'sanity.config.ts' || name === 'sanity.cli.ts') return []
    return [full]
  })
}

test('no Studio runtime file reaches Sanity', () => {
  const offenders: string[] = []
  for (const file of runtimeFiles(STUDIO_ROOT)) {
    const source = readFileSync(file, 'utf8')
    for (const token of FORBIDDEN) {
      if (source.includes(token)) offenders.push(`${relative(STUDIO_ROOT, file).split(sep).join('/')} → ${token}`)
    }
  }
  assert.deepEqual(offenders, [], 'The seed, reset, smoke and demo scripts read the native store; do not add a Sanity client or a GROQ query.')
})

test('the deleted Sanity Studio scripts stay deleted', () => {
  const gone = ['lib/sanity-client.ts', 'scripts/smoke-test-sanity.ts', 'scripts/demo-reset-sanity.ts', 'scripts/reset-history-sanity.ts', 'scripts/audit-exposure.ts', 'scripts/e2e-live.ts', 'lib/exposure-audit.ts']
  for (const path of gone) {
    assert.equal(readdirSync(STUDIO_ROOT).length > 0 && statExists(join(STUDIO_ROOT, path)), false, `${path} must not come back`)
  }
})

function statExists(path: string): boolean {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

test('the web Sanity boundary ledger names no Studio runtime file', () => {
  const allowlist = JSON.parse(readFileSync(join(REPO_ROOT, 'apps/web/lib/sanity-boundary.allowlist.json'), 'utf8')) as { entries: Array<{ path: string }> }
  for (const entry of allowlist.entries) {
    assert.doesNotMatch(entry.path, /studio|seed|smoke/, `${entry.path} is not a Studio or seeding module`)
  }
})
