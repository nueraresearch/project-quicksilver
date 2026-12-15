import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { register } from '../instrumentation.ts'
import { nativeDataDir } from './native-store-dir.ts'
import { readSource } from './native-host.ts'
import { ensureDecisionProcess, openNativeDecisionDomain } from './native-decision-store.ts'
import { nativeOidcSessionStore, resolveOidcSessionStorePath } from './oidc-session-store.ts'
import { startOidcLogin } from './oidc-browser-auth.ts'
import { createNativeHost } from '../../../quicksilver/host/server.ts'
import { digestToken, parseNativeHostConfig } from '../../../quicksilver/host/config.ts'
import { legacySanitySelection } from '../../../quicksilver/engine/entityDirectory.ts'
import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'

/**
 * A clean install is the install with no third-party credential: no Sanity
 * project or token, no OIDC client, no SMTP relay, no model key. These tests
 * boot the server, open the native stores and resolve a local actor from that
 * state, and hold the two rules that make it safe:
 *
 *   - nothing third-party is required to boot or to serve native content;
 *   - a capability that truly needs a credential refuses at the point of use
 *     with an explicit answer, rather than failing the boot or pretending.
 */
const CREDENTIAL = /SANITY|OIDC|SMTP|RESEND|OPENAI|ANTHROPIC|MODEL_API|CONTEXT_TOKEN|GOOGLE|QUICKSILVER_/i

/** Run with every third-party credential removed, as on a clean install. */
async function withoutCredentials<T>(run: () => T | Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const key of Object.keys(process.env)) {
    if (!CREDENTIAL.test(key)) continue
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  const env = process.env as Record<string, string | undefined>
  const savedNodeEnv = env.NODE_ENV
  env.NODE_ENV = 'production'
  try {
    return await run()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    if (savedNodeEnv === undefined) delete env.NODE_ENV
    else env.NODE_ENV = savedNodeEnv
  }
}

test('the server starts with no Sanity, OIDC, SMTP or model credential set', async () => {
  await withoutCredentials(() => {
    assert.doesNotThrow(() => register())
  })
})

test('the startup module names no third-party credential, so boot cannot require one', () => {
  const source = readFileSync(new URL('../instrumentation.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /SANITY|SMTP|OIDC|RESEND|OPENAI|ANTHROPIC|API_KEY/)
})

test('the console reads its native store, not Sanity, when nothing is configured', () => {
  assert.equal(readSource({}).kind, 'native-local')
  assert.equal(readSource({ NODE_ENV: 'production' }).kind, 'native-local')
  assert.equal(readSource({ QUICKSILVER_DATA_DIR: 'data/native' }).kind, 'native-local')
})

test('the session store resolves a durable path with no session variable', () => {
  const saved = process.env.NODE_TEST_CONTEXT
  delete process.env.NODE_TEST_CONTEXT
  try {
    assert.equal(resolveOidcSessionStorePath({}), join(process.cwd(), 'data', 'native', 'oidc-sessions.jsonl'))
    assert.equal(resolveOidcSessionStorePath({ QUICKSILVER_NATIVE_DATA_DIR: '/tmp/qs-x' }), '/tmp/qs-x/oidc-sessions.jsonl')
  } finally {
    if (saved !== undefined) process.env.NODE_TEST_CONTEXT = saved
  }
})

test('the native data directory resolves without a credential or a data variable', () => {
  const dir = nativeDataDir({})
  assert.equal(dir, join(process.cwd(), 'data', 'native'))
  assert.ok(nativeDataDir({ QUICKSILVER_DATA_DIR: '/tmp/qs-explicit' }) === '/tmp/qs-explicit')
})

test('the decision domain serves its process definition on a clean install and a second call writes nothing new', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-credential-free-'))
  try {
    const env = { QUICKSILVER_NATIVE_DATA_DIR: dir, QUICKSILVER_PRINCIPALS: '' }
    const domain = openNativeDecisionDomain({ principalId: 'owner-local' }, env)
    assert.equal(domain.tenantId, 'default')
    const first = await ensureDecisionProcess(domain)
    const second = await ensureDecisionProcess(domain)
    assert.equal(second.id, first.id)
    const rows = await domain.repository.list(domain.scope, first.type)
    assert.equal(rows.filter((row) => row.id === first.id).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the session store is native: it saves, reads and revokes a session without any identity provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-credential-free-sessions-'))
  try {
    const path = join(dir, 'sessions.jsonl')
    const store = nativeOidcSessionStore(path)
    const now = new Date('2026-12-12T10:00:00.000Z')
    const session = {
      tokenDigest: 'a'.repeat(64),
      identity: { issuer: 'local', subject: 'owner-local' },
      principal: { id: 'owner-local', kind: 'human' as const, tenantId: 'default', roles: ['supervisor'], displayName: 'Owner' },
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    }
    await store.createSession(session)
    assert.equal((await store.getSession(session.tokenDigest, now))?.principal.id, 'owner-local')
    assert.equal(await store.revokeSession(session.tokenDigest, now), true)
    assert.equal(await store.getSession(session.tokenDigest, now), null)
    assert.equal(await store.revokeSession(session.tokenDigest, now), false)
    assert.equal(statSync(path).mode & 0o777, 0o600, 'the session file is owner-only')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the native host starts on native file storage with no provider credential or legacy Sanity selector', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-credential-free-host-'))
  try {
    await withoutCredentials(async () => {
      assert.equal(legacySanitySelection(process.env), null)
      const config = parseNativeHostConfig({
        dataDir: join(dir, 'data'),
        host: '127.0.0.1',
        port: 0,
        tokens: [{ digest: digestToken('clean-install-native-host-token'), tenantId: 'default', principalId: 'owner-local', human: true }],
      })
      const repository = new TenantRepository(new FileStore(config.dataDir))
      const host = createNativeHost({ config, repository })
      const { url } = await host.listen(0)
      try {
        assert.equal((await fetch(`${url}/healthz`)).status, 200)
        assert.equal((await fetch(`${url}/readyz`)).status, 200)
      } finally {
        await host.close()
      }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sign-in without an OIDC configuration refuses at the point of use, and the boot still ran', async () => {
  const response = await startOidcLogin(new Request('https://app.example.test/api/auth/oidc/start'), {})
  assert.equal(response.status, 303)
  const location = response.headers.get('location') ?? ''
  assert.match(location, /\/sign-in\?auth=failed/)
  assert.match(location, /ref=[0-9a-f]{8}/)
})
