/**
 * The legacy shadow paths are gone, not disabled.
 *
 * Tenant shadow reads and writes are served only by the native host shadow
 * store. This file fails if a per-intent file log, a Sanity shadow adapter or
 * a second shadow writer appears anywhere in the repository again — including
 * the Onboard CLI, Operate and What-if.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import { parseHostConfig } from './config.ts'
import { QuicksilverHost } from './host.ts'
import type { IntentApiDeps } from './intent-api.ts'
import { Logger } from './log.ts'
import { HOST_ROUTES } from './routes.ts'

const src = import.meta.dirname
const repo = join(src, '..', '..', '..')
const read = (name: string) => readFileSync(join(src, name), 'utf8')

const SKIP_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'coverage', 'outputs', 'data', '.turbo', 'playwright-report', 'test-results'])
const SCAN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.html', '.yml', '.yaml', '.sh', '.sql'])

/** Rebuild a legacy name from parts so this test does not match itself. */
const word = (...parts: string[]) => parts.join('')
const LEGACY = [
  { label: 'per-intent file shadow log', value: word('shadow', '.', 'json') },
  { label: 'per-intent learner file', value: word('learner', '.', 'json') },
  { label: 'legacy shadow env switch', value: word('QUICKSILVER', '_', 'SHADOW', '_', 'STORE') },
  { label: 'legacy Sanity shadow store', value: word('Sanity', 'Shadow', 'Store') },
  { label: 'legacy file shadow store', value: word('File', 'Shadow', 'Store') },
  { label: 'legacy memory shadow store', value: word('Memory', 'Shadow', 'Store') },
  { label: 'legacy Sanity shadow adapter', value: word('shadow', '-', 'store', '-', 'sanity') },
  { label: 'legacy host shadow handler', value: word('handle', 'Shadow', 'Route') },
  { label: 'legacy intent-scoped host route', value: word('/api/shadow', '/:') },
] as const

const LEGACY_SWITCH_GUARD_FILES = new Set([
  'quicksilver/engine/entityDirectory.ts',
  'quicksilver/engine/entityDirectory.test.ts',
  'apps/web/lib/native-shadow.test.ts',
  'apps/studio/lib/native-seed.test.ts',
  'apps/studio/lib/native-demo-reset.test.ts',
])

function textFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) out.push(...textFiles(path))
      continue
    }
    if (entry.isFile() && SCAN_EXTENSIONS.has(entry.name.slice(entry.name.lastIndexOf('.')))) out.push(path)
  }
  return out
}

test('the legacy host shadow files and routes are deleted, not fallbacks', () => {
  assert.equal(existsSync(join(src, word('shadow', '-', 'api', '.ts'))), false, 'the file/memory shadow store is deleted')
  assert.equal(existsSync(join(src, word('shadow', '-', 'store', '-', 'sanity', '.ts'))), false, 'the Sanity shadow adapter is deleted')
  assert.equal(HOST_ROUTES.some((route) => route.path.startsWith('/api/shadow')), false, 'no legacy host shadow route remains')
  assert.doesNotMatch(read('console.html'), /\/api\/shadow/, 'the host console has no legacy shadow controls')
})

test('no file- or Sanity-backed shadow writer remains anywhere in the repo', () => {
  const files = textFiles(repo)
  assert.ok(files.length > 100, `the scan found only ${files.length} text files; it is not covering the repo`)
  const offenders: string[] = []
  for (const path of files) {
    if (path === join(src, 'shadow-removal.test.ts')) continue
    const source = readFileSync(path, 'utf8')
    const relativePath = relative(repo, path).replaceAll('\\', '/')
    for (const pattern of LEGACY) {
      if (pattern.label === 'legacy shadow env switch' && LEGACY_SWITCH_GUARD_FILES.has(relativePath)) continue
      if (source.includes(pattern.value)) offenders.push(`${relativePath}: ${pattern.label} (${pattern.value})`)
    }
  }
  assert.deepEqual(offenders, [], `a legacy shadow read/write path reappeared:\n${offenders.join('\n')}`)
})

test('the host console is served without data, with a strict content policy', async () => {
  const host = new QuicksilverHost(parseHostConfig({ tenantId: 'nuera', http: { host: '127.0.0.1', port: 0 }, workflows: {} }), {
    logger: new Logger({ level: 'error', sink: { write: () => {} } }),
    intent: {} as IntentApiDeps,
  })
  const { port } = await host.start()
  try {
    const r = await fetch(`http://127.0.0.1:${port}/console`)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type') ?? '', /text\/html/)
    assert.match(r.headers.get('content-security-policy') ?? '', /connect-src 'self'/)
    const html = await r.text()
    assert.match(html, /<title>Quicksilver Console<\/title>/)
    assert.doesNotMatch(html, /intent-[0-9a-f]{8}/, 'no intent data is embedded in the page')
    assert.doesNotMatch(html, /\/api\/shadow/, 'no legacy shadow path is embedded in the page')
  } finally { await host.stop() }
})
