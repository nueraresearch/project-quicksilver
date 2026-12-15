import { test } from 'node:test'
import assert from 'node:assert/strict'

import { verifyAssertion } from '../../../quicksilver/host/assertion.ts'
import { NativeHostError, nativeGet, readSource } from './native-host.ts'

const KEY = `console-assertion-key-${'k'.repeat(32)}`
const HOST = { url: 'http://127.0.0.1:8788', token: 'native-service-token-1234567890' }

function fetching(body: unknown, status = 200): { fetch: typeof fetch; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), ...(init === undefined ? {} : { init }) })
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetch: fetcher, calls }
}

test('read source: unset reads the native store, fully set reads the native host, half set refuses', () => {
  assert.equal(readSource({}).kind, 'native-local')
  const retired = readSource({ QUICKSILVER_READ_SOURCE: 'sanity' })
  assert.equal(retired.kind, 'invalid')
  assert.match(retired.kind === 'invalid' ? retired.error : '', /QUICKSILVER_READ_SOURCE=sanity is retired/)
  // The mock harness no longer selects the retired company-model Sanity adapter.
  assert.equal(readSource({ QS_SANITY_MOCK: '1' }).kind, 'native-local')

  const native = readSource({
    QUICKSILVER_NATIVE_API_URL: ' http://127.0.0.1:8788/ ',
    QUICKSILVER_NATIVE_ASSERTION_KEY: ` ${KEY} `,
    QUICKSILVER_TENANT_ID: 'tenant-northforge',
  })
  assert.equal(native.kind, 'native')
  assert.deepEqual(native.kind === 'native' ? native.config : null, {
    url: 'http://127.0.0.1:8788',
    assertionKey: KEY,
    tenantId: 'tenant-northforge',
  })

  const missingKey = readSource({ QUICKSILVER_NATIVE_API_URL: 'http://127.0.0.1:8788' })
  assert.equal(missingKey.kind, 'invalid')
  assert.match(missingKey.kind === 'invalid' ? missingKey.error : '', /must be set together/)

  const missingUrl = readSource({ QUICKSILVER_NATIVE_ASSERTION_KEY: KEY })
  assert.equal(missingUrl.kind, 'invalid')

  assert.equal(readSource({ QUICKSILVER_NATIVE_API_URL: 'ftp://host', QUICKSILVER_NATIVE_ASSERTION_KEY: KEY }).kind, 'invalid')
  assert.equal(readSource({ QUICKSILVER_NATIVE_API_URL: 'not a url', QUICKSILVER_NATIVE_ASSERTION_KEY: KEY }).kind, 'invalid')
  assert.equal(readSource({ QUICKSILVER_NATIVE_API_URL: 'http://host', QUICKSILVER_NATIVE_ASSERTION_KEY: 'too-short' }).kind, 'invalid')
})

test('the old shared token is refused rather than silently reused as one identity', () => {
  const source = readSource({
    QUICKSILVER_NATIVE_API_URL: 'http://127.0.0.1:8788',
    QUICKSILVER_NATIVE_API_TOKEN: 'shared-service-token-0123456789',
  })
  assert.equal(source.kind, 'invalid')
  assert.match(source.kind === 'invalid' ? source.error : '', /QUICKSILVER_NATIVE_ASSERTION_KEY replaces QUICKSILVER_NATIVE_API_TOKEN/)
})

test('a static token is still sent for a service caller, in a header and never in the URL', async () => {
  const fake = fetching({ decisions: [] })
  const body = await nativeGet<{ decisions: unknown[] }>(HOST, '/api/decisions/recent?limit=1', fake.fetch)

  assert.deepEqual(body, { decisions: [] })
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0]!.url, 'http://127.0.0.1:8788/api/decisions/recent?limit=1')
  assert.equal(fake.calls[0]!.url.includes(HOST.token), false)

  const headers = fake.calls[0]!.init?.headers as Record<string, string>
  assert.equal(headers.authorization, `Bearer ${HOST.token}`)
  assert.equal(fake.calls[0]!.init?.cache, 'no-store')
})

test('a per-person assertion names the caller and is bound to this GET and path', async () => {
  const fake = fetching({ record: { id: 'decision-a' } })
  const assertion = {
    key: KEY,
    tenantId: 'tenant-northforge',
    principalId: 'entity-founder',
    human: true,
  }

  await nativeGet({ url: HOST.url, assertion }, '/api/decisions/decision-a', fake.fetch)

  const headers = fake.calls[0]!.init?.headers as Record<string, string>
  const token = headers.authorization.replace(/^Bearer /, '')
  assert.equal(token.startsWith('qsa1.'), true)
  assert.equal(fake.calls[0]!.url.includes(token), false, 'the credential never appears in the URL')

  const verified = verifyAssertion(token, {
    key: KEY,
    method: 'GET',
    path: '/api/decisions/decision-a',
    allowedTenants: ['tenant-northforge'],
  })
  assert.equal(verified.ok, true)
  assert.deepEqual(verified.ok ? verified.principal : null, {
    tenantId: 'tenant-northforge',
    principalId: 'entity-founder',
    human: true,
  })
})

test('a host refusal becomes a NativeHostError with the status, without leaking the credential', async () => {
  const fake = fetching({ error: 'No decision decision-x in this tenant.', code: 'not-found' }, 404)
  await assert.rejects(
    () => nativeGet(HOST, '/api/decisions/decision-x', fake.fetch),
    (error: unknown) => {
      assert.ok(error instanceof NativeHostError)
      assert.equal(error.status, 404)
      assert.match(error.message, /404/)
      assert.match(error.message, /No decision decision-x/)
      assert.equal(error.message.includes(HOST.token), false)
      return true
    },
  )
})

test('an unreachable host is an error with no status, not an empty result', async () => {
  const unreachable = (async () => {
    throw new Error('connect ECONNREFUSED 127.0.0.1:8788')
  }) as unknown as typeof fetch
  await assert.rejects(
    () => nativeGet(HOST, '/api/entity', unreachable),
    (error: unknown) => error instanceof NativeHostError && error.status === null,
  )
})
