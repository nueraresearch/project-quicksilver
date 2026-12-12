/**
 * Two tenants over HTTP, through the guarded console routes.
 *
 * The read-model suite proves the stores separate tenants. This suite proves the
 * route boundary does: two browser sessions, one per tenant, call the real route
 * handlers with their cookies, and each response carries only that tenant's
 * decisions, entities, operator queue, calendar and reviews, and shadow records.
 * A cross-tenant record id answers 403 `tenant-mismatch`, not 404 and not an
 * empty body.
 *
 * The environment holds no Sanity, SMTP or model variable, and the native host
 * is not configured, so every route reads the in-process native store. Sign-in
 * sessions are minted in the session store the way the OIDC callback mints them;
 * the cookie path, the allowlist check and the permission check are real.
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
import { shadowCreate } from './native-shadow.ts'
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
  [ALPHA]: `alpha-browser-session-${'a'.repeat(40)}`,
  [BETA]: `beta-browser-session-${'b'.repeat(40)}`,
}

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

class TwoTenantSessions implements OidcSessionStore {
  private readonly byDigest = new Map<string, OidcWebSession>()
  constructor() {
    for (const tenant of [ALPHA, BETA]) {
      const identity = { issuer: ISSUER, subject: `subject-${tenant}` }
      this.byDigest.set(digestAuthSecret(secrets[tenant]), {
        tokenDigest: digestAuthSecret(secrets[tenant]),
        identity,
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

/** Put the process in one tenant's deployment, signed in as that tenant. */
function deployAs(tenant: string): { cookie: string } {
  process.env.QUICKSILVER_TENANT_ID = tenant
  process.env.QUICKSILVER_PRINCIPALS = JSON.stringify([
    { id: PRINCIPAL, kind: 'human', tenantId: tenant, roles: ROLES, tokenDigest: digestToken(`http-tenant-isolation-${tenant}-${'t'.repeat(32)}`) },
  ])
  process.env.QUICKSILVER_OIDC_USERS = JSON.stringify([
    { issuer: ISSUER, subject: `subject-${tenant}`, tenantId: tenant, principalId: PRINCIPAL, roles: ROLES, displayName: 'Owner' },
  ])
  resetWebRateLimits()
  return { cookie: `${OIDC_SESSION_COOKIE}=${secrets[tenant]}` }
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
    new Request(`https://app.example.test/api/${path.replace(/\[(\w+)\]/g, (_, key: string) => params[key] ?? key)}`, {
      headers: { cookie },
    }),
    { params: Promise.resolve(params) },
  )
  const text = await response.text()
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Json) }
}

function ids(values: unknown): string[] {
  return Array.isArray(values) ? values.map((value) => String((value as Json).id)) : []
}

let root = ''

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'qs-tenant-http-'))
  roots.push(root)
  process.env.QUICKSILVER_NATIVE_DATA_DIR = root
  process.env.QUICKSILVER_MEMORY_DIR = join(root, 'memory')
  delete process.env.QUICKSILVER_NATIVE_API_URL
  delete process.env.QUICKSILVER_NATIVE_ASSERTION_KEY
  delete process.env.QUICKSILVER_NATIVE_API_TOKEN
  delete process.env.QUICKSILVER_READ_SOURCE
  delete process.env.QUICKSILVER_DECISION_SOURCE

  setOidcSessionStore(new TwoTenantSessions())
  setAuthorizationAuditAppender(async () => 'audit-http-test')

  // Seed the same root for both tenants, with distinct ids and titles.
  for (const tenant of [ALPHA, BETA]) {
    const decisions = openNativeDecisionDomain({ principalId: PRINCIPAL, tenantId: tenant })
    await decisions.repository.put(decisions.scope, {
      id: `decision-${tenant}`,
      type: 'decision',
      fields: { title: `${tenant} decision`, status: 'proposed', selectedAction: `act for ${tenant}`, riskLevel: 2 },
    })
    const entities = openNativeEntityDomain({ principalId: PRINCIPAL, tenantId: tenant })
    await entities.repository.put(entities.scope, {
      id: `entity-${tenant}`,
      type: 'entity',
      fields: { kind: 'human', name: `${tenant} person` },
    })

    const opened = openNativeOperatorStore({ principalId: PRINCIPAL, tenantId: tenant })
    const actor = { actorId: PRINCIPAL }
    await opened.repositories.CommitmentRepository.create(tenant, {
      title: `${tenant} commitment`, direction: 'i-owe', status: 'open', dueAt: '2026-06-02T00:00:00.000Z',
    }, { ...actor, id: `commitment-${tenant}` })
    await opened.repositories.ScheduledItemRepository.create(tenant, {
      title: `${tenant} calendar item`, kind: 'meeting', startsAt: '2026-06-03T09:00:00.000Z', status: 'upcoming',
    }, { ...actor, id: `scheduled-${tenant}` })
    await opened.repositories.OperatorReviewRepository.create(tenant, {
      title: `${tenant} review`, cadence: 'daily', periodStart: '2026-06-01T00:00:00.000Z',
      periodEnd: '2026-06-01T23:59:59.999Z', summary: `${tenant} summary`, highlights: [], metrics: {},
      decisions: [], commitments: [], generatedAt: '2026-06-02T00:00:00.000Z', generatedBy: PRINCIPAL,
    }, { ...actor, id: `review-${tenant}` })

    await shadowCreate({ principalId: PRINCIPAL, principalKind: 'human', tenantId: tenant }, {
      department: 'operations',
      description: `${tenant} shadow recommendation`,
      kernel: { recommendation: 'request-approval', riskLevel: 2 },
    }, `shadow-${tenant}`)
  }

  handlers.decisions = await load('decisions/route.ts', 'GET')
  handlers.decision = await load('decisions/[id]/route.ts', 'GET')
  handlers.entities = await load('entities/route.ts', 'GET')
  handlers.queue = await load('operator/queue/route.ts', 'GET')
  handlers.calendar = await load('operator/calendar/route.ts', 'GET')
  handlers.reviews = await load('operator/reviews/route.ts', 'GET')
  handlers.shadow = await load('shadow/route.ts', 'GET')
  handlers.shadowOne = await load('shadow/[id]/route.ts', 'GET')
})

test('no Sanity, SMTP or model variable is set for this suite', () => {
  const leaked = Object.keys(process.env).filter((key) => /SANITY|SMTP|MODEL|OPENAI|ANTHROPIC|RESEND|OIDC_CLIENT/.test(key))
  assert.deepEqual(leaked, [])
})

test('each signed-in tenant sees only its own decisions, entities, operator and shadow data over HTTP', async () => {
  for (const [tenant, other] of [[ALPHA, BETA], [BETA, ALPHA]] as const) {
    const { cookie } = deployAs(tenant)

    const decisions = await call('decisions', handlers.decisions!, cookie)
    assert.equal(decisions.status, 200)
    assert.deepEqual(ids(decisions.body.decisions), [`decision-${tenant}`])

    const entities = await call('entities', handlers.entities!, cookie)
    assert.equal(entities.status, 200)
    assert.deepEqual(ids(entities.body.entities), [`entity-${tenant}`])

    const queue = await call('operator/queue', handlers.queue!, cookie)
    assert.equal(queue.status, 200)
    const buckets = queue.body.buckets as Json
    assert.deepEqual(ids(buckets.needsDecision), [`decision-${tenant}`])
    assert.deepEqual(ids(buckets.needsAction), [`commitment-${tenant}`])

    const calendar = await call('operator/calendar?from=2026-06-01T00:00:00.000Z&to=2026-06-30T00:00:00.000Z', handlers.calendar!, cookie)
    assert.equal(calendar.status, 200)
    assert.deepEqual(ids(calendar.body.items), [`scheduled-${tenant}`])

    const reviews = await call('operator/reviews', handlers.reviews!, cookie)
    assert.equal(reviews.status, 200)
    assert.deepEqual(ids(reviews.body.reviews), [`review-${tenant}`])

    const shadow = await call('shadow', handlers.shadow!, cookie)
    assert.equal(shadow.status, 200)
    assert.deepEqual(ids(shadow.body.records), [`shadow-${tenant}`])

    // The other tenant's rows are absent, not blanked: the list is exactly this tenant's.
    assert.equal(JSON.stringify(decisions.body).includes(`decision-${other}`), false)
    assert.equal(JSON.stringify(shadow.body).includes(`shadow-${other}`), false)
  }
})

test('a cross-tenant decision id answers 403 tenant-mismatch, not 404', async () => {
  const { cookie } = deployAs(ALPHA)
  const own = await call('decisions/[id]', handlers.decision!, cookie, { id: `decision-${ALPHA}` })
  assert.equal(own.status, 200)
  assert.equal((own.body as Json).id, `decision-${ALPHA}`)

  const foreign = await call('decisions/[id]', handlers.decision!, cookie, { id: `decision-${BETA}` })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.body.code, 'tenant-mismatch')
  assert.match(String(foreign.body.error), /belongs to tenant tenant-beta/)

  // An id that exists nowhere is still a 404, so the two answers cannot be confused.
  const absent = await call('decisions/[id]', handlers.decision!, cookie, { id: 'decision-absent' })
  assert.equal(absent.status, 404)
  assert.equal(absent.body.code, 'not-found')
})

test('a cross-tenant shadow id answers 403 tenant-mismatch over HTTP', async () => {
  const { cookie } = deployAs(ALPHA)
  const own = await call('shadow/[id]', handlers.shadowOne!, cookie, { id: `shadow-${ALPHA}` })
  assert.equal(own.status, 200)

  const foreign = await call('shadow/[id]', handlers.shadowOne!, cookie, { id: `shadow-${BETA}` })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.body.code, 'tenant-mismatch')
})

test('a session for one tenant is refused when the deployment serves another tenant', async () => {
  deployAs(BETA)
  // Present tenant alpha's cookie while the deployment serves tenant beta.
  const response = await handlers.decisions!(
    new Request('https://app.example.test/api/decisions', { headers: { cookie: `${OIDC_SESSION_COOKIE}=${secrets[ALPHA]}` } }),
    { params: Promise.resolve({}) },
  )
  const body = (await response.json()) as Json
  assert.equal(response.status, 401, JSON.stringify(body))
  assert.equal(body.code, 'unauthenticated')
})
