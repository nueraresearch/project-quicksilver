import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The Sanity boundary ratchet.
 *
 * A migration fails quietly when new code keeps reaching for the backend being
 * retired. This test makes that a CI failure instead of a convention: every
 * file that imports the Sanity client must be listed with a reason, and a file
 * that no longer imports it must be removed. The list is therefore both the
 * guard and the cutover ledger — it can only shrink deliberately.
 */

const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url))
const ALLOWLIST = JSON.parse(
  readFileSync(fileURLToPath(new URL('./sanity-boundary.allowlist.json', import.meta.url)), 'utf8'),
) as { maxEntries: number; entries: Array<{ path: string; reason: string }> }

// `from '@/lib/sanity-client'`, `from './sanity-client.ts'`, and
// `import('./sanity-client.ts')` are all the same dependency.
const SANITY_IMPORT = /(?:from\s*|import\(\s*)['"][^'"]*sanity-client(?:\.ts)?['"]/

const SKIP_DIRECTORIES = new Set(['node_modules', '.next', 'coverage'])

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP_DIRECTORIES.has(name)) return []
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return sourceFiles(full)
    if (!/\.(ts|tsx|mts)$/.test(name)) return []
    if (name.includes('.test.')) return []
    return [full]
  })
}

function importers(): string[] {
  return sourceFiles(WEB_ROOT)
    .filter((file) => SANITY_IMPORT.test(readFileSync(file, 'utf8')))
    .map((file) => relative(WEB_ROOT, file).split(sep).join('/'))
    .sort()
}

test('no new Sanity import appears without an allowlist entry', () => {
  const found = importers()
  const listed = ALLOWLIST.entries.map((entry) => entry.path).sort()

  assert.deepEqual(
    found.filter((file) => !listed.includes(file)),
    [],
    'Add the file to sanity-boundary.allowlist.json with a reason, or read through lib/company-reads.ts instead.',
  )
})

test('the allowlist only lists files that still import Sanity', () => {
  const found = importers()
  const listed = ALLOWLIST.entries.map((entry) => entry.path).sort()

  assert.deepEqual(
    listed.filter((file) => !found.includes(file)),
    [],
    'These files no longer import the Sanity client; remove them so the ledger keeps shrinking.',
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
