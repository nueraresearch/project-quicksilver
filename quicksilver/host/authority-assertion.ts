/**
 * Gate 2 human-authority assertions (`qsa2`).
 *
 * Human governor authority is signed with Ed25519. The private key exists only
 * in the trusted console; the host holds only public verification keys, with
 * explicit key identifiers, rotation, and revocation. There is no shared-secret
 * fallback for authority: `qsa1` HMAC assertions are refused by the governor
 * gateway for human-authority actions.
 *
 * Every assertion is bound to one method, one path, and one exact request body
 * digest. It also carries a unique `jti` that the host records as single-use,
 * and a lifetime capped at 120 seconds. The host refuses expired, future,
 * malformed, wrong-signature, unknown-key, revoked-key, wrong-tenant,
 * wrong-method, wrong-path, and wrong-body assertions.
 */

import { createHash, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto'

import { isPlainObject } from '../utils/refusal.ts'

export const AUTHORITY_ASSERTION_VERSION = 'qsa2'
export const AUTHORITY_ASSERTION_AUDIENCE = 'quicksilver-governor-authority'
export const AUTHORITY_ASSERTION_ISSUER = 'quicksilver-console'
export const AUTHORITY_ASSERTION_MAX_TTL_SECONDS = 120
export const AUTHORITY_MAX_KEY_LENGTH = 8192
const CLOCK_SKEW_SECONDS = 5
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._@/-]{0,127}$/
const KEY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/

export type AuthorityKeyStatus = 'active' | 'verify-only' | 'revoked'

export interface AuthorityAssertionKeyConfig {
  /** Stable identifier carried in every assertion signed by the private key. */
  keyId: string
  /** PEM-encoded Ed25519 public key. Never a private key. */
  publicKey: string
  /** `active` signs new assertions; `verify-only` accepts old ones during rotation; `revoked` refuses all. */
  status: AuthorityKeyStatus
}

export interface MintAuthorityAssertionInput {
  privateKey: string
  keyId: string
  tenantId: string
  principalId: string
  human?: boolean
  method: string
  path: string
  /** Exact request body bytes (or UTF-8 text) sent with the request. */
  body: string | Buffer
  now?: Date
  ttlSeconds?: number
  jti?: string
}

export interface VerifyAuthorityAssertionOptions {
  keys: readonly AuthorityAssertionKeyConfig[]
  method: string
  path: string
  body: string | Buffer
  allowedTenants: readonly string[]
  now?: Date
}

export type AuthorityAssertionRejection =
  | 'malformed'
  | 'signature'
  | 'audience'
  | 'issuer'
  | 'tenant'
  | 'method'
  | 'path'
  | 'body'
  | 'key'
  | 'revoked'
  | 'expired'
  | 'not-yet-valid'
  | 'invalid-claims'

export interface VerifiedAuthorityClaims {
  tenantId: string
  principalId: string
  human: boolean
  keyId: string
  jti: string
  /** Milliseconds since the epoch, for the single-use store. */
  expiresAtMs: number
}

export type VerifyAuthorityAssertionResult =
  | { ok: true; principal: { tenantId: string; principalId: string; human: boolean }; claims: VerifiedAuthorityClaims }
  | { ok: false; reason: AuthorityAssertionRejection }

function seconds(now: Date): number {
  return Math.floor(now.getTime() / 1000)
}

export function authorityBodyDigest(body: string | Buffer): string {
  return `sha256:${createHash('sha256').update(body).digest('base64url')}`
}

function validateKeyId(keyId: string): void {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error('The authority assertion key id is not valid.')
  }
}

export function validateAuthorityPublicKey(publicKey: string): void {
  if (typeof publicKey !== 'string' || publicKey.length === 0 || publicKey.length > AUTHORITY_MAX_KEY_LENGTH) {
    throw new Error('The authority verification key must be a PEM-encoded Ed25519 public key.')
  }
  const parsed = createPublicKey(publicKey)
  if (parsed.asymmetricKeyType !== 'ed25519') {
    throw new Error('The authority verification key must be Ed25519.')
  }
}

/** Mint one body-bound authority assertion. */
export function mintAuthorityAssertion(input: MintAuthorityAssertionInput): string {
  validateKeyId(input.keyId)
  if (typeof input.privateKey !== 'string' || input.privateKey.trim() === '') {
    throw new Error('The authority signing key is required.')
  }
  const privateKey = createPrivateKey(input.privateKey)
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('The authority signing key must be Ed25519.')
  }
  if (!ID_PATTERN.test(input.tenantId)) throw new Error('The authority assertion tenant id is not valid.')
  if (!ID_PATTERN.test(input.principalId)) throw new Error('The authority assertion principal id is not valid.')
  if (input.method.trim() === '') throw new Error('The authority assertion method is required.')
  if (!input.path.startsWith('/')) throw new Error('The authority assertion path must start with "/".')

  const ttlSeconds = input.ttlSeconds ?? 60
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > AUTHORITY_ASSERTION_MAX_TTL_SECONDS) {
    throw new Error(`The authority assertion lifetime must be 1-${AUTHORITY_ASSERTION_MAX_TTL_SECONDS} seconds.`)
  }
  const jti = input.jti ?? randomUUID()
  if (!ID_PATTERN.test(jti)) throw new Error('The authority assertion id is not valid.')

  const issuedAt = seconds(input.now ?? new Date())
  const claims = {
    aud: AUTHORITY_ASSERTION_AUDIENCE,
    iss: AUTHORITY_ASSERTION_ISSUER,
    sub: input.principalId,
    tid: input.tenantId,
    human: input.human ?? true,
    m: input.method.trim().toUpperCase(),
    p: input.path,
    bh: authorityBodyDigest(input.body),
    jti,
    kid: input.keyId,
    iat: issuedAt,
    exp: issuedAt + ttlSeconds,
  }
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  const signingInput = `${AUTHORITY_ASSERTION_VERSION}.${payload}`
  const signature = sign(null, Buffer.from(signingInput, 'utf8'), privateKey).toString('base64url')
  return `${signingInput}.${signature}`
}

/** Verify one body-bound authority assertion against its request and keyring. */
export function verifyAuthorityAssertion(
  token: string,
  options: VerifyAuthorityAssertionOptions,
): VerifyAuthorityAssertionResult {
  if (typeof token !== 'string' || token.length < 24 || token.length > 12288) {
    return { ok: false, reason: 'malformed' }
  }
  if (!Array.isArray(options.keys) || options.keys.length === 0) {
    return { ok: false, reason: 'key' }
  }
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== AUTHORITY_ASSERTION_VERSION) return { ok: false, reason: 'malformed' }
  const payload = parts[1]!
  const signature = parts[2]!
  if (payload === '' || signature === '') return { ok: false, reason: 'malformed' }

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
    typeof claims.iss !== 'string' ||
    typeof claims.sub !== 'string' ||
    typeof claims.tid !== 'string' ||
    typeof claims.human !== 'boolean' ||
    typeof claims.m !== 'string' ||
    typeof claims.p !== 'string' ||
    typeof claims.bh !== 'string' ||
    typeof claims.jti !== 'string' ||
    typeof claims.kid !== 'string' ||
    typeof claims.iat !== 'number' ||
    typeof claims.exp !== 'number'
  ) {
    return { ok: false, reason: 'invalid-claims' }
  }
  if (
    !Number.isInteger(claims.iat) ||
    !Number.isInteger(claims.exp) ||
    claims.exp <= claims.iat ||
    claims.exp - claims.iat > AUTHORITY_ASSERTION_MAX_TTL_SECONDS
  ) {
    return { ok: false, reason: 'invalid-claims' }
  }
  if (!ID_PATTERN.test(claims.sub) || !ID_PATTERN.test(claims.tid) || !ID_PATTERN.test(claims.jti) || !KEY_ID_PATTERN.test(claims.kid)) {
    return { ok: false, reason: 'invalid-claims' }
  }

  const configured = options.keys.find((key) => key.keyId === claims.kid)
  if (configured === undefined) return { ok: false, reason: 'key' }
  if (configured.status === 'revoked') return { ok: false, reason: 'revoked' }

  let publicKey
  try {
    validateAuthorityPublicKey(configured.publicKey)
    publicKey = createPublicKey(configured.publicKey)
  } catch {
    return { ok: false, reason: 'key' }
  }
  let signatureBytes: Buffer
  try {
    signatureBytes = Buffer.from(signature, 'base64url')
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (signatureBytes.length !== 64) return { ok: false, reason: 'signature' }
  const signingInput = Buffer.from(`${AUTHORITY_ASSERTION_VERSION}.${payload}`, 'utf8')
  if (!verify(null, signingInput, publicKey, signatureBytes)) return { ok: false, reason: 'signature' }

  if (claims.aud !== AUTHORITY_ASSERTION_AUDIENCE) return { ok: false, reason: 'audience' }
  if (claims.iss !== AUTHORITY_ASSERTION_ISSUER) return { ok: false, reason: 'issuer' }
  if (!options.allowedTenants.includes(claims.tid)) return { ok: false, reason: 'tenant' }
  if (claims.m !== options.method.trim().toUpperCase()) return { ok: false, reason: 'method' }
  if (claims.p !== options.path) return { ok: false, reason: 'path' }
  if (claims.bh !== authorityBodyDigest(options.body)) return { ok: false, reason: 'body' }

  const now = seconds(options.now ?? new Date())
  if (now < claims.iat - CLOCK_SKEW_SECONDS) return { ok: false, reason: 'not-yet-valid' }
  if (now >= claims.exp) return { ok: false, reason: 'expired' }

  return {
    ok: true,
    principal: { tenantId: claims.tid, principalId: claims.sub, human: claims.human },
    claims: {
      tenantId: claims.tid,
      principalId: claims.sub,
      human: claims.human,
      keyId: claims.kid,
      jti: claims.jti,
      expiresAtMs: claims.exp * 1000,
    },
  }
}
