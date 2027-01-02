/**
 * Governor authority console route tests (authentication boundary).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'

import { digestToken } from '../../../packages/kernel/src/identity/tokens.ts'
import { verifyAuthorityAssertion } from '../../../quicksilver/host/authority-assertion.ts'
import { GOVERNOR_AUTHORITY_PRINCIPAL, GOVERNOR_AUTHORITY_ACTIONS, handleGovernorAuthority } from './governor-authority.ts'
import { readOidcBrowserSession, type BrowserSessionPrincipal } from './oidc-browser-auth.ts'

const KEY = `governor-console-assertion-key-${'k'.repeat(32)}`
const HOST_URL = 'http://127.0.0.1:8788'
const AUTHORITY_KEY_ID = 'console-authority-key-1'
const AUTHORITY_PAIR = generateKeyPairSync('ed25519')
const AUTHORITY_PRIVATE_KEY = AUTHORITY_PAIR.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const AUTHORITY_PUBLIC_KEY = AUTHORITY_PAIR.publicKey.export({ type: 'spki', format: 'pem' }).toString()

const OIDC_ENV = {
  OIDC_ISSUER: 'https://idp.example.test',
  OIDC_CLIENT_ID: 'quicksilver-console',
  OIDC_CLIENT_SECRET: 'client-secret-value',
  OIDC_REDIRECT_URI: 'https://console.example.test/api/auth/oidc/callback',
  QUICKSILVER_OIDC_USERS: JSON.stringify([{
    issuer: 'https://idp.example.test',
    subject: 'subject-jeremy',
    tenantId: 'default',
    principalId: 'jeremy-bebe',
    roles: ['supervisor'],
    displayName: 'Jeremy Beebe',
  }]),
  QUICKSILVER_TENANT_ID: 'default',
  QUICKSILVER_NATIVE_API_URL: HOST_URL,
  QUICKSILVER_NATIVE_ASSERTION_KEY: KEY,
  QUICKSILVER_NATIVE_AUTHORITY_SIGNING_KEY: AUTHORITY_PRIVATE_KEY,
  QUICKSILVER_NATIVE_AUTHORITY_KEY_ID: AUTHORITY_KEY_ID,
}

const STATIC_TOKEN = `console-supervisor-token-${'s'.repeat(30)}`
const SHARED_TOKEN = 'shared-supervisor-token-'.padEnd(48, 'q')
const STATIC_ENV = {
  QUICKSILVER_PRINCIPALS: JSON.stringify([
    { id: 'entity-ana', kind: 'human', tenantId: 'default', roles: ['supervisor'], tokenDigest: digestToken(STATIC_TOKEN) },
    { id: 'entity-nobody', kind: 'human', tenantId: 'default', roles: [], tokenDigest: digestToken(`nobody-${'n'.repeat(30)}`) },
  ]),
  QUICKSILVER_TENANT_ID: 'default',
  NQC_SUPERVISOR_TOKEN: SHARED_TOKEN,
  NQC_SUPERVISOR_ID: 'entity-sole',
}

const JEREMY_SESSION: BrowserSessionPrincipal = {
  id: GOVERNOR_AUTHORITY_PRINCIPAL,
  kind: 'human',
  tenantId: 'default',
  roles: ['supervisor'],
  displayName: 'Jeremy Beebe',
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('https://console.example.test/api/governor/authority', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

const BOOTSTRAP = { action: 'bootstrap-charter', charter: { charterId: 'charter-demo' }, justification: 'Bootstrap under OIDC authority.' }

test('governor authority route: OIDC is mandatory; unconfigured OIDC refuses every action including bootstrap', async () => {
  let fetched = false
  const fakeFetch = (async () => { fetched = true; return new Response('{}') }) as unknown as typeof fetch
  const noOidc = { QUICKSILVER_NATIVE_API_URL: HOST_URL, QUICKSILVER_NATIVE_ASSERTION_KEY: KEY }
  const response = await handleGovernorAuthority(post(BOOTSTRAP), noOidc, {
    readOidcSession: async () => JEREMY_SESSION,
    fetch: fakeFetch,
  })
  assert.equal(response.status, 401)
  assert.equal(((await response.json()) as { code: string }).code, 'governor-oidc-unavailable')
  assert.equal(fetched, false)

  // A local session cookie never stands in for OIDC, even when OIDC is configured.
  const localOnly = await readOidcBrowserSession(
    new Request('https://console.example.test/api/governor/authority', {
      headers: { cookie: `quicksilver-local-session=${'l'.repeat(40)}` },
    }),
    OIDC_ENV,
  )
  assert.equal(localOnly, null)
})

test('governor authority route: pasted tokens, the shared supervisor token, and unauthenticated calls are refused', async () => {
  let fetched = false
  const fakeFetch = (async () => { fetched = true; return new Response('{}') }) as unknown as typeof fetch
  const deps = { readOidcSession: async () => JEREMY_SESSION, fetch: fakeFetch }

  // No credential and no browser session.
  const none = await handleGovernorAuthority(post(BOOTSTRAP), OIDC_ENV, { readOidcSession: async () => null, fetch: fakeFetch })
  assert.equal(none.status, 401)

  // A pasted per-person token, even a valid supervisor token, is refused.
  const pasted = await handleGovernorAuthority(post(BOOTSTRAP, { authorization: `Bearer ${STATIC_TOKEN}` }), { ...OIDC_ENV, ...STATIC_ENV }, deps)
  assert.equal(pasted.status, 403)
  assert.equal(((await pasted.json()) as { code: string }).code, 'governor-oidc-required')

  // The shared supervisor token is refused.
  const shared = await handleGovernorAuthority(
    post(BOOTSTRAP, { authorization: `Bearer ${SHARED_TOKEN}` }),
    { ...OIDC_ENV, NQC_SUPERVISOR_TOKEN: SHARED_TOKEN, NQC_SUPERVISOR_ID: 'entity-sole' },
    deps,
  )
  assert.equal(shared.status, 403)
  assert.equal(((await shared.json()) as { code: string }).code, 'governor-oidc-required')

  // An unknown pasted token is 401.
  const unknown = await handleGovernorAuthority(post(BOOTSTRAP, { authorization: 'Bearer not-a-known-token' }), { ...OIDC_ENV, ...STATIC_ENV }, deps)
  assert.equal(unknown.status, 401)
  assert.equal(fetched, false)
})

test('governor authority route: only an OIDC session mapped to jeremy-bebe is accepted, and the host receives a governor assertion', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init === undefined ? {} : { init }) })
    return new Response(JSON.stringify({ result: { version: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch

  // A different OIDC-authenticated human is refused.
  const other = await handleGovernorAuthority(post(BOOTSTRAP), OIDC_ENV, {
    readOidcSession: async () => ({ ...JEREMY_SESSION, id: 'entity-other' }),
    fetch: fakeFetch,
  })
  assert.equal(other.status, 403)
  assert.equal(calls.length, 0)

  // The mapped authority principal succeeds and the host receives an assertion, never a static token.
  const ok = await handleGovernorAuthority(post(BOOTSTRAP), OIDC_ENV, {
    readOidcSession: async () => JEREMY_SESSION,
    fetch: fakeFetch,
  })
  assert.equal(ok.status, 200)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.url, `${HOST_URL}/api/governor/actions`)
  const headers = calls[0]!.init?.headers as Record<string, string>
  assert.match(headers.authorization, /^Bearer qsa2\./)
  const assertion = headers.authorization.replace(/^Bearer /, '')
  const sentBody = String(calls[0]!.init?.body)
  const verified = verifyAuthorityAssertion(assertion, {
    keys: [{ keyId: AUTHORITY_KEY_ID, publicKey: AUTHORITY_PUBLIC_KEY, status: 'active' }],
    method: 'POST',
    path: '/api/governor/actions',
    body: sentBody,
    allowedTenants: ['governor'],
  })
  assert.equal(verified.ok, true)
  assert.deepEqual(verified.ok ? verified.principal : null, {
    tenantId: 'governor',
    principalId: 'jeremy-bebe',
    human: true,
  })
  const parsedBody = JSON.parse(sentBody) as { action: string; justification: string }
  assert.equal(parsedBody.action, 'bootstrap-charter')
  assert.equal(parsedBody.justification, BOOTSTRAP.justification)
  assert.equal('principal' in parsedBody, false)
  assert.equal('role' in parsedBody, false)
})

test('governor authority route: forged body identity fields and non-authority actions are refused before the host call', async () => {
  let fetched = false
  const fakeFetch = (async () => { fetched = true; return new Response('{}') }) as unknown as typeof fetch
  const deps = { readOidcSession: async () => JEREMY_SESSION, fetch: fakeFetch }

  for (const field of ['principal', 'principalId', 'verifiedPrincipal', 'caller', 'role', 'governorRole', 'credential', 'human']) {
    const forged = await handleGovernorAuthority(post({ ...BOOTSTRAP, [field]: 'jeremy-bebe' }), OIDC_ENV, deps)
    assert.equal(forged.status, 400, `forged field ${field}`)
  }
  for (const action of ['submit', 'evaluate', 'status']) {
    const refused = await handleGovernorAuthority(post({ action, raw: '{}', proposalId: 'p' }), OIDC_ENV, deps)
    assert.equal(refused.status, 403, action)
  }
  const unknown = await handleGovernorAuthority(post({ action: 'made-up' }), OIDC_ENV, deps)
  assert.equal(unknown.status, 400)
  assert.equal(fetched, false)
})

test('governor authority route: host refusal is passed back and a missing host configuration fails closed', async () => {
  const refusedFetch = (async () => new Response(JSON.stringify({ error: 'refused by gateway', code: 'unauthorized' }), { status: 403 })) as unknown as typeof fetch
  const refused = await handleGovernorAuthority(post(BOOTSTRAP), OIDC_ENV, {
    readOidcSession: async () => JEREMY_SESSION,
    fetch: refusedFetch,
  })
  assert.equal(refused.status, 403)

  const noHost = await handleGovernorAuthority(post(BOOTSTRAP), {
    ...OIDC_ENV,
    QUICKSILVER_NATIVE_API_URL: '',
    QUICKSILVER_NATIVE_ASSERTION_KEY: '',
  }, {
    readOidcSession: async () => JEREMY_SESSION,
    fetch: refusedFetch,
  })
  assert.equal(noHost.status, 503)
  assert.equal(((await noHost.json()) as { code: string }).code, 'governor-host-unavailable')
  assert.deepEqual([...GOVERNOR_AUTHORITY_ACTIONS], [
    'bootstrap-charter',
    'amend-charter',
    'approve',
    'accept',
    'reject',
    'resolve-quarantine',
  ])
})
