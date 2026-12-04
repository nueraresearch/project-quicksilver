/**
 * Short-lived console → native host assertions.
 *
 * The console used to call the host with one shared service token, so every
 * person arrived as the same principal. Approval attribution, separation of
 * duties and per-person audit were therefore unprovable even though the host's
 * kernel adapter was wired.
 *
 * This module is the wire format both sides share. The console mints a claim
 * for the person it already authenticated; the host verifies the signature and
 * derives the tenant and principal from it. Nothing about the caller comes from
 * the request body or path.
 *
 * Bounds that matter:
 * - The claim is bound to one method and one path, so a captured read cannot be
 *   replayed as a write. A write's body (a justification or reason) is not
 *   bound; the residual window is the lifetime below.
 * - It expires in at most two minutes, and the host rejects a claim issued more
 *   than five seconds in the future.
 * - The host only accepts a tenant that already has a configured credential, so
 *   a console misconfiguration cannot ask it to act in an arbitrary tenant.
 * - The payload version is the `qsa1` prefix. There is no separate claim for it.
 *
 * Claim keys are short because the header is sent on every read:
 * `aud` audience, `sub` principal, `tid` tenant, `human`, `m` method, `p` path,
 * `iat`/`exp` seconds.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { isPlainObject } from '../utils/refusal.ts'

export const ASSERTION_VERSION = 'qsa1'
export const ASSERTION_AUDIENCE = 'quicksilver-native'
export const ASSERTION_MAX_TTL_SECONDS = 120
export const ASSERTION_MIN_KEY_LENGTH = 32
export const ASSERTION_MAX_KEY_LENGTH = 512
export const ASSERTION_MAX_LENGTH = 4096
const CLOCK_SKEW_SECONDS = 5
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._@/-]{0,127}$/

export interface AssertionPrincipal {
  tenantId: string
  principalId: string
  /** True only when the console verified this person as a human. */
  human: boolean
}

export interface MintAssertionInput extends AssertionPrincipal {
  /** Shared with the host. Never sent to a browser and never logged. */
  key: string
  method: string
  path: string
  now?: Date
  ttlSeconds?: number
}

export interface VerifyAssertionOptions {
  key: string
  method: string
  path: string
  /** Tenants the host is already configured to serve. */
  allowedTenants: readonly string[]
  now?: Date
}

export type AssertionRejection =
  | 'malformed'
  | 'signature'
  | 'audience'
  | 'tenant'
  | 'method'
  | 'path'
  | 'expired'
  | 'not-yet-valid'
  | 'invalid-claims'

export type VerifyAssertionResult =
  | { ok: true; principal: AssertionPrincipal }
  | { ok: false; reason: AssertionRejection }

function base64url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64url')
}

function sign(key: string, input: string): string {
  return createHmac('sha256', key).update(input, 'utf8').digest('base64url')
}

function assertKey(key: string): void {
  if (typeof key !== 'string' || key.length < ASSERTION_MIN_KEY_LENGTH || key.length > ASSERTION_MAX_KEY_LENGTH) {
    throw new Error(
      `The assertion key must be ${ASSERTION_MIN_KEY_LENGTH}-${ASSERTION_MAX_KEY_LENGTH} characters; store it only in the server environment.`,
    )
  }
}

function requireId(value: string, what: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw new Error(`The assertion ${what} is not a valid id.`)
  return value
}

function seconds(now: Date): number {
  return Math.floor(now.getTime() / 1000)
}

/** Mint one assertion for one request. */
export function mintAssertion(input: MintAssertionInput): string {
  assertKey(input.key)
  const tenantId = requireId(input.tenantId, 'tenant id')
  const principalId = requireId(input.principalId, 'principal id')
  if (input.method.trim() === '') throw new Error('The assertion method is required.')
  if (typeof input.path !== 'string' || !input.path.startsWith('/')) throw new Error('The assertion path must start with "/".')

  const ttlSeconds = input.ttlSeconds ?? 60
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > ASSERTION_MAX_TTL_SECONDS) {
    throw new Error(`The assertion lifetime must be 1-${ASSERTION_MAX_TTL_SECONDS} seconds.`)
  }

  const issuedAt = seconds(input.now ?? new Date())
  const claims = {
    aud: ASSERTION_AUDIENCE,
    sub: principalId,
    tid: tenantId,
    human: input.human === true,
    m: input.method.trim().toUpperCase(),
    p: input.path,
    iat: issuedAt,
    exp: issuedAt + ttlSeconds,
  }
  const payload = base64url(JSON.stringify(claims))
  const signingInput = `${ASSERTION_VERSION}.${payload}`
  return `${signingInput}.${sign(input.key, signingInput)}`
}

/**
 * Verify one assertion against the request it arrived on. Every failure is a
 * refusal with a reason; nothing is guessed around.
 */
export function verifyAssertion(token: string, options: VerifyAssertionOptions): VerifyAssertionResult {
  if (typeof token !== 'string' || token.length < 16 || token.length > ASSERTION_MAX_LENGTH) {
    return { ok: false, reason: 'malformed' }
  }
  if (typeof options.key !== 'string' || options.key.length < ASSERTION_MIN_KEY_LENGTH) {
    return { ok: false, reason: 'malformed' }
  }

  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== ASSERTION_VERSION) return { ok: false, reason: 'malformed' }
  const version = parts[0]!
  const payload = parts[1]!
  const presented = Buffer.from(parts[2]!, 'utf8')
  const expected = Buffer.from(sign(options.key, `${version}.${payload}`), 'utf8')
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) {
    return { ok: false, reason: 'signature' }
  }

  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (!isPlainObject(decoded)) return { ok: false, reason: 'malformed' }

  const claims = decoded
  if (
    typeof claims.aud !== 'string' ||
    typeof claims.sub !== 'string' ||
    typeof claims.tid !== 'string' ||
    typeof claims.human !== 'boolean' ||
    typeof claims.m !== 'string' ||
    typeof claims.p !== 'string' ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number'
  ) {
    return { ok: false, reason: 'invalid-claims' }
  }
  if (
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp) ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > ASSERTION_MAX_TTL_SECONDS
  ) {
    return { ok: false, reason: 'invalid-claims' }
  }
  if (claims.aud !== ASSERTION_AUDIENCE) return { ok: false, reason: 'audience' }
  if (!options.allowedTenants.includes(claims.tid)) return { ok: false, reason: 'tenant' }
  if (claims.m !== options.method.trim().toUpperCase()) return { ok: false, reason: 'method' }
  if (claims.p !== options.path) return { ok: false, reason: 'path' }

  const now = seconds(options.now ?? new Date())
  if (now < claims.iat - CLOCK_SKEW_SECONDS) return { ok: false, reason: 'not-yet-valid' }
  if (now >= claims.exp) return { ok: false, reason: 'expired' }
  if (!ID_PATTERN.test(claims.sub) || !ID_PATTERN.test(claims.tid)) return { ok: false, reason: 'invalid-claims' }

  return {
    ok: true,
    principal: { tenantId: claims.tid, principalId: claims.sub, human: claims.human },
  }
}
