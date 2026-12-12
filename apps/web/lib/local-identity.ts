/**
 * Local identity: the owner of this installation, with no external provider.
 *
 * A clean install has no OIDC issuer, no Sanity project and no model key. The
 * console still needs a real human actor, or approval, audit and the operator
 * read models have nobody to attribute work to. This module is that actor:
 *
 *   - on first use it creates an Ed25519 key pair and an owner record for this
 *     installation under the native data directory, owner-only (`0600`, `0700`);
 *   - the actor id is derived from the public key, so the same installation
 *     keeps the same actor across restarts and a second call writes nothing;
 *   - a local sign-in mints a session in the native session store, so the
 *     existing guard, revocation and logout path apply unchanged;
 *   - local identity is the no-provider mode. When an OIDC issuer is
 *     configured, local sign-in refuses with an explicit error instead of
 *     offering a second, weaker way in.
 *
 * Server-only: the private key never leaves this module.
 */
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import { join } from 'node:path'

import { digestAuthSecret, oidcSessionStore, type OidcSessionStore } from './oidc-session-store.ts'
import { nativeDataDir } from './native-store-dir.ts'

export const LOCAL_SESSION_COOKIE = 'quicksilver-local-session'
export const LOCAL_IDENTITY_PATH_ENV = 'QUICKSILVER_LOCAL_IDENTITY_PATH'
const LOCAL_SIGNIN_REMOTE_ENV = 'QUICKSILVER_LOCAL_SIGNIN_ALLOW_REMOTE'
const SESSION_TTL_SECONDS = 8 * 60 * 60

/** The owner this installation resolved from its own key material. */
export interface LocalOwner {
  id: string
  tenantId: string
  displayName: string
  roles: readonly string[]
  createdAt: string
  keyId: string
  algorithm: 'ed25519'
}

export interface LocalIdentityRecord {
  version: 1
  owner: LocalOwner
  publicKeyPem: string
  privateKeyPem: string
}

/** The owner record is not usable: an explicit refusal, never a silent fallback. */
export class LocalIdentityError extends Error {
  readonly code: string
  constructor(message: string, code: string) {
    super(message)
    this.name = 'LocalIdentityError'
    this.code = code
  }
}

type Env = Readonly<Record<string, string | undefined>>

/** Where the installation's owner record lives. A path variable may override it. */
export function resolveLocalIdentityPath(env: Env = process.env): string {
  const configured = env[LOCAL_IDENTITY_PATH_ENV]?.trim()
  if (configured) return configured
  return join(nativeDataDir(env, 'quicksilver-local-identity'), 'identity', 'local-owner.json')
}

/** True when no OIDC issuer is configured: local identity is the whole sign-in path. */
export function localSignInAvailable(env: Env = process.env): boolean {
  return !env.OIDC_ISSUER?.trim()
}

function parseRecord(raw: string, path: string): LocalIdentityRecord {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new LocalIdentityError(`The local identity record at ${path} is not valid JSON.`, 'local-identity-malformed')
  }
  const record = parsed as Partial<LocalIdentityRecord>
  const owner = record?.owner as Partial<LocalOwner> | undefined
  if (
    record?.version !== 1 ||
    typeof record.privateKeyPem !== 'string' ||
    typeof record.publicKeyPem !== 'string' ||
    typeof owner?.id !== 'string' ||
    typeof owner.tenantId !== 'string' ||
    typeof owner.displayName !== 'string' ||
    typeof owner.createdAt !== 'string' ||
    typeof owner.keyId !== 'string' ||
    !Array.isArray(owner.roles) ||
    owner.roles.length === 0 ||
    !owner.roles.every((role) => typeof role === 'string')
  ) {
    throw new LocalIdentityError(`The local identity record at ${path} is incomplete or malformed.`, 'local-identity-malformed')
  }
  return record as LocalIdentityRecord
}

function readRecord(path: string): LocalIdentityRecord | null {
  if (!existsSync(path)) return null
  return parseRecord(readFileSync(path, 'utf8'), path)
}

/**
 * The installation's owner, created on first use. Idempotent: an existing,
 * valid record is returned byte for byte, and a concurrent creation loses the
 * race harmlessly because the winner's file is what both callers read.
 */
export function ensureLocalIdentity(env: Env = process.env): LocalIdentityRecord {
  const path = resolveLocalIdentityPath(env)
  const existing = readRecord(path)
  if (existing) return existing

  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const keyId = createHash('sha256').update(publicKeyPem).digest('hex').slice(0, 16)
  const owner: LocalOwner = {
    id: `local-owner-${keyId}`,
    tenantId: env.QUICKSILVER_TENANT_ID?.trim() || 'default',
    displayName: 'Local owner',
    roles: ['supervisor', 'tenant-admin'],
    createdAt: new Date().toISOString(),
    keyId,
    algorithm: 'ed25519',
  }
  const record: LocalIdentityRecord = { version: 1, owner, publicKeyPem, privateKeyPem }
  const body = `${JSON.stringify(record, null, 2)}\n`

  let fd: number
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const winner = readRecord(path)
      if (winner) return winner
    }
    throw error
  }
  try {
    writeSync(fd, body)
  } finally {
    closeSync(fd)
  }
  return record
}

/** The owner id for this installation, or null when no record exists yet. */
export function localOwnerId(env: Env = process.env): string | null {
  const record = readRecord(resolveLocalIdentityPath(env))
  return record?.owner.id ?? null
}

export interface LocalPrincipal {
  id: string
  kind: 'human'
  tenantId: string
  roles: string[]
  displayName?: string
}

export interface LocalSessionDeps {
  store?: OidcSessionStore
  now?: () => Date
}

function tokenFromCookie(request: Request): string | null {
  for (const item of (request.headers.get('cookie') ?? '').split(';')) {
    const index = item.indexOf('=')
    if (index < 0 || item.slice(0, index).trim() !== LOCAL_SESSION_COOKIE) continue
    const value = item.slice(index + 1).trim()
    return /^[A-Za-z0-9_-]{32,256}$/.test(value) ? value : null
  }
  return null
}

function cookieHeader(token: string, env: Env, maxAgeSeconds: number): string {
  const secure = env.NODE_ENV === 'production' ? '; Secure' : ''
  return `${LOCAL_SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`
}

function refusal(message: string, code: string, status: number): Response {
  return new Response(JSON.stringify({ error: message, code }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function isLoopback(request: Request): boolean {
  try {
    const host = new URL(request.url).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

/**
 * Start a local session: create the installation's owner on first use, store a
 * session for it in the native session store and set the session cookie.
 *
 * Refusals are explicit: an OIDC deployment gets `local-signin-disabled`, and a
 * request that is not loopback is refused unless the operator allowed remote
 * local sign-in on purpose.
 */
export async function startLocalSession(
  request: Request,
  env: Env = process.env,
  deps: LocalSessionDeps = {},
): Promise<Response> {
  if (!localSignInAvailable(env)) {
    return refusal(
      'This installation uses its organisation account for sign-in. Local sign-in is disabled while an OIDC issuer is configured.',
      'local-signin-disabled',
      403,
    )
  }
  if (!isLoopback(request) && env[LOCAL_SIGNIN_REMOTE_ENV]?.trim() !== '1') {
    return refusal(
      'Local sign-in is offered on this machine only. Set QUICKSILVER_LOCAL_SIGNIN_ALLOW_REMOTE=1 to allow it from another host.',
      'local-signin-remote-refused',
      403,
    )
  }

  let record: LocalIdentityRecord
  try {
    record = ensureLocalIdentity(env)
  } catch (error) {
    if (error instanceof LocalIdentityError) return refusal(error.message, error.code, 503)
    throw error
  }
  const now = deps.now?.() ?? new Date()
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(now.getTime() + SESSION_TTL_SECONDS * 1000).toISOString()
  await (deps.store ?? await oidcSessionStore()).createSession({
    tokenDigest: digestAuthSecret(token),
    identity: { issuer: 'local', subject: record.owner.id },
    principal: {
      id: record.owner.id,
      kind: 'human',
      tenantId: record.owner.tenantId,
      roles: [...record.owner.roles],
      displayName: record.owner.displayName,
    },
    createdAt: now.toISOString(),
    expiresAt,
  })
  return new Response(null, {
    status: 303,
    headers: { location: '/', 'set-cookie': cookieHeader(token, env, SESSION_TTL_SECONDS) },
  })
}

/**
 * The local actor for this request, or null. A session is accepted only when it
 * was minted locally, belongs to the current tenant, is not revoked or expired,
 * and the owner record it names still exists: deleting the key material ends
 * the session.
 */
export async function readLocalSession(
  request: Request,
  env: Env = process.env,
  deps: LocalSessionDeps = {},
): Promise<LocalPrincipal | null> {
  if (!localSignInAvailable(env)) return null
  const token = tokenFromCookie(request)
  if (!token) return null
  const now = deps.now?.() ?? new Date()
  const session = await (deps.store ?? await oidcSessionStore()).getSession(digestAuthSecret(token), now)
  if (!session || session.revokedAt || Date.parse(session.expiresAt) <= now.getTime()) return null
  if (session.identity.issuer !== 'local') return null
  const tenant = env.QUICKSILVER_TENANT_ID?.trim() || 'default'
  if (session.principal.tenantId !== tenant || session.principal.kind !== 'human') return null
  const record = readRecord(resolveLocalIdentityPath(env))
  if (!record || record.owner.id !== session.principal.id) return null
  return {
    id: record.owner.id,
    kind: 'human',
    tenantId: tenant,
    roles: [...record.owner.roles],
    displayName: record.owner.displayName,
  }
}

/** Revoke this browser's local session; true when nothing was left to revoke. */
export async function revokeLocalSession(
  request: Request,
  env: Env = process.env,
  deps: LocalSessionDeps = {},
): Promise<boolean> {
  const token = tokenFromCookie(request)
  if (!token) return true
  return (deps.store ?? await oidcSessionStore()).revokeSession(digestAuthSecret(token), deps.now?.() ?? new Date())
}

/** Delete the installation's owner record (a deliberate local reset, not a sign-out). */
export function removeLocalIdentity(env: Env = process.env): void {
  const path = resolveLocalIdentityPath(env)
  if (existsSync(path)) unlinkSync(path)
}
