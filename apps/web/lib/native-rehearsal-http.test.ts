/**
 * The cutover rehearsal report over HTTP, two tenants at a time.
 *
 * The reports are the real artifacts of two real rehearsal runs, not fixtures:
 * `before` runs `scripts/native-migration-rehearsal-native.ts` once per tenant
 * against a fresh native store and writes the passing audit. The routes then
 * read them with a signed-in session per tenant: each tenant sees only its own
 * report, a cross-tenant report id answers 403 tenant-mismatch, and an id that
 * exists nowhere answers 404, so the two cases stay distinguishable.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { digestToken } from '../../../packages/kernel/src/identity/tokens.ts'
import { setAuthorizationAuditAppender } from './authorization-audit-store.ts'
import { OIDC_SESSION_COOKIE } from './oidc-browser-auth.ts'
import { digestAuthSecret, setOidcSessionStore, type OidcSessionStore, type OidcWebSession } from './oidc-session-store.ts'
import { resetWebRateLimits } from './route-guard.ts'

register('./route-test-loader.mjs', import.meta.url)

const ALPHA = 'tenant-alpha'
const BETA = 'tenant-beta'
const PRINCIPAL = 'rehearsal-reader'
const ISSUER = 'https://idp.example.test'
const ROLES = ['intent-provider', 'supervisor', 'developer', 'viewer', 'auditor', 'tenant-admin']
const secrets: Record<string, string> = {
  [ALPHA]: `alpha-rehearsal-session-${'a'.repeat(40)}`,
  [BETA]: `beta-rehearsal-session-${'b'.repeat(40)}`,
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
        principal: { id: PRINCIPAL, kind: 'human', tenantId: tenant, roles: ROLES, displayName: 'Reader' },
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
    { id: PRINCIPAL, kind: 'human', tenantId: tenant, roles: ROLES, tokenDigest: digestToken(`rehearsal-http-${tenant}-${'t'.repeat(32)}`) },
  ])
  process.env.QUICKSILVER_OIDC_USERS = JSON.stringify([
    { issuer: ISSUER, subject: `subject-${tenant}`, tenantId: tenant, principalId: PRINCIPAL, roles: ROLES, displayName: 'Reader' },
  ])
  resetWebRateLimits()
  return `${OIDC_SESSION_COOKIE}=${secrets[tenant]}`
}

type Handler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>
type Json = Record<string, unknown>

const handlers: Record<string, Handler> = {}
const reportIds: Record<string, string> = {}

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

before(async () => {
  const base = mkdtempSync(join(tmpdir(), 'qs-rehearsal-http-'))
  roots.push(base)
  const reports = join(base, 'reports')
  process.env.QUICKSILVER_NATIVE_REHEARSAL_DIR = reports
  delete process.env.QUICKSILVER_NATIVE_API_URL
  delete process.env.QUICKSILVER_NATIVE_ASSERTION_KEY
  delete process.env.QUICKSILVER_NATIVE_API_TOKEN
  delete process.env.QUICKSILVER_READ_SOURCE

  setOidcSessionStore(new TwoTenantSessions())
  setAuthorizationAuditAppender(async () => 'audit-rehearsal-http')

  // Two real rehearsal runs, one per tenant, over fresh native stores.
  for (const tenant of [ALPHA, BETA]) {
    const result = spawnSync(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', 'scripts/native-migration-rehearsal-native.ts', '--root', join(base, `store-${tenant}`), '--tenant', tenant, '--report', reports],
      { encoding: 'utf8', cwd: process.cwd() },
    )
    assert.equal(result.status, 0, `${tenant}: ${result.stdout}${result.stderr}`)
    const files = readdirSync(join(reports, 'rehearsal-reports', tenant))
    assert.equal(files.length, 1, `${tenant} wrote one report`)
    reportIds[tenant] = files[0].replace(/\.json$/, '')
  }
  assert.notEqual(reportIds[ALPHA], reportIds[BETA], 'two tenants never share a report id')

  handlers.list = await load('rehearsal/route.ts', 'GET')
  handlers.report = await load('rehearsal/[id]/route.ts', 'GET')
})

test('each tenant lists only its own rehearsal report', async () => {
  for (const [tenant, other] of [[ALPHA, BETA], [BETA, ALPHA]] as const) {
    const cookie = deployAs(tenant)
    const listed = await call('rehearsal', handlers.list!, cookie)
    assert.equal(listed.status, 200, JSON.stringify(listed.body))
    const reports = listed.body.reports as Json[]
    assert.deepEqual(reports.map((row) => row.id), [reportIds[tenant]])
    assert.equal(reports[0]!.tenantId, tenant)
    assert.equal(reports[0]!.domainCount, 20)
    assert.equal(reports[0]!.absentFieldCount, 0)
    assert.equal((reports[0]!.total as Json).count, 77)
    assert.equal(JSON.stringify(listed.body).includes(reportIds[other]!), false)
  }
})

test('the report carries every domain count and digest the rehearsal computed', async () => {
  const cookie = deployAs(ALPHA)
  const own = await call('rehearsal/[id]', handlers.report!, cookie, { id: reportIds[ALPHA]! })
  assert.equal(own.status, 200, JSON.stringify(own.body))
  const report = own.body.report as Json
  const domains = report.domains as Json[]
  assert.deepEqual(domains.map((row) => row.domain), [
    'organization', 'capabilities', 'policies', 'entities', 'departments', 'objectives',
    'workflows', 'evidence', 'decisions',
    'decision.policy-snapshots', 'decision.approvals', 'decision.audit', 'decision.rollbacks',
    'decision.process-definitions',
    'operator.commitments', 'operator.scheduled-items', 'operator.reviews', 'operator.metrics', 'operator.experiments',
    'host.shadow',
  ])
  assert.deepEqual(report.absentFields, [])
  assert.equal((report.total as Json).count, domains.reduce((sum, row) => sum + Number(row.count), 0))
  // Counts are exact. The deterministic lifecycle fixture gives the approval,
  // audit and rollback stores real rows; a store with no rows still reports 0
  // on both sides rather than being left out.
  const expectedCounts: Record<string, number> = {
    organization: 1,
    capabilities: 10,
    policies: 6,
    entities: 18,
    departments: 6,
    objectives: 3,
    workflows: 2,
    evidence: 6,
    decisions: 3,
    'decision.policy-snapshots': 3,
    'decision.approvals': 2,
    'decision.audit': 9,
    'decision.rollbacks': 1,
    'decision.process-definitions': 1,
    'operator.commitments': 1,
    'operator.scheduled-items': 1,
    'operator.reviews': 1,
    'operator.metrics': 1,
    'operator.experiments': 1,
    'host.shadow': 1,
  }
  for (const [domain, expected] of Object.entries(expectedCounts)) {
    const row = domains.find((candidate) => candidate.domain === domain)
    assert.equal(row?.count, expected, `${domain} count`)
  }
  for (const row of domains) {
    assert.equal(row.count, row.sourceCount)
    assert.match(String(row.digest), /^sha256:[0-9a-f]{64}$/)
    assert.equal(row.digest, row.sourceDigest)
  }
})

test('a cross-tenant report id answers 403 tenant-mismatch, and an unknown id answers 404', async () => {
  const cookie = deployAs(ALPHA)
  const foreign = await call('rehearsal/[id]', handlers.report!, cookie, { id: reportIds[BETA]! })
  assert.equal(foreign.status, 403)
  assert.equal(foreign.body.code, 'tenant-mismatch')

  const absent = await call('rehearsal/[id]', handlers.report!, cookie, { id: 'rehearsal-0000000000000000' })
  assert.equal(absent.status, 404)
  assert.equal(absent.body.code, 'unknown-record')
})

test('a session for one tenant is refused when the deployment serves another tenant', async () => {
  deployAs(BETA)
  const response = await handlers.list!(
    new Request('https://app.example.test/api/rehearsal', { headers: { cookie: `${OIDC_SESSION_COOKIE}=${secrets[ALPHA]}` } }),
    { params: Promise.resolve({}) },
  )
  assert.equal(response.status, 401)
})
