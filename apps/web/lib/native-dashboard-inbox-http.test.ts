/**
 * The dashboard and inbox read models over decisions and entities, per tenant, over HTTP.
 *
 * Two browser sessions, one per tenant, call the real route handlers. Each
 * response carries only that tenant's decisions, entities and metrics; the
 * inbox's decision source is the same tenant's store. A cross-tenant decision id
 * answers 403 tenant-mismatch and an unknown id answers 404 not-found, so the
 * two cases stay distinguishable at the route boundary.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { digestToken } from '../../../packages/kernel/src/identity/tokens.ts'
import { setAuthorizationAuditAppender } from './authorization-audit-store.ts'
import { openNativeDecisionDomain } from './native-decision-store.ts'
import { openNativeEntityDomain } from './native-entity-store.ts'
import { openNativeOperatorStore } from './native-operator-store.ts'
import { OIDC_SESSION_COOKIE } from './oidc-browser-auth.ts'
import { digestAuthSecret, setOidcSessionStore, type OidcSessionStore, type OidcWebSession } from './oidc-session-store.ts'
import { resetWebRateLimits } from './route-guard.ts'

register('./route-test-loader.mjs', import.meta.url)

const ALPHA = 'tenant-alpha'
const BETA = 'tenant-beta'
const PRINCIPAL = 'entity-owner'
const ISSUER = 'https://idp.example.test'
const ROLES = ['intent-provider', 'supervisor', 'developer', 'viewer', 'auditor', 'tenant-admin']
const secrets: Record<string, string> = {
  [ALPHA]: `alpha-dashboard-session-${'a'.repeat(40)}`,
  [BETA]: `beta-dashboard-session-${'b'.repeat(40)}`,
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
    { id: PRINCIPAL, kind: 'human', tenantId: tenant, roles: ROLES, tokenDigest: digestToken(`dashboard-http-${tenant}-${'t'.repeat(32)}`) },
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

async function call(path: string, handler: Handler, cookie: string, params: Record<string, string> = {}): Promise<{ status: number; body: Json }> {
  const response = await handler(
    new Request(`https://app.example.test/api/${path.replace(/\[(\w+)\]/g, (_, key: string) => params[key] ?? key)}`, { headers: { cookie } }),
    { params: Promise.resolve(params) },
  )
  const text = await response.text()
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Json) }
}

function ids(values: unknown): string[] {
  return Array.isArray(values) ? values.map((value) => String((value as Json).id)) : []
}

before(async () => {
  const root = mkdtempSync(join(tmpdir(), 'qs-dashboard-http-'))
  roots.push(root)
  process.env.QUICKSILVER_NATIVE_DATA_DIR = root
  process.env.QUICKSILVER_MEMORY_DIR = join(root, 'memory')
  delete process.env.QUICKSILVER_NATIVE_API_URL
  delete process.env.QUICKSILVER_NATIVE_ASSERTION_KEY
  delete process.env.QUICKSILVER_NATIVE_API_TOKEN
  delete process.env.QUICKSILVER_READ_SOURCE
  delete process.env.QUICKSILVER_DECISION_SOURCE

  setOidcSessionStore(new TwoTenantSessions())
  setAuthorizationAuditAppender(async () => 'audit-dashboard-http')

  for (const tenant of [ALPHA, BETA]) {
    const decisions = openNativeDecisionDomain({ principalId: PRINCIPAL, tenantId: tenant })
    await decisions.repository.put(decisions.scope, {
      id: `decision-${tenant}`,
      type: 'decision',
      fields: { title: `${tenant} decision`, status: 'proposed', selectedAction: `act for ${tenant}`, riskLevel: 2 },
    })

    const entities = openNativeEntityDomain({ principalId: PRINCIPAL, tenantId: tenant })
    await entities.repository.put(entities.scope, {
      id: `person-${tenant}`, type: 'entity', fields: { kind: 'human', name: `${tenant} person` },
    })
    await entities.repository.put(entities.scope, {
      id: `agent-${tenant}`, type: 'entity', fields: { kind: 'agent', name: `${tenant} agent` },
    })

    const opened = openNativeOperatorStore({ principalId: PRINCIPAL, tenantId: tenant })
    await opened.repositories.MetricRepository.create(tenant, {
      name: `${tenant} metric`, value: 7, unit: 'count',
    }, { actorId: PRINCIPAL, id: `metric-${tenant}` })
  }

  handlers.queue = await load('operator/queue/route.ts', 'GET')
  handlers.calendar = await load('operator/calendar/route.ts', 'GET')
  handlers.reviews = await load('operator/reviews/route.ts', 'GET')
  handlers.overview = await load('dashboard/overview/route.ts', 'GET')
  handlers.inbox = await load('inbox/route.ts', 'GET')
  handlers.decision = await load('decisions/[id]/route.ts', 'GET')
})

test('each tenant sees only its own decisions, entities and metrics on the dashboard', async () => {
  for (const [tenant, other] of [[ALPHA, BETA], [BETA, ALPHA]] as const) {
    const cookie = deployAs(tenant)
    const response = await call('dashboard/overview', handlers.overview!, cookie)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const counts = response.body.decisionCounts as Json
    assert.equal(counts.total, 1)
    assert.deepEqual(ids(response.body.recentDecisions), [`decision-${tenant}`])
    assert.deepEqual(ids(response.body.metrics), [`metric-${tenant}`])
    assert.deepEqual(response.body.entities, { total: 2, byKind: { human: 1, agent: 1 }, truncated: false })
    assert.equal(JSON.stringify(response.body).includes(`decision-${other}`), false)
    assert.equal(JSON.stringify(response.body).includes(`metric-${other}`), false)
  }
})

test('the inbox decision source is the caller tenant, not the environment default', async () => {
  for (const [tenant, other] of [[ALPHA, BETA], [BETA, ALPHA]] as const) {
    const cookie = deployAs(tenant)
    const response = await call('inbox', handlers.inbox!, cookie)
    assert.equal(response.status, 200, JSON.stringify(response.body))
    const sources = response.body.sources as Array<{ id: string; status: string }>
    assert.equal(sources.find((source) => source.id === 'decisions')?.status, 'ok')
    const body = JSON.stringify(response.body)
    assert.equal(body.includes(`decision-${tenant}`), true, 'the tenant decision should be in the inbox')
    assert.equal(body.includes(`decision-${other}`), false, 'the other tenant decision must not appear')
  }
})

test('legacy Sanity selectors refuse operator and dashboard routes and mark inbox decisions unavailable', async () => {
  const cookie = deployAs(ALPHA)
  const routes: Array<[string, Handler]> = [
    ['operator/queue', handlers.queue!],
    ['operator/calendar', handlers.calendar!],
    ['operator/reviews', handlers.reviews!],
    ['dashboard/overview', handlers.overview!],
  ]
  for (const selector of ['QUICKSILVER_READ_SOURCE', 'QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_OPERATOR_SOURCE', 'QUICKSILVER_OPERATOR_STORE']) {
    const previous = process.env[selector]
    process.env[selector] = 'sanity'
    try {
      for (const [path, handler] of routes) {
        const response = await call(path, handler, cookie)
        assert.equal(response.status, 503, `${selector}: ${path}`)
        assert.equal(response.body.code, 'sanity-read-retired', `${selector}: ${path}`)
        assert.match(String(response.body.error), /sanity is retired|adapter has been retired/i, `${selector}: ${path}`)
      }
      const overview = await call('dashboard/overview', handlers.overview!, cookie)
      assert.equal(overview.status, 503)
      assert.equal(overview.body.code, 'sanity-read-retired')

      const detail = await call('decisions/[id]', handlers.decision!, cookie, { id: `decision-${ALPHA}` })
      assert.equal(detail.status, 503, `${selector}: decisions/[id]`)
      assert.equal(detail.body.code, 'sanity-read-retired', `${selector}: decisions/[id]`)

      const inbox = await call('inbox', handlers.inbox!, cookie)
      assert.equal(inbox.status, 200)
      const sources = inbox.body.sources as Array<{ id: string; status: string; reason?: string }>
      const decisions = sources.find((source) => source.id === 'decisions')
      assert.equal(decisions?.status, 'unavailable', `${selector}: inbox decisions`)
      assert.match(decisions?.reason ?? '', /sanity is retired|adapter has been retired/i, `${selector}: inbox decisions`)
      assert.equal((inbox.body.counts as Json).complete, false)
    } finally {
      if (previous === undefined) delete process.env[selector]
      else process.env[selector] = previous
    }
  }
})

test('a cross-tenant decision id answers 403 tenant-mismatch and an unknown id answers 404', async () => {
  const cookie = deployAs(ALPHA)
  const own = await call('decisions/[id]', handlers.decision!, cookie, { id: `decision-${ALPHA}` })
  assert.equal(own.status, 200)

  const foreign = await call('decisions/[id]', handlers.decision!, cookie, { id: `decision-${BETA}` })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.body.code, 'tenant-mismatch')

  const absent = await call('decisions/[id]', handlers.decision!, cookie, { id: 'decision-absent' })
  assert.equal(absent.status, 404)
  assert.equal(absent.body.code, 'not-found')
})
