import { createHash } from 'node:crypto'
import { connect as connectPlainTcp } from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as connectTls } from 'node:tls'

/**
 * Native SMTP submission.
 *
 * Two security modes, both proven by tests with scripted streams:
 *
 * - implicit TLS (normally port 465): the connection is encrypted from the
 *   first byte, then EHLO and AUTH PLAIN.
 * - STARTTLS (normally port 587): plain TCP to read the greeting and EHLO, a
 *   `STARTTLS` command answered with 220, then the same socket is upgraded with
 *   verified TLS before any credential is sent. A server that does not
 *   advertise STARTTLS, or refuses the command, is refused: there is no
 *   plaintext downgrade.
 *
 * A successful result means the server accepted the message, not that it
 * reached an inbox. Server reply text is never echoed in an error.
 */

export type SmtpMode = 'implicit-tls' | 'starttls'

export interface SmtpConnection {
  host: string
  port: number
  servername: string
  rejectUnauthorized: true
}

export interface SmtpOptions {
  host: string
  port?: number
  username: string
  password: string
  /**
   * Security mode. Defaults to STARTTLS on port 587 and implicit TLS on every
   * other port, so an existing 465 configuration keeps its behaviour.
   */
  mode?: SmtpMode
  /** Plain TCP connector used only by STARTTLS. Defaults to `net.connect`. */
  plainConnector?: (options: { host: string; port: number }) => Duplex
  /** TLS upgrade used only by STARTTLS. Defaults to `tls.connect` over the socket. */
  upgrade?: (socket: Duplex, options: SmtpConnection) => Duplex
}

export interface SmtpAttachment {
  filename: string
  contentType: string
  content: Buffer | string
}

export interface SmtpMessage {
  from: string
  to: string
  subject: string
  text: string
  idempotencyKey: string
  attachments?: readonly SmtpAttachment[]
}

export type SmtpConnector = (options: SmtpConnection) => Duplex

const ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/
const CONTROL = /[\u0000-\u001f\u007f]/
const MAX_REPLY_BYTES = 64 * 1024
const TIMEOUT_MS = 10_000
const MAX_ATTACHMENTS = 10
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

/** A refusal this module decided, safe to repeat. Server text is never included. */
class SmtpRefusal extends Error {}

function refuse(message: string): never {
  throw new SmtpRefusal(message)
}

export function smtpMode(options: Pick<SmtpOptions, 'port' | 'mode'> = {}): SmtpMode {
  if (options.mode !== undefined) {
    if (options.mode !== 'implicit-tls' && options.mode !== 'starttls') {
      refuse('SMTP mode must be implicit-tls or starttls.')
    }
    return options.mode
  }
  return (options.port ?? 465) === 587 ? 'starttls' : 'implicit-tls'
}

export function validateSmtpOptions(options: SmtpOptions): void {
  if (typeof options.host !== 'string' || !/^(?=.{1,253}$)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/.test(options.host)) refuse('SMTP needs a valid server hostname.')
  if (!Number.isInteger(options.port ?? 465) || (options.port ?? 465) < 1 || (options.port ?? 465) > 65535) refuse('SMTP needs a valid TLS port.')
  if (typeof options.username !== 'string' || !options.username || typeof options.password !== 'string' || !options.password || CONTROL.test(options.username + options.password)) refuse('SMTP needs a username and password without control characters.')
  smtpMode(options)
}

function attachmentBytes(attachment: SmtpAttachment): Buffer {
  if (typeof attachment.filename !== 'string' || !/^[^\u0000-\u001f\u007f"\\]{1,200}$/.test(attachment.filename)) {
    refuse('SMTP attachment filenames must be 1 to 200 characters without control characters, quotes or backslashes.')
  }
  if (typeof attachment.contentType !== 'string' || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i.test(attachment.contentType)) {
    refuse('SMTP attachments need a valid content type.')
  }
  if (typeof attachment.content === 'string') return Buffer.from(attachment.content)
  if (Buffer.isBuffer(attachment.content)) return attachment.content
  return refuse('SMTP attachment content must be a string or a Buffer.')
}

/** Validated attachment parts, in the order they will be sent. */
export function attachmentParts(attachments: readonly SmtpAttachment[] | undefined): Array<{ filename: string; contentType: string; content: Buffer }> {
  if (attachments === undefined) return []
  if (!Array.isArray(attachments)) refuse('SMTP attachments must be an array.')
  if (attachments.length > MAX_ATTACHMENTS) refuse(`SMTP accepts at most ${MAX_ATTACHMENTS} attachments.`)
  const parts = attachments.map((attachment) => ({
    filename: attachment.filename,
    contentType: attachment.contentType,
    content: attachmentBytes(attachment),
  }))
  const total = parts.reduce((sum, part) => sum + part.content.byteLength, 0)
  if (total > MAX_ATTACHMENT_BYTES) refuse(`SMTP attachments may not exceed ${MAX_ATTACHMENT_BYTES} bytes in total.`)
  return parts
}

function base64Lines(value: Buffer): string {
  const encoded = value.toString('base64')
  return encoded.length === 0 ? '' : (encoded.match(/.{1,76}/g) ?? []).join('\r\n')
}

/** RFC 2047 encoded words, folded so no header line is longer than about 78 characters. */
function encodedSubject(subject: string): string {
  const parts: string[] = ['']
  for (const character of subject.trim()) {
    const last = parts.length - 1
    if (Buffer.byteLength(parts[last]! + character) > 42) parts.push(character)
    else parts[last] += character
  }
  return parts.map((part) => `=?UTF-8?B?${Buffer.from(part).toString('base64')}?=`).join('\r\n ')
}

function attachmentDisposition(filename: string): string {
  // ASCII names stay readable; anything else is RFC 2231 percent-encoded.
  if (/^[\x20-\x7e]+$/.test(filename)) return `attachment; filename="${filename}"`
  return `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
}

/**
 * The DATA payload for one message.
 *
 * Without attachments the body is exactly the single-part text/plain message
 * that shipped before attachments existed. With attachments it is one
 * multipart/mixed entity whose boundary is derived from the message id, so the
 * same message always serialises to the same bytes.
 */
export function buildSmtpPayload(message: SmtpMessage, messageId: string): string {
  const parts = attachmentParts(message.attachments)
  const body = base64Lines(Buffer.from(message.text))
  const headers = [
    `From: ${message.from}`,
    `To: ${message.to}`,
    `Subject: ${encodedSubject(message.subject)}`,
    `Message-ID: ${messageId}`,
    `Date: ${new Date().toUTCString()}`,
    'MIME-Version: 1.0',
  ]
  if (parts.length === 0) {
    return [
      ...headers,
      'Content-Type: text/plain; charset=utf-8',
      'Content-Transfer-Encoding: base64',
      '',
      body,
      '.',
    ].join('\r\n')
  }
  const boundary = `qs-${createHash('sha256').update(`${messageId}:${parts.length}`).digest('hex').slice(0, 32)}`
  const lines = [
    ...headers,
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ]
  for (const part of parts) {
    lines.push(
      '',
      `--${boundary}`,
      `Content-Type: ${part.contentType}`,
      'Content-Transfer-Encoding: base64',
      `Content-Disposition: ${attachmentDisposition(part.filename)}`,
      '',
      base64Lines(part.content),
    )
  }
  lines.push('', `--${boundary}--`, '.')
  return lines.join('\r\n')
}

interface ReplyReader {
  next(): Promise<{ code: number; lines: string[] }>
  leftover(): string
}

/** Reads one SMTP reply, carrying any bytes a previous reader did not consume. */
function readerFor(socket: Duplex, initial = ''): ReplyReader {
  const chunks = (socket as AsyncIterable<Buffer | string>)[Symbol.asyncIterator]()
  let pending = initial
  const next = async (): Promise<{ code: number; lines: string[] }> => {
    const lines: string[] = []
    let code: number | undefined
    let bytes = 0
    while (true) {
      let end = pending.indexOf('\r\n')
      while (end < 0) {
        const chunk = await chunks.next()
        if (chunk.done) throw new SmtpRefusal('SMTP connection closed')
        pending += Buffer.from(chunk.value).toString('utf8')
        if (Buffer.byteLength(pending) + bytes > MAX_REPLY_BYTES) throw new SmtpRefusal('SMTP reply too large')
        end = pending.indexOf('\r\n')
      }
      const line = pending.slice(0, end)
      pending = pending.slice(end + 2)
      bytes += Buffer.byteLength(line) + 2
      if (bytes > MAX_REPLY_BYTES) throw new SmtpRefusal('SMTP reply too large')
      const match = /^(\d{3})([ -])(.*)$/.exec(line)
      if (!match || (code !== undefined && code !== Number(match[1]))) throw new SmtpRefusal('Invalid SMTP reply')
      code = Number(match[1])
      lines.push(match[3]!)
      if (match[2] === ' ') return { code, lines }
    }
  }
  return { next, leftover: () => pending }
}

async function command(
  reader: ReplyReader,
  socket: Duplex,
  text: string,
  expected: number,
): Promise<{ code: number; lines: string[] }> {
  socket.write(`${text}\r\n`)
  const response = await reader.next()
  if (response.code !== expected) throw new SmtpRefusal(`SMTP command refused (${response.code}, expected ${expected})`)
  return response
}

interface Capabilities {
  auth: string[]
  starttls: boolean
}

async function greetAndEhlo(reader: ReplyReader, socket: Duplex, greeting = true): Promise<Capabilities> {
  if (greeting && (await reader.next()).code !== 220) throw new SmtpRefusal('SMTP greeting refused')
  const response = await command(reader, socket, 'EHLO quicksilver.local', 250)
  const auth = response.lines
    .filter((line) => /^AUTH[ =]/i.test(line))
    .flatMap((line) => line.slice(5).trim().toUpperCase().split(/\s+/).filter(Boolean))
  const starttls = response.lines.some((line) => /^STARTTLS(?:\s|$)/i.test(line))
  return { auth, starttls }
}

function authenticate(
  reader: ReplyReader,
  socket: Duplex,
  options: SmtpOptions,
  capabilities: Capabilities,
  secure: boolean,
): Promise<{ code: number; lines: string[] }> {
  // The TLS guarantee is a precondition here, not an assumption about the caller:
  // a plaintext connection may never receive a credential.
  if (!secure) throw new SmtpRefusal('SMTP refuses to send credentials without TLS')
  if (!capabilities.auth.includes('PLAIN')) throw new SmtpRefusal('SMTP requires AUTH PLAIN over TLS')
  const auth = Buffer.from(`\0${options.username}\0${options.password}`).toString('base64')
  return command(reader, socket, `AUTH PLAIN ${auth}`, 235)
}

async function submit(
  reader: ReplyReader,
  socket: Duplex,
  message: SmtpMessage,
  messageId: string,
): Promise<void> {
  await command(reader, socket, `MAIL FROM:<${message.from}>`, 250)
  await command(reader, socket, `RCPT TO:<${message.to}>`, 250)
  await command(reader, socket, 'DATA', 354)
  await command(reader, socket, buildSmtpPayload(message, messageId), 250)
}

function waitFor(socket: Duplex, event: 'connect' | 'secureConnect'): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once(event, () => resolve())
    socket.once('error', reject)
    socket.once('close', () => reject(new Error(`SMTP connection closed before ${event}`)))
  })
}

const defaultConnector: SmtpConnector = (options) => connectTls({
  host: options.host,
  port: options.port,
  servername: options.servername,
  rejectUnauthorized: options.rejectUnauthorized,
})

const defaultPlainConnector = (options: { host: string; port: number }): Duplex =>
  connectPlainTcp({ host: options.host, port: options.port })

const defaultUpgrade = (socket: Duplex, options: SmtpConnection): Duplex => connectTls({
  socket,
  servername: options.servername,
  rejectUnauthorized: options.rejectUnauthorized,
})

export async function sendSmtpMail(
  options: SmtpOptions,
  message: SmtpMessage,
  connector: SmtpConnector = defaultConnector,
): Promise<{ messageId: string }> {
  validateSmtpOptions(options)
  if (!ADDRESS.test(message.from) || !ADDRESS.test(message.to)) refuse('SMTP needs single mailbox addresses.')
  if (!message.subject.trim() || CONTROL.test(message.subject) || message.subject.length > 200 || !message.text.trim() || message.text.length > 5000) {
    refuse('SMTP needs a valid subject and text body.')
  }
  // Attachments are checked before a connection exists, so an invalid part
  // cannot leave a half-written message on the server.
  attachmentParts(message.attachments)

  const mode = smtpMode(options)
  const port = options.port ?? (mode === 'starttls' ? 587 : 465)
  const connection: SmtpConnection = { host: options.host, port, servername: options.host, rejectUnauthorized: true }
  const messageId = `<${createHash('sha256').update(JSON.stringify([message.from, message.to, message.idempotencyKey])).digest('hex')}@quicksilver.local>`
  const opened: Duplex[] = []
  const timer = setTimeout(() => {
    for (const socket of opened) socket.destroy(new Error('SMTP timeout'))
  }, TIMEOUT_MS)
  let accepted = false

  try {
    let active: Duplex
    let reader: ReplyReader
    let capabilities: Capabilities

    if (mode === 'starttls') {
      active = (options.plainConnector ?? defaultPlainConnector)({ host: options.host, port })
      opened.push(active)
      await waitFor(active, 'connect')
      reader = readerFor(active)
      const before = await greetAndEhlo(reader, active)
      if (!before.starttls) refuse('SMTP server does not offer STARTTLS; refusing to send credentials in plaintext.')
      await command(reader, active, 'STARTTLS', 220)
      if (reader.leftover() !== '') refuse('SMTP sent unexpected data before TLS started.')
      const secure = (options.upgrade ?? defaultUpgrade)(active, connection)
      opened.push(secure)
      await waitFor(secure, 'secureConnect')
      active = secure
      reader = readerFor(secure)
      // RFC 3207: after the upgrade the client restates EHLO; no greeting is resent.
      capabilities = await greetAndEhlo(reader, active, false)
      await authenticate(reader, active, options, capabilities, true)
    } else {
      active = connector(connection)
      opened.push(active)
      await waitFor(active, 'secureConnect')
      reader = readerFor(active)
      capabilities = await greetAndEhlo(reader, active)
      await authenticate(reader, active, options, capabilities, true)
    }

    await submit(reader, active, message, messageId)
    accepted = true
    active.end('QUIT\r\n')
    return { messageId }
  } catch (error) {
    if (accepted) return { messageId }
    if (error instanceof SmtpRefusal) {
      throw new Error(`SMTP submission failed: ${error.message}. It may or may not have been accepted; check the mailbox before retrying.`)
    }
    throw new Error('SMTP submission failed. It may or may not have been accepted; check the mailbox before retrying.')
  } finally {
    clearTimeout(timer)
    for (const socket of opened) socket.destroy()
  }
}
