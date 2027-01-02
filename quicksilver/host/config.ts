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
import { validateAuthorityPublicKey, type AuthorityAssertionKeyConfig, type AuthorityKeyStatus } from './authority-assertion.ts'
import { parseGovernorRoleMapping, type GovernorRoleAssignmentInput, type GovernorServiceRole } from '../governor/roles.ts'
import { REPLAY_HMAC_KEY_MAX_LENGTH, REPLAY_HMAC_KEY_MIN_LENGTH } from '../governor/replay.ts'
import { DEFAULT_GOVERNOR_IDENTITY, GOVERNOR_PRINCIPALS } from '../governor/types.ts'

export interface NativeHostToken {
  /** `sha256:` followed by 64 lowercase hex characters. */
  digest: string
  tenantId: string
  principalId: string
  /** True only for a principal the operator has verified as a human. */
  human?: boolean
  /**
   * Distinct governor service role for a static service token. Static tokens
   * can never carry the human authority role.
   */
  governorRole?: GovernorServiceRole
}

export interface NativeHostGovernorConfig {
  /** Explicit server-side role assignments: [{ principalId, role }, ...]. */
  roleAssignments: GovernorRoleAssignmentInput[]
  /** Append-only governor audit log path. Defaults beside the host data. */
  auditPath?: string
  /** Ed25519 verification keys for human-authority assertions. */
  authorityAssertionKeys: AuthorityAssertionKeyConfig[]
  /** Key used to digest authority request bodies into replay tombstones. */
  replayHmacKey: string
  /** Stable id for the active replay digest key. */
  replayKeyId?: string
  /** Older replay digest keys accepted for looking up existing tombstones during rotation. */
  replayVerifyHmacKeys?: Array<{ keyId: string; key: string }>
  /** Path for the persistent replay tombstone store. Defaults under governor state. */
  replayTombstonePath?: string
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
  /** Protected governor gateway configuration. Unset disables governor routes. */
  governor?: NativeHostGovernorConfig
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
    let governorRole: GovernorServiceRole | undefined
    if (entry.governorRole !== undefined) {
      if (entry.governorRole !== 'executor' && entry.governorRole !== 'verifier') {
        refuse(
          'invalid-input',
          `Token ${index} cannot carry governor role ${String(entry.governorRole)}; static tokens can carry only the executor or verifier service role and never the human authority role.`,
        )
      }
      governorRole = entry.governorRole
    }
    return {
      digest,
      tenantId: tenantId.trim(),
      principalId: principalId.trim(),
      ...(entry.human === true ? { human: true } : {}),
      ...(governorRole === undefined ? {} : { governorRole }),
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

  let governor: NativeHostGovernorConfig | undefined
  if (value.governor !== undefined) {
    if (!isPlainObject(value.governor)) refuse('invalid-input', 'The native host governor config must be an object.')
    const allowedGovernorKeys = new Set([
      'roleAssignments',
      'auditPath',
      'authorityAssertionKeys',
      'replayHmacKey',
      'replayKeyId',
      'replayVerifyHmacKeys',
      'replayTombstonePath',
    ])
    for (const key of Object.keys(value.governor)) {
      if (!allowedGovernorKeys.has(key)) {
        refuse('invalid-input', `The native host governor config has an unknown field ${key}.`)
      }
    }
    const mapping = parseGovernorRoleMapping(value.governor.roleAssignments, DEFAULT_GOVERNOR_IDENTITY)
    const auditPath = value.governor.auditPath
    if (auditPath !== undefined && (typeof auditPath !== 'string' || auditPath.trim() === '')) {
      refuse('invalid-input', 'The native host governor auditPath must be a file path.')
    }

    const rawKeys = value.governor.authorityAssertionKeys
    if (!Array.isArray(rawKeys) || rawKeys.length === 0) {
      refuse('invalid-input', 'The native host governor config needs at least one Ed25519 authority verification key.')
    }
    const keyIds = new Set<string>()
    let activeKeys = 0
    const authorityAssertionKeys: AuthorityAssertionKeyConfig[] = rawKeys.map((entry, index) => {
      if (!isPlainObject(entry)) refuse('invalid-input', `Authority key ${index} must be an object.`)
      if (typeof entry.keyId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(entry.keyId)) {
        refuse('invalid-input', `Authority key ${index} needs a valid keyId.`)
      }
      if (keyIds.has(entry.keyId)) refuse('invalid-input', `Authority key ${index} repeats keyId ${entry.keyId}.`)
      keyIds.add(entry.keyId)
      if (entry.status !== 'active' && entry.status !== 'verify-only' && entry.status !== 'revoked') {
        refuse('invalid-input', `Authority key ${index} status must be active, verify-only, or revoked.`)
      }
      if (entry.status === 'active') activeKeys++
      if (typeof entry.publicKey !== 'string' || entry.publicKey.includes('PRIVATE KEY')) {
        refuse('invalid-input', `Authority key ${index} must hold only a public verification key.`)
      }
      try {
        validateAuthorityPublicKey(entry.publicKey)
      } catch {
        refuse('invalid-input', `Authority key ${index} is not a valid Ed25519 public key.`)
      }
      return { keyId: entry.keyId, publicKey: entry.publicKey, status: entry.status as AuthorityKeyStatus }
    })
    if (activeKeys !== 1) refuse('invalid-input', 'The governor authority keyring must have exactly one active key.')

    const replayHmacKey = value.governor.replayHmacKey
    if (
      typeof replayHmacKey !== 'string' ||
      replayHmacKey.length < REPLAY_HMAC_KEY_MIN_LENGTH ||
      replayHmacKey.length > REPLAY_HMAC_KEY_MAX_LENGTH
    ) {
      refuse(
        'invalid-input',
        `The native host governor replayHmacKey must be ${REPLAY_HMAC_KEY_MIN_LENGTH}-${REPLAY_HMAC_KEY_MAX_LENGTH} characters.`,
      )
    }
    const replayKeyId = value.governor.replayKeyId
    if (replayKeyId !== undefined && (typeof replayKeyId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(replayKeyId))) {
      refuse('invalid-input', 'The native host governor replayKeyId is not valid.')
    }
    let replayVerifyHmacKeys: Array<{ keyId: string; key: string }> | undefined
    if (value.governor.replayVerifyHmacKeys !== undefined) {
      if (!Array.isArray(value.governor.replayVerifyHmacKeys)) {
        refuse('invalid-input', 'The native host governor replayVerifyHmacKeys must be an array.')
      }
      const seen = new Set<string>()
      replayVerifyHmacKeys = value.governor.replayVerifyHmacKeys.map((entry, index) => {
        if (!isPlainObject(entry)) refuse('invalid-input', `Replay verification key ${index} must be an object.`)
        if (typeof entry.keyId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(entry.keyId)) {
          refuse('invalid-input', `Replay verification key ${index} needs a valid keyId.`)
        }
        if (seen.has(entry.keyId)) refuse('invalid-input', `Replay verification key ${index} repeats keyId ${entry.keyId}.`)
        seen.add(entry.keyId)
        if (
          typeof entry.key !== 'string' ||
          entry.key.length < REPLAY_HMAC_KEY_MIN_LENGTH ||
          entry.key.length > REPLAY_HMAC_KEY_MAX_LENGTH
        ) {
          refuse('invalid-input', `Replay verification key ${index} has an invalid key length.`)
        }
        return { keyId: entry.keyId, key: entry.key }
      })
    }
    const replayTombstonePath = value.governor.replayTombstonePath
    if (replayTombstonePath !== undefined && (typeof replayTombstonePath !== 'string' || replayTombstonePath.trim() === '')) {
      refuse('invalid-input', 'The native host governor replayTombstonePath must be a file path.')
    }

    governor = {
      roleAssignments: [
        { principalId: mapping.authority, role: 'authority' },
        { principalId: mapping.executor, role: 'executor' },
        { principalId: mapping.verifier, role: 'verifier' },
      ],
      authorityAssertionKeys,
      replayHmacKey,
      ...(replayKeyId === undefined ? {} : { replayKeyId: replayKeyId.trim() }),
      ...(replayVerifyHmacKeys === undefined ? {} : { replayVerifyHmacKeys }),
      ...(replayTombstonePath === undefined ? {} : { replayTombstonePath: replayTombstonePath.trim() }),
      ...(auditPath === undefined ? {} : { auditPath: auditPath.trim() }),
    }
  }

  // Static token policy for the governor boundary: no static token may map to
  // the human authority principal or role, no static token may name the
  // internal lifecycle principal, and service tokens carry only their own
  // distinct executor/verifier role.
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token.principalId === GOVERNOR_PRINCIPALS.authority) {
      refuse('invalid-input', `Token ${index} maps to the human governor authority principal; static tokens cannot grant governor authority.`)
    }
    if (token.principalId === GOVERNOR_PRINCIPALS.lifecycle) {
      refuse('invalid-input', `Token ${index} maps to the internal governor lifecycle principal; the lifecycle has no external credential.`)
    }
    if (token.governorRole !== undefined) {
      const expected = token.governorRole === 'executor' ? GOVERNOR_PRINCIPALS.executor : GOVERNOR_PRINCIPALS.verifier
      if (token.principalId !== expected) {
        refuse('invalid-input', `Token ${index} carries governor role ${token.governorRole} but names ${token.principalId}; it must name ${expected}.`)
      }
      if (token.human === true) {
        refuse('invalid-input', `Token ${index} carries a governor service role and cannot be marked human.`)
      }
    }
    if (governor !== undefined) {
      const mapped = governor.roleAssignments.find((entry) => entry.principalId === token.principalId)
      if (mapped !== undefined) {
        if (mapped.role === 'authority') {
          refuse('invalid-input', `Token ${index} is mapped to governor authority; static tokens cannot grant governor authority.`)
        }
        if (token.governorRole !== mapped.role) {
          refuse('invalid-input', `Token ${index} must carry the distinct governor ${mapped.role} service role assigned to ${token.principalId}.`)
        }
        if (token.human === true) {
          refuse('invalid-input', `Token ${index} is a governor service token and cannot be marked human.`)
        }
      }
    }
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
    ...(governor === undefined ? {} : { governor }),
  }
}
