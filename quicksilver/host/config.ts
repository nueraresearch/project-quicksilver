/**
 * Configuration for the local native host.
 *
 * Fail closed: a host with no principals, a malformed digest, an invalid
 * tenant, or an unsafe port refuses to start rather than serving anything.
 * Only digests of bearer tokens are stored; the tokens themselves never are.
 */

import { createHash } from 'node:crypto'

import { isPlainObject, refuse } from '../utils/refusal.ts'
import { TENANT_ID_PATTERN } from '../utils/types.ts'
import { ASSERTION_MAX_KEY_LENGTH, ASSERTION_MIN_KEY_LENGTH } from './assertion.ts'

export interface NativeHostToken {
  /** `sha256:` followed by 64 lowercase hex characters. */
  digest: string
  tenantId: string
  principalId: string
  /** True only for a principal the operator has verified as a human. */
  human?: boolean
}

export interface NativeHostConfig {
  dataDir: string
  /**
   * Where the C1 operator collections live. Defaults to `dataDir`, so the
   * ontology records and the operator shadow store share one native root.
   */
  operatorDataDir?: string
  tokens: NativeHostToken[]
  host?: string
  port?: number
  maxBodyBytes?: number
  /**
   * Shared with the console, which mints a short-lived assertion per signed-in
   * person. Without it the host accepts only the static bearer tokens above,
   * so every console caller would collapse into one principal.
   */
  assertionKey?: string
  /**
   * The one principal in this tenant who may approve their own decisions, with
   * a written justification. Unset means separation of duties always holds.
   */
  soleOperatorId?: string
}

export const DEFAULT_NATIVE_HOST = '127.0.0.1'
export const DEFAULT_NATIVE_PORT = 8788
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024
export const TOKEN_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/

export function digestToken(token: string): string {
  return `sha256:${createHash('sha256').update(token, 'utf8').digest('hex')}`
}

export function parseNativeHostConfig(value: unknown): NativeHostConfig {
  if (!isPlainObject(value)) refuse('invalid-input', 'The native host config must be a JSON object.')

  const dataDir = value.dataDir
  if (typeof dataDir !== 'string' || dataDir.trim() === '') refuse('invalid-input', 'The native host config needs a dataDir.')

  const operatorDataDir = value.operatorDataDir
  if (operatorDataDir !== undefined && (typeof operatorDataDir !== 'string' || operatorDataDir.trim() === '')) {
    refuse('invalid-input', 'The native host operatorDataDir must be a directory.')
  }

  const rawTokens = value.tokens
  if (!Array.isArray(rawTokens) || rawTokens.length === 0) {
    refuse('invalid-input', 'The native host config needs at least one token; a host with no principals would serve nobody.')
  }

  const digests = new Set<string>()
  const tokens = rawTokens.map((entry, index) => {
    if (!isPlainObject(entry)) refuse('invalid-input', `Token ${index} must be an object.`)
    const digest = entry.digest
    if (typeof digest !== 'string' || !TOKEN_DIGEST_PATTERN.test(digest)) {
      refuse('invalid-input', `Token ${index} needs a sha256:<64 hex> digest; store only the digest, never the token.`)
    }
    if (digests.has(digest)) refuse('invalid-input', `Token ${index} repeats a digest already configured.`)
    digests.add(digest)
    const tenantId = entry.tenantId
    if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId.trim())) {
      refuse('invalid-input', `Token ${index} needs a valid tenantId.`)
    }
    const principalId = entry.principalId
    if (typeof principalId !== 'string' || principalId.trim() === '') {
      refuse('invalid-input', `Token ${index} needs a principalId.`)
    }
    if (entry.human !== undefined && typeof entry.human !== 'boolean') {
      refuse('invalid-input', `Token ${index} has a non-boolean human flag.`)
    }
    return {
      digest,
      tenantId: tenantId.trim(),
      principalId: principalId.trim(),
      ...(entry.human === true ? { human: true } : {}),
    }
  })

  const host = value.host === undefined ? undefined : value.host
  if (host !== undefined && (typeof host !== 'string' || host.trim() === '')) refuse('invalid-input', 'The native host host must be an address.')
  const port = value.port === undefined ? undefined : value.port
  if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)) {
    refuse('invalid-input', 'The native host port must be an integer between 0 and 65535.')
  }
  const maxBodyBytes = value.maxBodyBytes === undefined ? undefined : value.maxBodyBytes
  if (maxBodyBytes !== undefined && (typeof maxBodyBytes !== 'number' || !Number.isInteger(maxBodyBytes) || maxBodyBytes < 1)) {
    refuse('invalid-input', 'The native host maxBodyBytes must be a positive integer.')
  }

  const assertionKey = value.assertionKey
  if (assertionKey !== undefined) {
    if (typeof assertionKey !== 'string') refuse('invalid-input', 'The native host assertionKey must be a string.')
    if (assertionKey.length < ASSERTION_MIN_KEY_LENGTH || assertionKey.length > ASSERTION_MAX_KEY_LENGTH) {
      refuse(
        'invalid-input',
        `The native host assertionKey must be ${ASSERTION_MIN_KEY_LENGTH}-${ASSERTION_MAX_KEY_LENGTH} characters; store it only in the console and host environment.`,
      )
    }
  }
  const soleOperatorId = value.soleOperatorId
  if (soleOperatorId !== undefined && (typeof soleOperatorId !== 'string' || soleOperatorId.trim() === '' || soleOperatorId.length > 128)) {
    refuse('invalid-input', 'The native host soleOperatorId must be a non-empty id of at most 128 characters.')
  }

  return {
    dataDir: dataDir.trim(),
    ...(operatorDataDir === undefined ? {} : { operatorDataDir: operatorDataDir.trim() }),
    tokens,
    ...(host === undefined ? {} : { host: host.trim() }),
    ...(port === undefined ? {} : { port }),
    ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
    ...(assertionKey === undefined ? {} : { assertionKey }),
    ...(soleOperatorId === undefined ? {} : { soleOperatorId: soleOperatorId.trim() }),
  }
}
