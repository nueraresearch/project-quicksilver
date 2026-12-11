/**
 * The legacy host shadow API is removed, not disabled.
 *
 * Tenant shadow reviews are served only by the native host shadow store in
 * `apps/web` (`/api/shadow` and `/shadow`). The old intent-scoped host routes,
 * the file-backed log and the Sanity adapter are gone, so no configuration can
 * make a host shadow read or write fall back to them.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parseHostConfig } from './config.ts'
import { QuicksilverHost } from './host.ts'
import type { IntentApiDeps } from './intent-api.ts'
import { Logger } from './log.ts'
import { HOST_ROUTES } from './routes.ts'

const src = import.meta.dirname
const read = (name: string) => readFileSync(join(src, name), 'utf8')

test('the legacy host shadow store and routes are deleted, not fallbacks', () => {
  assert.equal(existsSync(join(src, 'shadow-api.ts')), false, 'the file/memory shadow store is deleted')
  assert.equal(existsSync(join(src, 'shadow-store-sanity.ts')), false, 'the Sanity shadow adapter is deleted')
  assert.equal(HOST_ROUTES.some((route) => route.path.startsWith('/api/shadow')), false, 'no legacy host shadow route remains')

  for (const [name, source] of [
    ['host.ts', read('host.ts')],
    ['main.ts', read('main.ts')],
    ['routes.ts', read('routes.ts')],
    ['tasks-cli.ts', read('tasks-cli.ts')],
  ] as const) {
    assert.doesNotMatch(source, /handleShadowRoute|SanityShadowStore|FileShadowStore|MemoryShadowStore|shadow-api\.ts|shadow-store-sanity\.ts/, name)
  }

  assert.doesNotMatch(read('main.ts'), /QUICKSILVER_SHADOW_STORE/, 'the Sanity/file shadow switch is gone')
  assert.doesNotMatch(read('tasks-cli.ts'), /QUICKSILVER_SHADOW_STORE/, 'the task CLI cannot select a legacy shadow store')
  assert.doesNotMatch(read('console.html'), /\/api\/shadow/, 'the host console has no legacy shadow controls')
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
