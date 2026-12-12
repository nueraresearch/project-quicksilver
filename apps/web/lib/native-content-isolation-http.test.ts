/**
 * The native Studio replacement over HTTP, two tenants at a time.
 *
 * The console Content workspace is the replacement for Sanity Studio, and the
 * seed writes the same native store. This suite drives the real content routes
 * with a signed-in session per tenant: each tenant lists and reads only its own
 * records, a record another tenant owns answers 403 tenant-mismatch, and an id
 * that exists nowhere answers 404 not-found, so the two cases stay distinct.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { digestToken } from '../../../packages/kernel/src/identity/tokens.ts'
import { createHostContentStore } from '../../../quicksilver/host/content-store.ts'
import { setAuthorizationAuditAppender } from './authorization-audit-store.ts'
import { OIDC_SESSION_COOKIE } from './oidc-browser-auth.ts'
import { digestAuthSecret, setOidcSessionStore, type OidcSessionStore, type OidcWebSession } from './oidc-session-store.ts'
import { resetWebRateLimits } from './route-guard.ts'

register('./route-test-loader.mjs', import.meta.url)

const ALPHA = 'tenant-alpha'
const BETA = 'tenant-beta'
const PRINCIPAL = 'entity-owner'
const ISSUER = 'https://idp.example.test'
const ROLES = ['intent-provider', 'supervisor', 'developer', 'viewer', 'auditor', 'tenant-admin']
const STORE = 'qs_entities'
const secrets: Record<string, string> = {
  [ALPHA]: `alpha-content-session-${'a'.repeat(40)}`,
  [BETA]: `beta-content-session-${'b'.repeat(40)}`,
}

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

class TwoTenantSessions implements OidcSessionStore {
  private readonly byDigest = new Map<string, OidcWebSession>()
  constructor() {
    for (const tenant of [ALPHA, BETA]) {
      const digest = digestAuthSecret(secrets[tenant])
      this.byDigest.set(digest, {
        tokenDigest: digest,
        identity: { issuer: ISSUER, subject: `subject-${tenant}` },
        principal: { id: PRINCIPAL, kind: 'human', tenantId: tenant, roles: ROLES, displayName: 'Owner' },
        createdAt: new Date('2026-12-01T00:00:00.000Z').toISOString(),
        expiresAt: '2099-01-01T00:00:00.000Z',
      })
    }
  }

  async createLoginTransaction(): Promise<void> {}
  async consumeLoginTransaction(): Promise<null> { return null }
  async createSession(session: OidcWebSession): Promise<void> { this.byDigest.set(session.tokenDigest, session) }
  async getSession(digest: string, now: Date): Promise<OidcWebSession | null> {
    const session = this.byDigest.get(digest)
    if (session === undefined || session.revokedAt || Date.parse(session.expiresAt) <= now.getTime()) return null
    return session
  }
  async revokeSession(): Promise<boolean> { return true }
}

function deployAs(tenant: string): string {
  process.env.QUICKSILVER_TENANT_ID = tenant
  process.env.QUICKSILVER_PRINCIPALS = JSON.stringify([
    { id: PRINCIPAL, kind: 'human', tenantId: tenant, roles: ROLES, tokenDigest: digestToken(`content-http-${tenant}-${'t'.repeat(32)}`) },
  ])
  process.env.QUICKSILVER_OIDC_USERS = JSON.stringify([
    { issuer: ISSUER, subject: `subject-${tenant}`, tenantId: tenant, principalId: PRINCIPAL, roles: ROLES, displayName: 'Owner' },
  ])
  resetWebRateLimits()
  return `${OIDC_SESSION_COOKIE}=${secrets[tenant]}`
}

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>
type Json = Record<string, unknown>

const handlers: Record<string, Handler> = {}

async function load(path: string, name: string): Promise<Handler> {
  const mod = (await import(new URL(`../app/api/${path}`, import.meta.url).href)) as Record<string, unknown>
  const handler = mod[name]
  assert.equal(typeof handler, 'function', `${path} must export ${name}`)
  return handler as Handler
}

async function call(path: string, handler: Handler, cookie: string, params: Record<string, string> = {}, method = 'GET', body?: unknown): Promise<{ status: number; body: Json }> {
  const response = await handler(
    new Request(`https://app.example.test/api/${path.replace(/\[(\w+)\]/g, (_, key: string) => params[key] ?? key)}`, {
      method,
      headers: { cookie, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve(params) },
  )
  const text = await response.text()
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Json) }
}

function ids(values: unknown): string[] {
  return Array.isArray(values) ? values.map((value) => String((value as Json).id)) : []
}

before(async () => {
  const root = mkdtempSync(join(tmpdir(), 'qs-content-http-'))
  roots.push(root)
  process.env.QUICKSILVER_NATIVE_DATA_DIR = root
  delete process.env.QUICKSILVER_NATIVE_API_URL
  delete process.env.QUICKSILVER_NATIVE_ASSERTION_KEY
  delete process.env.QUICKSILVER_NATIVE_API_TOKEN
  delete process.env.QUICKSILVER_READ_SOURCE
  delete process.env.QUICKSILVER_DECISION_SOURCE

  setOidcSessionStore(new TwoTenantSessions())
  setAuthorizationAuditAppender(async () => 'audit-content-http')

  // The same native content store the seed and the host write.
  const content = createHostContentStore(root)
  for (const tenant of [ALPHA, BETA]) {
    await content.create(tenant, STORE, { name: `${tenant} person`, kind: 'human' }, 'entity-seed', `record-${tenant}`)
  }

  handlers.list = await load('content/[store]/route.ts', 'GET')
  handlers.record = await load('content/[store]/[id]/route.ts', 'GET')
  handlers.update = await load('content/[store]/[id]/route.ts', 'POST')
})

test('each tenant lists and reads only its own content records', async () => {
  for (const [tenant, other] of [[ALPHA, BETA], [BETA, ALPHA]] as const) {
    const cookie = deployAs(tenant)
    const list = await call('content/[store]', handlers.list!, cookie, { store: STORE })
    assert.equal(list.status, 200, JSON.stringify(list.body))
    assert.deepEqual(ids(list.body.records), [`record-${tenant}`])
    assert.equal(JSON.stringify(list.body).includes(`record-${other}`), false)

    const own = await call('content/[store]/[id]', handlers.record!, cookie, { store: STORE, id: `record-${tenant}` })
    assert.equal(own.status, 200)
    assert.equal((own.body.record as Json).id, `record-${tenant}`)
  }
})

test('a cross-tenant content record answers 403 tenant-mismatch, and an unknown id answers 404', async () => {
  const cookie = deployAs(ALPHA)
  const foreign = await call('content/[store]/[id]', handlers.record!, cookie, { store: STORE, id: `record-${BETA}` })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.body.code, 'tenant-mismatch')

  const absent = await call('content/[store]/[id]', handlers.record!, cookie, { store: STORE, id: 'record-absent' })
  assert.equal(absent.status, 404)
  assert.equal(absent.body.code, 'unknown-record')

  const foreignUpdate = await call(
    'content/[store]/[id]',
    handlers.update!,
    cookie,
    { store: STORE, id: `record-${BETA}` },
    'POST',
    { fields: { name: 'Taken over' }, expectedRevision: 1 },
  )
  assert.equal(foreignUpdate.status, 403)
  assert.equal(foreignUpdate.body.code, 'tenant-mismatch')
})

test('a session for one tenant is refused when the deployment serves another tenant', async () => {
  deployAs(BETA)
  const response = await handlers.list!(
    new Request(`https://app.example.test/api/content/${STORE}`, { headers: { cookie: `${OIDC_SESSION_COOKIE}=${secrets[ALPHA]}` } }),
    { params: Promise.resolve({ store: STORE }) },
  )
  assert.equal(response.status, 401)
})
