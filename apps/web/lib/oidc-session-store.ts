import { createHash, timingSafeEqual } from 'node:crypto'
import { closeSync, existsSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { nativeDataDir } from './native-store-dir.ts'
import { tmpdir } from 'node:os'
import type { Principal } from '@quicksilver/kernel/identity'

export interface OidcLoginTransaction {
  stateDigest: string
  browserBindingDigest: string
  nonce: string
  codeVerifier: string
  returnTo: string
  createdAt: string
  expiresAt: string
}

export interface OidcWebSession {
  tokenDigest: string
  identity: { issuer: string; subject: string }
  principal: Principal
  createdAt: string
  expiresAt: string
  revokedAt?: string
}

/** The auth store contains only digests for browser secrets; PKCE material expires after ten minutes. */
export interface OidcSessionStore {
  createLoginTransaction(transaction: OidcLoginTransaction): Promise<void>
  consumeLoginTransaction(stateDigest: string, browserBindingDigest: string, now: Date): Promise<OidcLoginTransaction | null>
  createSession(session: OidcWebSession): Promise<void>
  getSession(tokenDigest: string, now: Date): Promise<OidcWebSession | null>
  revokeSession(tokenDigest: string, at: Date): Promise<boolean>
}

let configuredStore: OidcSessionStore | undefined

/** Dependency seam for isolated auth tests and deployment composition. */
export function setOidcSessionStore(store: OidcSessionStore | undefined): void {
  configuredStore = store
}

export function digestAuthSecret(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/**
 * Resolve the durable JSONL path for OIDC session state.
 *
 * Mirrors the other native stores: an explicit path, then the native data
 * directory (`QUICKSILVER_DATA_DIR` or `QUICKSILVER_NATIVE_DATA_DIR`, a test
 * tmpdir under `NODE_TEST_CONTEXT`, and `data/native` on a clean install). A
 * session store is not a credential: a fresh install must resolve it without
 * one, or local sign-in fails on the first request.
 */
export function resolveOidcSessionStorePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.QUICKSILVER_OIDC_SESSION_STORE_PATH?.trim()
  if (configured) return configured
  const dataDir = env.QUICKSILVER_DATA_DIR?.trim() || env.QUICKSILVER_NATIVE_DATA_DIR?.trim()
  if (dataDir) return join(dataDir, 'oidc-sessions.jsonl')
  if (process.env.NODE_TEST_CONTEXT) return join(tmpdir(), `quicksilver-web-oidc-sessions-${process.pid}.jsonl`)
  return join(nativeDataDir(env, 'quicksilver-web-oidc-sessions'), 'oidc-sessions.jsonl')
}

function readRecords(path: string): unknown[] {
  if (!existsSync(path)) return []
  const raw = readFileSync(path, 'utf8')
  if (!raw.trim()) return []
  const out: unknown[] = []
  for (const line of raw.trim().split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { out.push(JSON.parse(trimmed)) } catch { /* skip corrupted lines */ }
  }
  return out
}

function appendRecord(path: string, record: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const fd = openSync(path, 'a', 0o600)
  try {
    // The record holds session digests, never tokens; keep it owner-only anyway.
    fchmodSync(fd, 0o600)
    writeSync(fd, `${JSON.stringify(record)}\n`, undefined, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Native, process-independent file-backed OIDC session store. Login transactions
 * and sessions are appended as JSONL records; consumption/revocation are
 * recorded as append-only markers so the store stays append-only and crash-safe.
 */
export function nativeOidcSessionStore(path: string = resolveOidcSessionStorePath()): OidcSessionStore {
  return {
    async createLoginTransaction(transaction) {
      const records = readRecords(path)
      if (records.some((r) => (r as { kind?: string; transaction?: { stateDigest?: string } }).kind === 'login'
        && (r as { transaction?: { stateDigest?: string } }).transaction?.stateDigest === transaction.stateDigest)) {
        throw new Error('A login transaction with this state already exists.')
      }
      appendRecord(path, { kind: 'login', transaction })
    },

    async consumeLoginTransaction(stateDigest, browserBindingDigest, now) {
      const records = readRecords(path)
      const consumed = new Set(records
        .filter((r) => (r as { kind?: string }).kind === 'login-consumed')
        .map((r) => (r as { stateDigest?: string }).stateDigest))
      const loginRecord = records
        .filter((r) => (r as { kind?: string }).kind === 'login')
        .map((r) => (r as { transaction?: OidcLoginTransaction }).transaction)
        .find((t) => t?.stateDigest === stateDigest)
      if (!loginRecord || consumed.has(stateDigest)) return null
      if (typeof loginRecord.expiresAt !== 'string' || Date.parse(loginRecord.expiresAt) <= now.getTime()) return null
      if (typeof loginRecord.browserBindingDigest !== 'string') return null
      const expectedBinding = Buffer.from(loginRecord.browserBindingDigest, 'hex')
      const suppliedBinding = Buffer.from(browserBindingDigest, 'hex')
      if (expectedBinding.length !== 32 || suppliedBinding.length !== 32 || !timingSafeEqual(expectedBinding, suppliedBinding)) return null
      if (typeof loginRecord.nonce !== 'string'
        || typeof loginRecord.codeVerifier !== 'string'
        || typeof loginRecord.returnTo !== 'string'
        || typeof loginRecord.createdAt !== 'string') return null
      appendRecord(path, { kind: 'login-consumed', stateDigest, consumedAt: now.toISOString() })
      return {
        stateDigest,
        browserBindingDigest: loginRecord.browserBindingDigest,
        nonce: loginRecord.nonce,
        codeVerifier: loginRecord.codeVerifier,
        returnTo: loginRecord.returnTo,
        createdAt: loginRecord.createdAt,
        expiresAt: loginRecord.expiresAt,
      }
    },

    async createSession(session) {
      appendRecord(path, { kind: 'session', session })
    },

    async getSession(tokenDigest, now) {
      const records = readRecords(path)
      const revoked = new Set(records
        .filter((r) => (r as { kind?: string }).kind === 'session-revoked')
        .map((r) => (r as { tokenDigest?: string }).tokenDigest))
      const sessions = records
        .filter((r) => (r as { kind?: string }).kind === 'session')
        .map((r) => (r as { session?: OidcWebSession }).session)
        .filter((s): s is OidcWebSession => !!s && s.tokenDigest === tokenDigest)
      if (sessions.length === 0) return null
      const session = sessions[sessions.length - 1]
      if (revoked.has(tokenDigest) || session.revokedAt) return null
      if (typeof session.createdAt !== 'string' || typeof session.expiresAt !== 'string'
        || !session.principal || typeof session.principal !== 'object') return null
      if (Date.parse(session.expiresAt) <= now.getTime()) return null
      return {
        tokenDigest,
        identity: session.identity,
        principal: session.principal,
        createdAt: session.createdAt,
        expiresAt: session.expiresAt,
        ...(typeof session.revokedAt === 'string' ? { revokedAt: session.revokedAt } : {}),
      }
    },

    async revokeSession(tokenDigest, at) {
      const records = readRecords(path)
      const revoked = new Set(records
        .filter((r) => (r as { kind?: string }).kind === 'session-revoked')
        .map((r) => (r as { tokenDigest?: string }).tokenDigest))
      const sessions = records
        .filter((r) => (r as { kind?: string }).kind === 'session')
        .map((r) => (r as { session?: OidcWebSession }).session)
        .filter((s): s is OidcWebSession => !!s && s.tokenDigest === tokenDigest)
      if (sessions.length === 0) return false
      const session = sessions[sessions.length - 1]
      if (revoked.has(tokenDigest) || session.revokedAt) return false
      appendRecord(path, { kind: 'session-revoked', tokenDigest, revokedAt: at.toISOString() })
      return true
    },
  }
}

export async function oidcSessionStore(): Promise<OidcSessionStore> {
  if (configuredStore) return configuredStore
  return nativeOidcSessionStore()
}
