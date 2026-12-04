/**
 * Bearer authentication for the local native host.
 *
 * A request names a token; the host hashes it and compares digests in constant
 * time. The tenant and principal come from the matched configuration entry,
 * never from the request body or path, so a caller cannot act in another
 * tenant by asking.
 */

import { timingSafeEqual } from 'node:crypto'

import type { TenantScope } from '../utils/types.ts'
import { digestToken, type NativeHostToken } from './config.ts'

export interface AuthenticatedPrincipal extends TenantScope {
  human: boolean
}

export type AuthResult = { ok: true; principal: AuthenticatedPrincipal } | { ok: false; reason: 'missing' | 'invalid' }

export function authenticate(
  authorizationHeader: string | string[] | undefined,
  tokens: NativeHostToken[],
): AuthResult {
  const header = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader
  if (typeof header !== 'string' || header.trim() === '') return { ok: false, reason: 'missing' }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (match === null) return { ok: false, reason: 'missing' }
  const presented = match[1]?.trim()
  if (presented === undefined || presented === '') return { ok: false, reason: 'missing' }

  const presentedDigest = Buffer.from(digestToken(presented), 'utf8')
  let found: NativeHostToken | undefined
  for (const token of tokens) {
    // Compare every entry so the timing does not reveal which one matched.
    const configured = Buffer.from(token.digest, 'utf8')
    if (configured.length === presentedDigest.length && timingSafeEqual(configured, presentedDigest)) found = token
  }
  if (found === undefined) return { ok: false, reason: 'invalid' }
  return {
    ok: true,
    principal: {
      tenantId: found.tenantId,
      principalId: found.principalId,
      human: found.human === true,
    },
  }
}
