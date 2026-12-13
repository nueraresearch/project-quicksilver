/**
 * Native inbound email: a bounded IMAP client, a MIME parser and thread
 * handling, with no vendor webhook and no npm dependency.
 *
 * The transport is read-only in the product sense: it authenticates to one
 * mailbox over verified TLS, fetches unseen messages, marks them seen and
 * returns parsed messages grouped into threads. It never sends.
 *
 * Inbound identity is deliberately weak. The `From` header is whatever the
 * sender wrote, so `senderIdentity` reports `verified: false` unless the caller
 * supplies a verifier that read an authentication result (DKIM/SPF/DMARC). An
 * inbound message must never be treated as approval authority: approvals come
 * from the kernel and a verified human, not from a header.
 *
 * The socket is injected so tests run with no network and no certificate. The
 * client refuses a socket that does not report itself encrypted before it
 * writes a single byte, so a downgrade cannot happen by misconfiguration.
 */
import { createHash } from 'node:crypto'
import type { Duplex } from 'node:stream'
import { connect } from 'node:tls'

export type InboundErrorCode = 'imap' | 'auth' | 'mime' | 'input'

/** Typed, safe failure: no credential and no server text ever reaches it. */
export class InboundError extends Error {
  readonly code: InboundErrorCode

  constructor(code: InboundErrorCode, message: string) {
    super(message)
    this.name = 'InboundError'
    this.code = code
  }
}

/** A TLS socket, or a stand-in that reports `encrypted: true` in a test. */
export type ImapSocket = Duplex & { encrypted?: boolean }

export type ImapConnector = (options: {
  host: string
  port: number
  servername: string
  rejectUnauthorized: true
}) => ImapSocket

export interface ImapOptions {
  host: string
  port?: number
  username: string
  password: string
  /** Mailbox to select; `INBOX` by default. */
  mailbox?: string
}

const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/
const CONTROL = /[\u0000-\u001f\u007f]/
const REPLY_LIMIT = 2 * 1024 * 1024
const TIMEOUT_MS = 10_000
const MAX_DEPTH = 5
const MAX_PARTS = 100

export function validateImapOptions(options: ImapOptions): void {
  if (typeof options.host !== 'string' || !HOSTNAME.test(options.host)) throw new InboundError('input', 'IMAP needs a valid server hostname.')
  const port = options.port ?? 993
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InboundError('input', 'IMAP needs a valid TLS port.')
  if (typeof options.username !== 'string' || !options.username || CONTROL.test(options.username)) throw new InboundError('input', 'IMAP needs a username without control characters.')
  if (typeof options.password !== 'string' || !options.password || CONTROL.test(options.password)) throw new InboundError('input', 'IMAP needs a password without control characters.')
  const mailbox = options.mailbox ?? 'INBOX'
  if (!mailbox.trim() || mailbox.length > 200 || CONTROL.test(mailbox)) throw new InboundError('input', 'IMAP needs a mailbox name without control characters.')
}

const defaultConnector: ImapConnector = (options) => connect(options)

/** Quotes one IMAP string; a control character is refused, never escaped. */
function quoted(value: string): string {
  if (CONTROL.test(value)) throw new InboundError('input', 'IMAP string contains a control character.')
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** Bounded line and literal reader over the socket. */
class ReplyReader {
  private readonly socket: Duplex
  private readonly limit: number
  private readonly iterator: AsyncIterator<Buffer | string>
  private pending: Buffer = Buffer.alloc(0)
  private total = 0
  private failure: Error | undefined
  private ended = false

  constructor(socket: Duplex, limit: number) {
    this.socket = socket
    this.limit = limit
    this.iterator = socket[Symbol.asyncIterator]() as AsyncIterator<Buffer | string>
    socket.on('error', (error: Error) => {
      this.failure = new InboundError('imap', `IMAP connection failed: ${error.name}.`)
    })
  }

  fail(error: Error): void {
    this.failure = error
  }

  private async fill(): Promise<void> {
    if (this.failure) throw this.failure
    let next: IteratorResult<Buffer | string>
    try {
      next = await this.iterator.next()
    } catch {
      throw this.failure ?? new InboundError('imap', 'IMAP connection closed.')
    }
    if (next.done) {
      this.ended = true
      throw this.failure ?? new InboundError('imap', 'IMAP connection closed.')
    }
    const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(String(next.value), 'utf8')
    this.total += chunk.length
    if (this.total > this.limit) throw new InboundError('imap', 'IMAP reply exceeds the supported size.')
    this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk])
  }

  async line(): Promise<string> {
    for (;;) {
      const end = this.pending.indexOf('\r\n')
      if (end >= 0) {
        const line = this.pending.subarray(0, end).toString('utf8')
        this.pending = this.pending.subarray(end + 2)
        return line
      }
      if (this.pending.length > this.limit) throw new InboundError('imap', 'IMAP reply line exceeds the supported size.')
      if (this.ended) throw this.failure ?? new InboundError('imap', 'IMAP connection closed in the middle of a line.')
      await this.fill()
    }
  }

  async bytes(count: number): Promise<Buffer> {
    if (!Number.isInteger(count) || count < 0 || count > this.limit) throw new InboundError('imap', 'IMAP literal length is out of range.')
    while (this.pending.length < count) {
      if (this.ended) throw this.failure ?? new InboundError('imap', 'IMAP connection closed during a literal; the message was not accepted.')
      await this.fill()
    }
    const value = this.pending.subarray(0, count)
    this.pending = this.pending.subarray(count)
    return value
  }
}

/**
 * One authenticated IMAP session. Every command has a tag, every reply is
 * bounded, and a `NO`/`BAD` becomes a typed error rather than a partial read.
 */
class ImapSession {
  private readonly socket: ImapSocket
  private readonly reader: ReplyReader
  private tag = 0
  private readonly timer: ReturnType<typeof setTimeout>

  constructor(socket: ImapSocket) {
    this.socket = socket
    this.reader = new ReplyReader(socket, REPLY_LIMIT)
    this.timer = setTimeout(() => {
      const error = new InboundError('imap', 'IMAP session timed out.')
      this.reader.fail(error)
      socket.destroy()
    }, TIMEOUT_MS)
    this.timer.unref?.()
  }

  close(): void {
    clearTimeout(this.timer)
    this.socket.destroy()
  }

  async greeting(): Promise<void> {
    const line = await this.reader.line()
    if (!/^\* (?:OK|PREAUTH)\b/.test(line)) throw new InboundError('imap', 'IMAP server did not greet the session.')
  }

  /** Sends one command and collects its untagged lines, including literals. */
  async command(text: string, kind: 'auth' | 'imap' = 'imap', onLiteral?: (data: Buffer) => void): Promise<string[]> {
    this.tag += 1
    const tag = `a${this.tag}`
    this.socket.write(`${tag} ${text}\r\n`)
    const untagged: string[] = []
    for (;;) {
      const line = await this.reader.line()
      const literal = /\{(\d+)\}$/.exec(line)
      if (literal) {
        const data = await this.reader.bytes(Number(literal[1]))
        onLiteral?.(data)
        continue
      }
      if (line.startsWith(`${tag} `)) {
        const status = line.slice(tag.length + 1, tag.length + 3)
        if (status === 'OK') return untagged
        throw kind === 'auth'
          ? new InboundError('auth', 'IMAP login was refused. Check the mailbox credentials.')
          : new InboundError('imap', `IMAP command was ${status === 'NO' ? 'refused' : 'rejected'}.`)
      }
      untagged.push(line)
    }
  }
}

// ── MIME parsing ───────────────────────────────────────────────────────────

export interface InboundAttachment {
  filename: string
  contentType: string
  bytes: Buffer
}

export interface InboundMessage {
  from: string
  to: string[]
  subject: string
  messageId: string
  inReplyTo: string
  references: string[]
  date: string
  text: string
  html?: string
  attachments: InboundAttachment[]
}

export interface SenderIdentity {
  address: string
  displayName?: string
  /** False unless a caller-supplied verifier accepted an authentication result. */
  verified: boolean
}

/** Splits an entity into its header block and its body. */
function splitEntity(raw: string): { headers: Record<string, string>; body: string } {
  const match = /\r?\n\r?\n/.exec(raw)
  if (!match) return { headers: parseHeaders(raw), body: '' }
  return { headers: parseHeaders(raw.slice(0, match.index)), body: raw.slice(match.index + match[0].length) }
}

/** Unfolds continuation lines and keeps the first value for a repeated header. */
function parseHeaders(head: string): Record<string, string> {
  const headers: Record<string, string> = {}
  let current: string | undefined
  for (const raw of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(raw) && current !== undefined) {
      headers[current] = `${headers[current]} ${raw.trim()}`
      continue
    }
    const separator = raw.indexOf(':')
    if (separator <= 0) continue
    const name = raw.slice(0, separator).trim().toLowerCase()
    if (!/^[a-z0-9-]+$/.test(name)) continue
    current = undefined
    if (headers[name] === undefined) {
      headers[name] = raw.slice(separator + 1).trim()
      current = name
    }
  }
  return headers
}

function parseContentType(value: string): { type: string; params: Record<string, string> } {
  const parts = value.split(';')
  const type = (parts.shift() ?? 'text/plain').trim().toLowerCase()
  const params: Record<string, string> = {}
  for (const part of parts) {
    const separator = part.indexOf('=')
    if (separator <= 0) continue
    const name = part.slice(0, separator).trim().toLowerCase()
    let raw = part.slice(separator + 1).trim()
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) raw = raw.slice(1, -1).replace(/\\(.)/g, '$1')
    params[name] = raw
  }
  return { type, params }
}

/** RFC 2047 encoded words, both `B` (base64) and `Q` (quoted-printable). */
export function decodeWords(value: string): string {
  // Whitespace between two encoded words is a separator, not content.
  return value.replace(/(\?=)\s+(=\?)/g, '$1$2').replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_match, charset: string, encoding: string, data: string) => {
    try {
      const bytes = encoding.toLowerCase() === 'b'
        ? Buffer.from(data, 'base64')
        : Buffer.from(data.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'binary')
      return new TextDecoder(charset.toLowerCase() === 'utf-8' ? 'utf-8' : charset.toLowerCase()).decode(bytes)
    } catch {
      return value
    }
  })
}

function decodeTransfer(body: string, encoding: string): Buffer {
  const kind = encoding.trim().toLowerCase()
  if (kind === 'base64') {
    const compact = body.replace(/\s+/g, '')
    if (compact.length % 4 === 1 || /[^A-Za-z0-9+/=]/.test(compact)) throw new InboundError('mime', 'A base64 part is malformed.')
    return Buffer.from(compact, 'base64')
  }
  if (kind === 'quoted-printable') {
    const bytes: number[] = []
    for (let index = 0; index < body.length; index += 1) {
      const character = body[index]!
      if (character === '=') {
        const rest = body.slice(index + 1, index + 3)
        if (rest === '\r\n') { index += 2; continue }
        if (rest === '\n') { index += 1; continue }
        if (!/^[0-9A-Fa-f]{2}$/.test(rest)) throw new InboundError('mime', 'A quoted-printable escape is malformed.')
        bytes.push(Number.parseInt(rest, 16))
        index += 2
        continue
      }
      bytes.push(character.charCodeAt(0))
    }
    return Buffer.from(bytes)
  }
  return Buffer.from(body, 'utf8')
}

/** Splits a multipart body into its parts; a missing closing boundary fails. */
function splitMultipart(body: string, boundary: string): string[] {
  const delimiter = `--${boundary}`
  const closing = `--${boundary}--`
  const segments: string[] = []
  let current: string[] | undefined
  let closed = false
  for (const line of body.split(/\r?\n/)) {
    if (line === closing) {
      closed = true
      if (current) segments.push(current.join('\r\n'))
      current = undefined
      break
    }
    if (line === delimiter) {
      if (current) segments.push(current.join('\r\n'))
      current = []
      continue
    }
    if (current) current.push(line)
  }
  if (!closed) throw new InboundError('mime', 'A multipart body has no closing boundary.')
  return segments.map((segment) => segment.replace(/^\r?\n/, ''))
}

interface WalkedParts {
  text: string[]
  html: string[]
  attachments: InboundAttachment[]
  parts: number
}

function walk(headers: Record<string, string>, body: string, depth: number, out: WalkedParts): void {
  if (depth > MAX_DEPTH) throw new InboundError('mime', 'MIME nesting is deeper than the supported limit.')
  out.parts += 1
  if (out.parts > MAX_PARTS) throw new InboundError('mime', 'MIME message has more parts than the supported limit.')
  const contentType = parseContentType(headers['content-type'] ?? 'text/plain')
  const encoding = headers['content-transfer-encoding'] ?? ''
  if (contentType.type.startsWith('multipart/')) {
    const boundary = contentType.params.boundary
    if (!boundary) throw new InboundError('mime', 'A multipart part has no boundary.')
    for (const segment of splitMultipart(body, boundary)) {
      const entity = splitEntity(segment)
      walk(entity.headers, entity.body, depth + 1, out)
    }
    return
  }
  const disposition = parseContentType(headers['content-disposition'] ?? '')
  const filename = disposition.params.filename ?? contentType.params.name
  if (disposition.type === 'attachment' || filename) {
    out.attachments.push({
      filename: decodeWords(filename ?? 'attachment'),
      contentType: contentType.type,
      bytes: decodeTransfer(body, encoding),
    })
    return
  }
  const decoded = decodeTransfer(body, encoding).toString('utf8')
  if (contentType.type === 'text/html') out.html.push(decoded)
  else if (contentType.type === 'text/plain') out.text.push(decoded)
}

function bareMessageId(value: string): string {
  return value.trim().replace(/^<|>$/g, '')
}

function addresses(value: string): string[] {
  if (!value.trim()) return []
  return value.split(',').map((entry) => entry.trim()).filter(Boolean)
}

export function parseMessage(raw: Buffer | string): InboundMessage {
  const text = typeof raw === 'string' ? raw : raw.toString('utf8')
  if (!text.trim()) throw new InboundError('mime', 'An inbound message must not be empty.')
  const { headers, body } = splitEntity(text)
  const walked: WalkedParts = { text: [], html: [], attachments: [], parts: 0 }
  walk(headers, body, 1, walked)
  const message: InboundMessage = {
    from: decodeWords(headers.from ?? ''),
    to: addresses(headers.to ?? ''),
    subject: decodeWords(headers.subject ?? ''),
    messageId: bareMessageId(headers['message-id'] ?? ''),
    inReplyTo: bareMessageId(headers['in-reply-to'] ?? ''),
    references: (headers.references ?? '').split(/\s+/).map(bareMessageId).filter(Boolean),
    date: headers.date ?? '',
    text: walked.text.join('\n').trim(),
    attachments: walked.attachments,
  }
  if (walked.html.length > 0) message.html = walked.html.join('\n').trim()
  return message
}

// ── Threads ────────────────────────────────────────────────────────────────

export interface InboundThread {
  key: string
  subject: string
  messages: InboundMessage[]
}

/**
 * The thread a message belongs to: the root of its `References` chain, else
 * the message it replies to, else the message itself. Deterministic, so two
 * runs over the same mailbox group the same way.
 */
export function threadKey(message: Pick<InboundMessage, 'messageId' | 'inReplyTo' | 'references'>): string {
  const candidates = [message.references[0], message.inReplyTo, message.messageId]
  const root = candidates.find((value) => typeof value === 'string' && value.trim() !== '')
  return root ?? '(no-message-id)'
}

/** Strips repeated `Re:`, `Fw:` and `Fwd:` prefixes, never the subject itself. */
export function normaliseSubject(subject: string): string {
  let current = subject.trim()
  for (;;) {
    const next = current.replace(/^\s*(?:re|fw|fwd)\s*:\s*/i, '')
    if (next === current) break
    current = next
  }
  return current.trim()
}

/** Groups messages into threads, ordered by the first message seen per thread. */
export function groupThreads(messages: readonly InboundMessage[]): InboundThread[] {
  const threads = new Map<string, InboundThread>()
  for (const message of messages) {
    const key = threadKey(message)
    const existing = threads.get(key)
    if (existing) {
      existing.messages.push(message)
      continue
    }
    threads.set(key, { key, subject: normaliseSubject(message.subject), messages: [message] })
  }
  return [...threads.values()]
}

// ── Identity ───────────────────────────────────────────────────────────────

export type InboundVerifier = (message: InboundMessage) => boolean

/**
 * Who the message claims to come from. `verified` is true only when a caller's
 * verifier accepted an authentication result. This identity is for routing and
 * display: inbound mail is not approval authority, and no kernel decision may
 * be taken from it.
 */
export function senderIdentity(message: InboundMessage, verifier?: InboundVerifier): SenderIdentity {
  const match = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(decodeWords(message.from))
  const address = match ? match[2]!.toLowerCase() : (message.from.trim().split(/\s+/).pop() ?? '').toLowerCase()
  const displayName = match && match[1] ? match[1].replace(/^"|"$/g, '') : undefined
  const identity: SenderIdentity = { address, verified: verifier ? verifier(message) === true : false }
  if (displayName) identity.displayName = displayName
  return identity
}

// ── Polling ────────────────────────────────────────────────────────────────

export interface PollResult {
  messages: InboundMessage[]
  threads: InboundThread[]
  counts: { fetched: number; unseen: number; skipped: number }
}

/**
 * Polls one mailbox: authenticate over verified TLS, search unseen, fetch each
 * message with `BODY.PEEK[]`, parse it, mark it seen, then log out. A message
 * that cannot be parsed is counted as skipped and left unseen, so a retry can
 * see it again; nothing is invented from a malformed body.
 */
export async function pollInbox(options: ImapOptions, connector: ImapConnector = defaultConnector): Promise<PollResult> {
  validateImapOptions(options)
  const socket = connector({
    host: options.host,
    port: options.port ?? 993,
    servername: options.host,
    rejectUnauthorized: true,
  })
  if (socket.encrypted !== true) {
    socket.destroy()
    throw new InboundError('imap', 'IMAP requires an established TLS socket; nothing was sent in the clear.')
  }
  const session = new ImapSession(socket)
  const messages: InboundMessage[] = []
  let unseen = 0
  let skipped = 0
  try {
    await session.greeting()
    await session.command('CAPABILITY')
    await session.command(`LOGIN ${quoted(options.username)} ${quoted(options.password)}`, 'auth')
    await session.command(`SELECT ${quoted(options.mailbox ?? 'INBOX')}`)
    const search = await session.command('UID SEARCH UNSEEN')
    const uids = search
      .filter((line) => /^\* SEARCH\b/.test(line))
      .flatMap((line) => line.replace(/^\* SEARCH\b/, '').trim().split(/\s+/).filter(Boolean))
    unseen = uids.length
    for (const uid of uids) {
      let literal: Buffer | undefined
      await session.command(`UID FETCH ${uid} (BODY.PEEK[])`, 'imap', (data) => { literal = data })
      if (literal === undefined) throw new InboundError('imap', 'IMAP FETCH returned no message body.')
      try {
        messages.push(parseMessage(literal))
      } catch (error) {
        if (!(error instanceof InboundError) || error.code !== 'mime') throw error
        skipped += 1
        continue
      }
      await session.command(`UID STORE ${uid} +FLAGS (\\Seen)`)
    }
    try {
      await session.command('LOGOUT')
    } catch {
      // The server may close the connection as it says goodbye; the poll is done.
    }
    return { messages, threads: groupThreads(messages), counts: { fetched: messages.length, unseen, skipped } }
  } finally {
    session.close()
  }
}

/** A small in-memory mailbox for tests and for dry runs of a poll. */
export class RecordingMailbox {
  private readonly messages: InboundMessage[] = []

  add(message: InboundMessage): void {
    this.messages.push(message)
  }

  addRaw(raw: Buffer | string): InboundMessage {
    const message = parseMessage(raw)
    this.add(message)
    return message
  }

  list(): InboundMessage[] {
    return [...this.messages]
  }

  threads(): InboundThread[] {
    return groupThreads(this.messages)
  }

  counts(): { messages: number; threads: number } {
    return { messages: this.messages.length, threads: this.threads().length }
  }

  /** A stable digest of the mailbox's business content, for a rehearsal log. */
  digest(): string {
    return `sha256:${createHash('sha256').update(JSON.stringify(this.messages.map((message) => [message.messageId, message.subject, message.text]))).digest('hex')}`
  }
}
