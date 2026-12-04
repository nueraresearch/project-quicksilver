import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ASSERTION_AUDIENCE,
  ASSERTION_MAX_TTL_SECONDS,
  mintAssertion,
  verifyAssertion,
} from './assertion.ts'

const KEY = `assertion-key-${'k'.repeat(40)}`
const AT = new Date('2026-09-01T00:00:00.000Z')
const PATH = '/api/decisions/decision-a/approve'

const mint = (overrides: Record<string, unknown> = {}): string =>
  mintAssertion({
    key: KEY,
    tenantId: 'tenant-northforge',
    principalId: 'entity-founder',
    human: true,
    method: 'POST',
    path: PATH,
    now: AT,
    ...overrides,
  })

const verify = (token: string, overrides: Record<string, unknown> = {}) =>
  verifyAssertion(token, {
    key: KEY,
    method: 'POST',
    path: PATH,
    allowedTenants: ['tenant-northforge'],
    now: AT,
    ...overrides,
  })

test('an assertion round-trips into the principal it names', () => {
  const result = verify(mint())
  assert.equal(result.ok, true)
  assert.deepEqual(result.ok ? result.principal : null, {
    tenantId: 'tenant-northforge',
    principalId: 'entity-founder',
    human: true,
  })
})

test('the human flag is signed, and false stays false', () => {
  const result = verify(mint({ principalId: 'entity-engineering-agent', human: false }))
  assert.equal(result.ok, true)
  assert.equal(result.ok ? result.principal.human : null, false)
  assert.equal(result.ok ? result.principal.principalId : null, 'entity-engineering-agent')
})

test('a changed payload or a different key is a signature failure', () => {
  const token = mint()
  const [version, payload, signature] = token.split('.')
  const forgedPayload = Buffer.from(JSON.stringify({
    aud: ASSERTION_AUDIENCE, sub: 'entity-intruder', tid: 'tenant-northforge',
    human: true, m: 'POST', p: PATH, iat: Math.floor(AT.getTime() / 1000),
    exp: Math.floor(AT.getTime() / 1000) + 60,
  })).toString('base64url')
  assert.equal(verify(`${version}.${forgedPayload}.${signature}`).ok, false)
  assert.deepEqual(verify(`${version}.${forgedPayload}.${signature}`), { ok: false, reason: 'signature' })

  assert.deepEqual(verify(token, { key: `other-key-${'x'.repeat(40)}` }), { ok: false, reason: 'signature' })
})

test('the claim is bound to the method and path it was minted for', () => {
  assert.deepEqual(verify(mint(), { method: 'GET' }), { ok: false, reason: 'method' })
  assert.deepEqual(verify(mint(), { path: '/api/decisions/decision-b/approve' }), { ok: false, reason: 'path' })
})

test('the tenant must be one the host already serves', () => {
  assert.deepEqual(verify(mint({ tenantId: 'tenant-unknown' })), { ok: false, reason: 'tenant' })
})

test('an expired or future claim is refused, and the lifetime is capped', () => {
  const later = new Date(AT.getTime() + 61_000)
  assert.deepEqual(verify(mint(), { now: later }), { ok: false, reason: 'expired' })

  const future = new Date(AT.getTime() + 120_000)
  assert.deepEqual(verify(mint({ now: future })), { ok: false, reason: 'not-yet-valid' })

  assert.throws(() => mint({ ttlSeconds: ASSERTION_MAX_TTL_SECONDS + 1 }), /lifetime/)
})

test('malformed credentials are refused rather than parsed loosely', () => {
  assert.deepEqual(verify('not-an-assertion'), { ok: false, reason: 'malformed' })
  assert.deepEqual(verify('qsa1.only-two-parts'), { ok: false, reason: 'malformed' })
  assert.deepEqual(verify(`${mint()}.extra`), { ok: false, reason: 'malformed' })
})

test('a short key cannot sign or verify anything', () => {
  assert.throws(() => mint({ key: 'too-short' }), /assertion key/)
  assert.deepEqual(verify(mint(), { key: 'too-short' }), { ok: false, reason: 'malformed' })
})
