import { test } from 'node:test'
import assert from 'node:assert/strict'
import { register as registerLoader } from 'node:module'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { register } from '../instrumentation.ts'
import { readBrowserSession } from './oidc-browser-auth.ts'
import { soleOperatorId } from './nqc-approval.ts'
import {
  LOCAL_SESSION_COOKIE,
  LocalIdentityError,
  ensureLocalIdentity,
  localOwnerId,
  readLocalSession,
  removeLocalIdentity,
  resolveLocalIdentityPath,
  startLocalSession,
} from './local-identity.ts'
// Lets Node import Next.js route modules: the "@/" alias and extensionless imports.
registerLoader('./route-test-loader.mjs', import.meta.url)

/**
 * Local identity is the clean-install path: this installation's owner, from
 * local key material, with no OIDC issuer, no Sanity project and no model key.
 * These tests hold the rules that make it safe:
 *
 *   - the owner is created once, is stable across calls, and the file is
 *     owner-only;
 *   - a local sign-in mints a session in the native store and the guard, the
 *     operator queue, the dashboard and the status route resolve that actor;
 *   - an OIDC deployment refuses local sign-in explicitly instead of offering a
 *     second way in, and a malformed owner record refuses instead of guessing;
 *   - deleting the key material ends the sessions it minted.
 */
const CREDENTIAL = /SANITY|SMTP|RESEND|OPENAI|ANTHROPIC|MODEL_API|CONTEXT_TOKEN|OIDC_CLIENT|OIDC_REDIRECT|GOOGLE/i

function cleanEnv(dir: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { QUICKSILVER_NATIVE_DATA_DIR: dir, NODE_ENV: 'test' }
  return env
}

async function withEnv<T>(vars: Record<string, string | undefined>, run: () => Promise<T> | T): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const key of Object.keys(process.env)) {
    if (CREDENTIAL.test(key) || key.startsWith('QUICKSILVER_') || key === 'OIDC_ISSUER' || key === 'NODE_ENV') {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
  }
  Object.assign(process.env, vars)
  try {
    return await run()
  } finally {
    for (const key of Object.keys(vars)) delete process.env[key]
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function cookieOf(response: Response): string {
  const header = response.headers.get('set-cookie') ?? ''
  const match = new RegExp(`${LOCAL_SESSION_COOKIE}=([A-Za-z0-9_-]+)`).exec(header)
  assert.ok(match, 'the sign-in response sets a session cookie')
  return `${LOCAL_SESSION_COOKIE}=${match[1]}`
}

test('the local owner is created once, stays stable, and is written owner-only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-local-identity-'))
  try {
    const env = cleanEnv(dir)
    const first = ensureLocalIdentity(env)
    assert.match(first.owner.id, /^local-owner-[0-9a-f]{16}$/)
    assert.equal(first.owner.keyId, first.owner.id.slice('local-owner-'.length))
    assert.equal(first.owner.tenantId, 'default')
    assert.deepEqual([...first.owner.roles], ['supervisor', 'tenant-admin'])
    assert.equal(first.owner.algorithm, 'ed25519')

    const path = resolveLocalIdentityPath(env)
    assert.equal(statSync(path).mode & 0o777, 0o600)
    const bytes = readFileSync(path, 'utf8')

    const second = ensureLocalIdentity(env)
    assert.equal(second.owner.id, first.owner.id)
    assert.equal(second.owner.createdAt, first.owner.createdAt)
    assert.equal(readFileSync(path, 'utf8'), bytes, 'a second call must not rewrite the record')
    assert.equal(localOwnerId(env), first.owner.id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a clean install signs in locally and every read surface resolves that actor', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-local-signin-'))
  try {
    await withEnv(cleanEnv(dir), async () => {
      const env = { ...process.env }
      const { GET: authStatus } = await import('../app/api/auth/status/route.ts')
      const { GET: operatorQueue } = await import('../app/api/operator/queue/route.ts')
      const { GET: dashboardOverview } = await import('../app/api/dashboard/overview/route.ts')
      const signIn = await startLocalSession(new Request('http://localhost/api/auth/local/start'), env)
      assert.equal(signIn.status, 303)
      const cookie = cookieOf(signIn)

      const session = await readBrowserSession(new Request('http://localhost/', { headers: { cookie } }), env)
      const owner = localOwnerId(process.env)
      assert.ok(owner)
      assert.deepEqual(session, {
        id: owner,
        kind: 'human',
        tenantId: 'default',
        roles: ['supervisor', 'tenant-admin'],
        displayName: 'Local owner',
      })

      const status = await authStatus(new Request('http://localhost/api/auth/status', { headers: { cookie } }))
      const statusBody = await status.json() as { signedIn?: boolean; principalId?: string; localSignInAvailable?: boolean }
      assert.equal(status.status, 200)
      assert.equal(statusBody.signedIn, true)
      assert.equal(statusBody.principalId, owner)
      assert.equal(statusBody.localSignInAvailable, true)

      const queue = await operatorQueue(new Request('http://localhost/api/operator/queue', { headers: { cookie } }))
      assert.equal(queue.status, 200, await queue.clone().text())

      const overview = await dashboardOverview(new Request('http://localhost/api/dashboard/overview', { headers: { cookie } }))
      assert.equal(overview.status, 200, await overview.clone().text())

      assert.equal(soleOperatorId(), owner, 'the local owner is the sole operator of this installation')
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an OIDC deployment refuses local sign-in with an explicit code and keeps booting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-local-oidc-'))
  try {
    await withEnv({ ...cleanEnv(dir), OIDC_ISSUER: 'https://accounts.example.test' }, async () => {
      assert.doesNotThrow(() => register())
      const response = await startLocalSession(
        new Request('http://localhost/api/auth/local/start'),
        { ...process.env, OIDC_ISSUER: 'https://accounts.example.test' },
      )
      assert.equal(response.status, 403)
      const body = await response.json() as { code?: string; error?: string }
      assert.equal(body.code, 'local-signin-disabled')
      assert.match(body.error ?? '', /OIDC issuer is configured/)
      assert.equal(readFileSyncSafe(resolveLocalIdentityPath(process.env)), null, 'a refused sign-in creates no owner')

      const session = await readBrowserSession(
        new Request('http://localhost/', { headers: { cookie: `${LOCAL_SESSION_COOKIE}=${'a'.repeat(43)}` } }),
        { ...process.env, OIDC_ISSUER: 'https://accounts.example.test' },
      )
      assert.equal(session, null)
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a non-loopback local sign-in is refused unless the operator allows it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-local-remote-'))
  try {
    const env = cleanEnv(dir)
    const refused = await startLocalSession(new Request('https://console.example.test/api/auth/local/start'), env)
    assert.equal(refused.status, 403)
    assert.equal((await refused.json() as { code?: string }).code, 'local-signin-remote-refused')

    const allowed = await startLocalSession(
      new Request('https://console.example.test/api/auth/local/start'),
      { ...env, QUICKSILVER_LOCAL_SIGNIN_ALLOW_REMOTE: '1' },
    )
    assert.equal(allowed.status, 303)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a malformed owner record refuses instead of guessing, and deleting it ends the session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-local-broken-'))
  try {
    const env = cleanEnv(dir)
    const path = resolveLocalIdentityPath(env)
    const good = ensureLocalIdentity(env)
    const signIn = await startLocalSession(new Request('http://localhost/api/auth/local/start'), env)
    const cookie = cookieOf(signIn)

    writeFileSync(path, '{"version":1}')
    assert.throws(() => ensureLocalIdentity(env), (error: unknown) => error instanceof LocalIdentityError && error.code === 'local-identity-malformed')
    const refused = await startLocalSession(new Request('http://localhost/api/auth/local/start'), env)
    assert.equal(refused.status, 503)
    assert.equal((await refused.json() as { code?: string }).code, 'local-identity-malformed')

    writeFileSync(path, JSON.stringify(good))
    const session = await readBrowserSession(new Request('http://localhost/', { headers: { cookie } }), env)
    assert.ok(session, 'restoring the record restores its sessions')

    removeLocalIdentity(env)
    assert.equal(await readBrowserSession(new Request('http://localhost/', { headers: { cookie } }), env), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function readFileSyncSafe(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}
