/**
 * Bearer authentication for the local native host.
 *
 * Two credentials are accepted, both derived from configuration and never from
 * a request body or path:
 *
 * - A static bearer token, hashed and compared against configured digests in
 *   constant time. This is the service path: the CLI, tests and server jobs.
 * - A short-lived assertion the console mints for the person it authenticated
 *   (`./assertion.ts`). This is the per-person path: the tenant, principal and
 *   human flag come from the signed claim, so two console users are two
 *   principals rather than one shared service identity.
 *
 * A host without an `assertionKey` accepts only static tokens, which means a
 * console pointed at it would collapse every user into one principal. The
 * console therefore refuses to call a host without the key rather than fall
 * back to the shared token.
 */

import { timingSafeEqual } from 'node:crypto'

import type { TenantScope } from '../utils/types.ts'
import type { GovernorServiceRole } from '../governor/roles.ts'
import { digestToken, type NativeHostToken } from './config.ts'
import { verifyAssertion } from './assertion.ts'

export interface AuthenticatedPrincipal extends TenantScope {
  human: boolean
}

export type AuthCredential = 'static-token' | 'assertion'

export type AuthResult =
  | { ok: true; principal: AuthenticatedPrincipal; credential: AuthCredential; governorRole?: GovernorServiceRole }
  | { ok: false; reason: 'missing' | 'invalid' }

/** What the assertion check needs from the request being served. */
export interface AssertionRequestContext {
  assertionKey: string
  method: string
  path: string
  /** Tenants the host already serves; a claim for any other tenant is refused. */
  allowedTenants: readonly string[]
  now?: Date
}

function bearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const match = /^Bearer\s+(.+)$/i.exec(value.trim())
  const presented = match?.[1]?.trim()
  return presented === undefined || presented === '' ? undefined : presented
}

function matchStaticToken(presented: string, tokens: NativeHostToken[]): NativeHostToken | undefined {
  const presentedDigest = Buffer.from(digestToken(presented), 'utf8')
  let found: NativeHostToken | undefined
  for (const token of tokens) {
    // Compare every entry so the timing does not reveal which one matched.
    const configured = Buffer.from(token.digest, 'utf8')
    if (configured.length === presentedDigest.length && timingSafeEqual(configured, presentedDigest)) found = token
  }
  return found
}

export function authenticate(
  authorizationHeader: string | string[] | undefined,
  tokens: NativeHostToken[],
  context?: AssertionRequestContext,
): AuthResult {
  const presented = bearerToken(authorizationHeader)
  if (presented === undefined) return { ok: false, reason: 'missing' }

  const found = matchStaticToken(presented, tokens)
  if (found !== undefined) {
    return {
      ok: true,
      principal: {
        tenantId: found.tenantId,
        principalId: found.principalId,
        human: found.human === true,
      },
      credential: 'static-token',
      ...(found.governorRole === undefined ? {} : { governorRole: found.governorRole }),
    }
  }

  if (context === undefined) return { ok: false, reason: 'invalid' }

  const verified = verifyAssertion(presented, {
    key: context.assertionKey,
    method: context.method,
    path: context.path,
    allowedTenants: context.allowedTenants,
    ...(context.now === undefined ? {} : { now: context.now }),
  })
  if (!verified.ok) {
    // One reason for every assertion failure: a caller learns only that the
    // credential was refused, not which check it failed.
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true, principal: verified.principal, credential: 'assertion' }
}
