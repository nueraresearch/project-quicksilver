import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The Sanity boundary ratchet for apps/web.
 *
 * The web package uses native stores only. This test fails when any file in
 * apps/web imports a Sanity package (`@sanity/*`), imports the retired local
 * Sanity client helper, or when apps/web/package.json declares a Sanity
 * dependency. The allowlist ledger stays empty and can only shrink.
 */

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ALLOWLIST = JSON.parse(
  readFileSync(fileURLToPath(new URL('./sanity-boundary.allowlist.json', import.meta.url)), 'utf8'),
) as { maxEntries: number; entries: Array<{ path: string; reason: string }> }

// Static imports, side-effect imports, re-exports, dynamic imports and require.
const IMPORT_PREFIX = String.raw`(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)`
const SANITY_PACKAGE_IMPORT = new RegExp(`${IMPORT_PREFIX}['"]@sanity\\/[^'"]+['"]`)
const SANITY_HELPER_IMPORT = new RegExp(`${IMPORT_PREFIX}['"][^'"]*sanity-client(?:\\.ts)?['"]`)

const SKIP_DIRECTORIES = new Set(['node_modules', '.next', 'coverage'])
const SOURCE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP_DIRECTORIES.has(name)) return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    if (!SOURCE_FILE.test(name)) return []
    return [full]
  })
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

function importers(pattern: RegExp): string[] {
  return sourceFiles(WEB_ROOT)
    .filter((file) => pattern.test(stripComments(readFileSync(file, 'utf8'))))
    .map((file) => relative(WEB_ROOT, file).split(sep).join('/'))
    .sort()
}

test('no apps/web file imports a Sanity package', () => {
  assert.deepEqual(
    importers(SANITY_PACKAGE_IMPORT),
    [],
    'apps/web must not import any @sanity/* package; the web console uses native stores only.',
  )
})

test('no new Sanity helper import appears without an allowlist entry', () => {
  const found = importers(SANITY_HELPER_IMPORT)
  const listed = ALLOWLIST.entries.map((entry) => entry.path).sort()

  assert.deepEqual(
    found.filter((file) => !listed.includes(file)),
    [],
    'Add the file to sanity-boundary.allowlist.json with a reason, or use the native stores instead.',
  )
})

test('the allowlist only lists files that still import the Sanity helper', () => {
  const found = importers(SANITY_HELPER_IMPORT)
  const listed = ALLOWLIST.entries.map((entry) => entry.path).sort()

  assert.deepEqual(
    listed.filter((file) => !found.includes(file)),
    [],
    'These files no longer import the Sanity helper; remove them so the ledger keeps shrinking.',
  )
})

test('every entry carries a real reason, and the list cannot grow', () => {
  for (const entry of ALLOWLIST.entries) {
    assert.ok(entry.reason.trim().length >= 20, `${entry.path} needs a reason that explains why it is still on Sanity`)
  }
  assert.equal(new Set(ALLOWLIST.entries.map((entry) => entry.path)).size, ALLOWLIST.entries.length, 'no duplicate entries')
  assert.ok(
    ALLOWLIST.entries.length <= ALLOWLIST.maxEntries,
    `${ALLOWLIST.entries.length} entries exceed the ${ALLOWLIST.maxEntries} ceiling; lower maxEntries only when removing Sanity usage`,
  )
})

test('apps/web/package.json declares no Sanity dependency', () => {
  const manifest = JSON.parse(readFileSync(join(WEB_ROOT, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
  }
  const declared = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]
    .filter((name) => name.startsWith('@sanity/'))
    .sort()
  assert.deepEqual(declared, [], 'remove @sanity/* packages from apps/web/package.json; the web package uses native stores only.')
})
