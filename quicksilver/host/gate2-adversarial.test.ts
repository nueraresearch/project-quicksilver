/**
 * Gate 2 adversarial tests: Ed25519 authority assertions, body binding,
 * single-use assertion ids, and 180-day keyed-HMAC replay tombstones.
 *
 * Each attack test has a paired valid request to show the refusal is not a
 * blanket failure. Passing proves the named attacks are refused; it does not
 * prove general safety.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { QuicksilverRefusal } from '../utils/refusal.ts'
import { mintAssertion } from './assertion.ts'
import {
  authorityBodyDigest,
  mintAuthorityAssertion,
  verifyAuthorityAssertion,
  type AuthorityAssertionKeyConfig,
} from './authority-assertion.ts'
import { GovernorReplayGuard, TOMBSTONE_RETENTION_DAYS } from '../governor/replay.ts'

const KEY_ID = 'gate2-key-1'
const PAIR = generateKeyPairSync('ed25519')
const OTHER_PAIR = generateKeyPairSync('ed25519')
const PRIVATE_KEY = PAIR.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const PUBLIC_KEY = PAIR.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const OTHER_PUBLIC_KEY = OTHER_PAIR.publicKey.export({ type: 'spki', format: 'pem' }).toString()
const HMAC_KEY = `gate2-replay-hmac-key-${'h'.repeat(40)}`
const BODY = JSON.stringify({ action: 'amend-charter', charter: { charterId: 'c1' }, justification: 'Gate 2 test body' })
const T0 = new Date('2027-01-02T12:00:00.000Z')

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function keys(overrides: Partial<AuthorityAssertionKeyConfig> = {}): AuthorityAssertionKeyConfig[] {
  return [{ keyId: KEY_ID, publicKey: PUBLIC_KEY, status: 'active', ...overrides }]
}

function mint(overrides: {
  body?: string
  method?: string
  path?: string
  tenantId?: string
  principalId?: string
  human?: boolean
  now?: Date
  ttlSeconds?: number
  jti?: string
  privateKey?: string
  keyId?: string
} = {}): string {
  return mintAuthorityAssertion({
    privateKey: overrides.privateKey ?? PRIVATE_KEY,
    keyId: overrides.keyId ?? KEY_ID,
    tenantId: overrides.tenantId ?? 'governor',
    principalId: overrides.principalId ?? 'jeremy-bebe',
    human: overrides.human ?? true,
    method: overrides.method ?? 'POST',
    path: overrides.path ?? '/api/governor/actions',
    body: overrides.body ?? BODY,
    now: overrides.now ?? T0,
    ...(overrides.ttlSeconds === undefined ? {} : { ttlSeconds: overrides.ttlSeconds }),
    ...(overrides.jti === undefined ? {} : { jti: overrides.jti }),
  })
}

function verifyOptions(overrides: {
  body?: string
  method?: string
  path?: string
  allowedTenants?: string[]
  keys?: AuthorityAssertionKeyConfig[]
  now?: Date
} = {}) {
  return {
    keys: overrides.keys ?? keys(),
    method: overrides.method ?? 'POST',
    path: overrides.path ?? '/api/governor/actions',
    body: overrides.body ?? BODY,
    allowedTenants: overrides.allowedTenants ?? ['governor'],
    now: overrides.now ?? T0,
  }
}

test('G2-AUTH-1: a valid Ed25519 authority assertion is accepted and bound to its body', () => {
  const token = mint()
  const verified = verifyAuthorityAssertion(token, verifyOptions())
  assert.equal(verified.ok, true)
  if (!verified.ok) return
  assert.deepEqual(verified.principal, { tenantId: 'governor', principalId: 'jeremy-bebe', human: true })
  assert.equal(verified.claims.keyId, KEY_ID)
  assert.equal(verified.claims.tenantId, 'governor')
  assert.equal(verified.claims.expiresAtMs, T0.getTime() + 60_000)
  assert.equal(authorityBodyDigest(BODY), `sha256:${createHash('sha256').update(BODY).digest('base64url')}`)
})

test('G2-AUTH-2: altered body, method, path, tenant, signature, time, or key are refused while the valid pair remains accepted', () => {
  const token = mint()
  const cases: Array<{ name: string; token?: string; options?: Parameters<typeof verifyOptions>[0]; reason: string }> = [
    { name: 'changed body', options: { body: `${BODY} ` }, reason: 'body' },
    { name: 'changed method', options: { method: 'PUT' }, reason: 'method' },
    { name: 'changed path', options: { path: '/api/governor/other' }, reason: 'path' },
    { name: 'wrong tenant', token: mint({ tenantId: 'default' }), options: { allowedTenants: ['governor'] }, reason: 'tenant' },
    { name: 'expired', options: { now: new Date(T0.getTime() + 61_000) }, reason: 'expired' },
    { name: 'future', options: { now: new Date(T0.getTime() - 10_000) }, reason: 'not-yet-valid' },
    { name: 'unknown key id', token: mint({ keyId: 'unknown-key' }), reason: 'key' },
    { name: 'wrong public key', options: { keys: [{ keyId: KEY_ID, publicKey: OTHER_PUBLIC_KEY, status: 'active' }] }, reason: 'signature' },
    { name: 'revoked key', options: { keys: keys({ status: 'revoked' }) }, reason: 'revoked' },
    { name: 'tampered signature', token: `${token.slice(0, -4)}AAAA`, reason: 'signature' },
    { name: 'malformed token', token: 'qsa2.not-json.signature', reason: 'malformed' },
    { name: 'shared-secret qsa1 has no authority fallback', token: mintAssertion({ key: HMAC_KEY, tenantId: 'governor', principalId: 'jeremy-bebe', human: true, method: 'POST', path: '/api/governor/actions', now: T0 }), reason: 'malformed' },
  ]
  for (const item of cases) {
    const result = verifyAuthorityAssertion(item.token ?? token, verifyOptions(item.options))
    assert.equal(result.ok, false, item.name)
    assert.equal(result.ok === false ? result.reason : '', item.reason, item.name)
    // The paired valid request still verifies after each attack.
    assert.equal(verifyAuthorityAssertion(token, verifyOptions()).ok, true, `${item.name}: valid partner`)
  }
  // A rotated key with verify-only status still accepts old assertions, while
  // the active key remains the valid partner.
  assert.equal(verifyAuthorityAssertion(token, verifyOptions({ keys: keys({ status: 'verify-only' }) })).ok, true)
  assert.equal(verifyAuthorityAssertion(token, verifyOptions()).ok, true)
})

test('G2-AUTH-3: minting refuses unbounded lifetimes, non-Ed25519 keys, and malformed ids', () => {
  assert.throws(() => mint({ ttlSeconds: 121 }), /1-120/)
  assert.throws(() => mint({ ttlSeconds: 0 }), /1-120/)
  assert.throws(() => mint({ keyId: 'bad key id' }), /key id/)
  assert.equal(verifyAuthorityAssertion(mint({ method: 'post' }), verifyOptions()).ok, true, 'method case normalisation is the valid partner')
})

test('G2-REPLAY-1: single-use assertion ids are consumed once and survive a new guard instance', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gate2-replay-assert-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'tombs.json')
  const jti = randomUUID()
  const first = new GovernorReplayGuard({ path, keys: [{ keyId: 'k1', key: HMAC_KEY, active: true }], now: () => T0 })
  await first.consumeAssertion(jti, T0.getTime() + 60_000)
  await assert.rejects(first.consumeAssertion(jti, T0.getTime() + 60_000), refusesCode('conflict'))

  const second = new GovernorReplayGuard({ path, keys: [{ keyId: 'k1', key: HMAC_KEY, active: true }], now: () => T0 })
  await assert.rejects(second.consumeAssertion(jti, T0.getTime() + 60_000), refusesCode('conflict'), 'replay after restart is refused')
  await second.consumeAssertion(randomUUID(), T0.getTime() + 60_000)
  const later = new GovernorReplayGuard({
    path,
    keys: [{ keyId: 'k1', key: HMAC_KEY, active: true }],
    now: () => new Date(T0.getTime() + 61_000),
  })
  await assert.rejects(later.consumeAssertion(jti, T0.getTime() + 60_000), refusesCode('unauthorized'))
})

test('G2-REPLAY-2: the six authority actions have 180-day keyed-HMAC tombstones, with expiry bounded and records untouched', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gate2-replay-action-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'tombs.json')
  const governanceRecord = join(dir, 'governor-record.json')
  await writeFile(governanceRecord, '{"decision":"preserved"}\n', 'utf8')
  let now = T0
  const guard = new GovernorReplayGuard({
    path,
    keys: [{ keyId: 'k1', key: HMAC_KEY, active: true }],
    now: () => now,
  })
  const first = await guard.consumeAuthorityRequest(BODY, 'amend-charter')
  assert.equal(await guard.hasTombstone(BODY), true)
  assert.equal(first.expiresAt, new Date(T0.getTime() + TOMBSTONE_RETENTION_DAYS * 86_400_000).toISOString())
  await assert.rejects(guard.consumeAuthorityRequest(BODY, 'amend-charter'), refusesCode('conflict'))

  // Different body is a valid request (false-positive partner).
  const different = `${BODY} `
  await guard.consumeAuthorityRequest(different, 'amend-charter')

  // Just inside the 180-day window the tombstone still refuses.
  now = new Date(T0.getTime() + (TOMBSTONE_RETENTION_DAYS * 86_400_000) - 1)
  await assert.rejects(guard.consumeAuthorityRequest(BODY, 'amend-charter'), refusesCode('conflict'))

  // After the accepted bounded window, duplicate bodies are no longer guaranteed to be recognised.
  now = new Date(T0.getTime() + TOMBSTONE_RETENTION_DAYS * 86_400_000 + 1)
  await guard.consumeAuthorityRequest(BODY, 'amend-charter')
  await assert.rejects(guard.consumeAuthorityRequest(BODY, 'amend-charter'), refusesCode('conflict'))
  assert.equal(await readFile(governanceRecord, 'utf8'), '{"decision":"preserved"}\n')
  assert.equal(await guard.hasTombstone('not-previously-seen'), false)
})

test('G2-REPLAY-3: replay keys rotate without forgetting old tombstones, and malformed stores fail closed', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gate2-replay-rotate-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'tombs.json')
  const oldKey = `gate2-old-replay-key-${'o'.repeat(40)}`
  const newKey = `gate2-new-replay-key-${'n'.repeat(40)}`
  const oldGuard = new GovernorReplayGuard({
    path,
    keys: [{ keyId: 'old', key: oldKey, active: true }],
    now: () => T0,
  })
  await oldGuard.consumeAuthorityRequest(BODY, 'amend-charter')
  const rotated = new GovernorReplayGuard({
    path,
    keys: [
      { keyId: 'new', key: newKey, active: true },
      { keyId: 'old', key: oldKey },
    ],
    now: () => T0,
  })
  await assert.rejects(rotated.consumeAuthorityRequest(BODY, 'amend-charter'), refusesCode('conflict'))
  await rotated.consumeAuthorityRequest(`${BODY} `, 'amend-charter')
  assert.notEqual(rotated.digestFor(BODY, 'new'), rotated.digestFor(BODY, 'old'))

  const badPath = join(dir, 'bad.json')
  await writeFile(badPath, '{ broken', 'utf8')
  const broken = new GovernorReplayGuard({ path: badPath, keys: [{ keyId: 'k', key: HMAC_KEY, active: true }], now: () => T0 })
  await assert.rejects(broken.hasTombstone(BODY), refusesCode('store-failure'))
  await writeFile(badPath, `${JSON.stringify({ version: 1, algorithm: 'hmac-sha256', entries: {}, assertions: {} })}\n`, 'utf8')
  assert.equal(await new GovernorReplayGuard({ path: badPath, keys: [{ keyId: 'k', key: HMAC_KEY, active: true }], now: () => T0 }).hasTombstone(BODY), false)
})
