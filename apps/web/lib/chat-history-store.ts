/**
 * The native chat history store.
 *
 * A conversation is stored per tenant and per principal in an owner-only JSON
 * file beside the other native console stores. The browser no longer holds the
 * only copy: a reload, a new tab or another device for the same person reads
 * the same turns from this store.
 *
 * Retention is explicit: the newest 20 turns are kept and every turn older
 * than 30 days is dropped. "New conversation" deletes the principal's file.
 * A malformed file is treated as no history rather than as authority; the chat
 * still works, and the next append replaces it.
 */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isPlainObject, refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import { TENANT_ID_PATTERN } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

import type { NativeCaller } from './native-host.ts'
import { nativeDataDir } from './native-store-dir.ts'

export const CHAT_HISTORY_DIR_ENV = 'QUICKSILVER_CHAT_HISTORY_DIR'
export const CHAT_HISTORY_LIMIT = 20
export const CHAT_HISTORY_RETENTION_DAYS = 30
const MAX_QUESTION_CHARS = 2_000
const MAX_RESPONSE_BYTES = 64_000

export interface ChatTurn {
  question: string
  response: Record<string, unknown>
  at: string
}

interface ChatHistoryFile {
  version: 1
  turns: ChatTurn[]
}

type Env = Readonly<Record<string, string | undefined>>

/** Where the console keeps chat history. The native data root by default. */
function chatHistoryDir(env: Env = process.env): string {
  const configured = env[CHAT_HISTORY_DIR_ENV]?.trim()
  if (configured) return configured
  return join(nativeDataDir(env, 'quicksilver-web-chat'), 'chat-history')
}

function tenantOf(env: Env): string {
  const tenantId = env.QUICKSILVER_TENANT_ID?.trim() || 'default'
  if (!TENANT_ID_PATTERN.test(tenantId)) {
    refuse('invalid-input', 'A tenant id is required for chat history: 2-63 characters, starting with a letter or digit.')
  }
  return tenantId
}

function principalOf(caller: NativeCaller): string {
  const principalId = typeof caller?.principalId === 'string' ? caller.principalId.trim() : ''
  if (principalId === '') refuse('unauthorized', 'An authenticated principal is required for chat history.')
  return principalId
}

/** The file for one principal. The id is hashed, so it cannot leave the tenant directory. */
function historyPath(tenantId: string, principalId: string, env: Env): string {
  const digest = createHash('sha256').update(principalId).digest('hex').slice(0, 32)
  return join(chatHistoryDir(env), tenantId, `${digest}.json`)
}

/** True when a stored entry still has the shape a view can read. */
function isStoredTurn(value: unknown): value is ChatTurn {
  return isPlainObject(value)
    && typeof value.question === 'string' && value.question.trim() !== ''
    && isPlainObject(value.response) && typeof value.response.answer === 'string'
    && typeof value.at === 'string' && !Number.isNaN(Date.parse(value.at))
}

/** The newest 20 turns that are no older than 30 days, oldest first. */
function retainedChatTurns(turns: readonly ChatTurn[], now: Date): ChatTurn[] {
  const cutoff = now.getTime() - CHAT_HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1_000
  return turns
    .filter((turn) => Date.parse(turn.at) >= cutoff)
    .sort((left, right) => left.at.localeCompare(right.at))
    .slice(-CHAT_HISTORY_LIMIT)
}

function readTurns(path: string): ChatTurn[] {
  if (!existsSync(path)) return []
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    const turns = isPlainObject(parsed) && Array.isArray(parsed.turns) ? parsed.turns : []
    return turns.filter(isStoredTurn)
  } catch {
    // A corrupt history is not a source of truth; start empty, never refuse a chat.
    return []
  }
}

/** Write the whole file through a sibling temp file, so a crash cannot truncate it. */
function writeTurns(path: string, turns: readonly ChatTurn[]): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${randomUUID()}.tmp`
  const body: ChatHistoryFile = { version: 1, turns: [...turns] }
  const fd = openSync(temporary, 'w', 0o600)
  try {
    writeSync(fd, `${JSON.stringify(body)}\n`, undefined, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
}

/** One writer at a time per file, so two answers cannot drop each other's turn. */
const queues = new Map<string, Promise<unknown>>()

function exclusive<T>(key: string, work: () => T): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve()
  // A failed write must not stop the next one, so `work` handles both outcomes.
  const next = previous.then(work, work)
  const tail = next.then(() => undefined, () => undefined)
  queues.set(key, tail)
  // The caller handles `next`; this side branch only forgets a settled writer.
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key)
  })
  return next
}

function parseTurn(question: unknown, response: unknown, at: string): ChatTurn {
  if (typeof question !== 'string' || question.trim().length < 2 || question.length > MAX_QUESTION_CHARS) {
    refuse('invalid-input', `A chat question must be a string of 2 to ${MAX_QUESTION_CHARS.toLocaleString('en-US')} characters.`)
  }
  if (!isPlainObject(response) || typeof response.answer !== 'string' || response.answer.trim() === '') {
    refuse('invalid-input', 'A chat turn needs a response object with a non-empty answer.')
  }
  if (Buffer.byteLength(JSON.stringify(response), 'utf8') > MAX_RESPONSE_BYTES) {
    refuse('payload-too-large', `A stored chat response must be at most ${MAX_RESPONSE_BYTES} bytes.`)
  }
  return { question: question.trim(), response: structuredClone(response), at }
}

/**
 * The principal's retained turns, oldest first. Expired turns are removed from
 * the file too, so retention does not only hide them from this read.
 */
export async function loadChatHistory(caller: NativeCaller, env: Env = process.env): Promise<ChatTurn[]> {
  const tenantId = tenantOf(env)
  const path = historyPath(tenantId, principalOf(caller), env)
  return exclusive(path, () => {
    const stored = readTurns(path)
    const turns = retainedChatTurns(stored, new Date())
    if (turns.length !== stored.length) writeTurns(path, turns)
    return turns
  })
}

/** Append one finished turn and return the retained history. */
export async function appendChatTurn(
  caller: NativeCaller,
  question: unknown,
  response: unknown,
  env: Env = process.env,
): Promise<ChatTurn[]> {
  const tenantId = tenantOf(env)
  const path = historyPath(tenantId, principalOf(caller), env)
  return exclusive(path, () => {
    const now = new Date()
    const turn = parseTurn(question, response, now.toISOString())
    const turns = retainedChatTurns([...readTurns(path), turn], now)
    writeTurns(path, turns)
    return turns
  })
}

/** Delete the principal's conversation. A missing file is already clear. */
export async function clearChatHistory(caller: NativeCaller, env: Env = process.env): Promise<void> {
  const tenantId = tenantOf(env)
  const path = historyPath(tenantId, principalOf(caller), env)
  await exclusive(path, () => {
    if (existsSync(path)) unlinkSync(path)
  })
}
