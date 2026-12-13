/**
 * Inbound email, proved without a network, a certificate or a mailbox.
 *
 * The IMAP server is a scripted stream, so every assertion is about the client
 * and the parser rather than about a mock that agrees with them: the replies
 * are real IMAP framing with a literal, and the MIME bytes are a real multipart
 * message with base64, quoted-printable and an encoded-word subject.
 */
import assert from 'node:assert/strict'
import { Duplex } from 'node:stream'
import { test } from 'node:test'

import {
  InboundError,
  RecordingMailbox,
  decodeWords,
  groupThreads,
  normaliseSubject,
  parseMessage,
  pollInbox,
  senderIdentity,
  threadKey,
  type ImapSocket,
  type InboundMessage,
} from './inbound.ts'

type Handler = (command: string, tag: string, reply: (text: string) => void, server: FakeImap) => void

class FakeImap extends Duplex {
  encrypted: boolean
  readonly written: string[] = []
  private buffer = ''
  private readonly handler: Handler

  constructor(handler: Handler, options: { encrypted?: boolean } = {}) {
    super()
    this.handler = handler
    this.encrypted = options.encrypted ?? true
    this.push('* OK scripted IMAP ready\r\n')
  }

  _read(): void {}

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.buffer += chunk.toString('utf8')
    for (;;) {
      const end = this.buffer.indexOf('\r\n')
      if (end < 0) break
      const line = this.buffer.slice(0, end)
      this.buffer = this.buffer.slice(end + 2)
      this.written.push(line)
      const space = line.indexOf(' ')
      this.handler(line.slice(space + 1), line.slice(0, space), (text) => this.push(Buffer.from(text, 'utf8')), this)
    }
    callback()
  }
}

const socketOf = (server: FakeImap): ImapSocket => server as unknown as ImapSocket

function multipartMessage(): Buffer {
  const html = Buffer.from('<b>Café</b>').toString('base64')
  const attachment = Buffer.from('%PDF-1.4 plan').toString('base64')
  return Buffer.from([
    'From: "Ana" <Ana@Example.com>',
    'To: ops@example.com, "Bo" <bo@example.com>',
    'Subject: =?UTF-8?B?UmU6IFBsYW4=?=',
    'Message-ID: <reply-1@example.com>',
    'In-Reply-To: <root@example.com>',
    'References: <root@example.com> <reply-1@example.com>',
    'Date: Mon, 01 Jun 2026 10:00:00 +0000',
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="outer"',
    '',
    '--outer',
    'Content-Type: multipart/alternative; boundary="inner"',
    '',
    '--inner',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    'Caf=C3=A9 at 10:00.',
    '--inner',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    html,
    '--inner--',
    '--outer',
    'Content-Type: application/pdf; name="plan.pdf"',
    'Content-Disposition: attachment; filename="plan.pdf"',
    'Content-Transfer-Encoding: base64',
    '',
    attachment,
    '--outer--',
    '',
  ].join('\r\n'), 'utf8')
}

function mailboxServer(raw: Buffer, overrides: Partial<{ loginRefused: boolean; truncate: boolean }> = {}): FakeImap {
  return new FakeImap((command, tag, reply, server) => {
    if (command.startsWith('CAPABILITY')) return reply(`${tag} OK CAPABILITY completed\r\n`)
    if (command.startsWith('LOGIN')) {
      return reply(overrides.loginRefused ? `${tag} NO [AUTHENTICATIONFAILED] invalid credentials\r\n` : `${tag} OK LOGIN completed\r\n`)
    }
    if (command.startsWith('SELECT')) return reply(`* 1 EXISTS\r\n${tag} OK [READ-WRITE] SELECT completed\r\n`)
    if (command.startsWith('UID SEARCH')) return reply(`* SEARCH 7\r\n${tag} OK SEARCH completed\r\n`)
    if (command.startsWith('UID FETCH')) {
      if (overrides.truncate) {
        reply(`* 1 FETCH (UID 7 BODY[] {9999}\r\npartial`)
        server.destroy()
        return
      }
      reply(`* 1 FETCH (UID 7 BODY[] {${raw.length}}\r\n`)
      reply(raw.toString('utf8'))
      return reply(`)\r\n${tag} OK FETCH completed\r\n`)
    }
    if (command.startsWith('UID STORE')) return reply(`${tag} OK STORE completed\r\n`)
    if (command.startsWith('LOGOUT')) return reply(`* BYE logging out\r\n${tag} OK LOGOUT completed\r\n`)
    return reply(`${tag} BAD unknown command\r\n`)
  })
}

const base = { host: 'imap.example.com', username: 'me@example.com', password: 'correct horse battery' }

test('polls a mailbox: greeting, login, select, search, literal fetch, mark seen, logout', async () => {
  const raw = multipartMessage()
  const server = mailboxServer(raw)
  const result = await pollInbox(base, () => socketOf(server))

  assert.equal(result.counts.unseen, 1)
  assert.equal(result.counts.fetched, 1)
  assert.equal(result.counts.skipped, 0)
  assert.equal(result.messages.length, 1)
  const message = result.messages[0]!
  assert.equal(message.subject, 'Re: Plan')
  assert.equal(message.text, 'Café at 10:00.')
  assert.equal(message.html, '<b>Café</b>')
  assert.equal(message.attachments.length, 1)
  assert.equal(message.attachments[0]!.filename, 'plan.pdf')
  assert.equal(message.attachments[0]!.bytes.toString('utf8'), '%PDF-1.4 plan')
  assert.deepEqual(message.references, ['root@example.com', 'reply-1@example.com'])
  assert.equal(result.threads.length, 1)
  assert.equal(result.threads[0]!.key, 'root@example.com')

  // Order matters: nothing is written before the session is authenticated, and
  // the message is marked seen only after it was read.
  assert.match(server.written[0]!, /^a\d+ CAPABILITY$/)
  assert.match(server.written[1]!, /^a\d+ LOGIN /)
  assert.match(server.written[2]!, /^a\d+ SELECT "INBOX"$/)
  assert.match(server.written[3]!, /^a\d+ UID SEARCH UNSEEN$/)
  assert.match(server.written[4]!, /^a\d+ UID FETCH 7 \(BODY\.PEEK\[\]\)$/)
  assert.match(server.written[5]!, /^a\d+ UID STORE 7 \+FLAGS \(\\Seen\)$/)
  assert.match(server.written[6]!, /^a\d+ LOGOUT$/)
  assert.equal(server.encrypted, true)
})

test('a refused login is a typed error that never echoes the password', async () => {
  const server = mailboxServer(multipartMessage(), { loginRefused: true })
  await assert.rejects(pollInbox(base, () => socketOf(server)), (error: unknown) => {
    assert.ok(error instanceof InboundError)
    assert.equal(error.code, 'auth')
    assert.ok(!error.message.includes(base.password), 'the password must not appear in the error')
    assert.ok(!error.message.includes('AUTHENTICATIONFAILED'), 'server text must not be echoed')
    return true
  })
})

test('a malformed literal fails closed instead of inventing a message', async () => {
  const server = mailboxServer(multipartMessage(), { truncate: true })
  await assert.rejects(pollInbox(base, () => socketOf(server)), (error: unknown) => {
    assert.ok(error instanceof InboundError)
    assert.equal(error.code, 'imap')
    assert.match(error.message, /literal|closed/i)
    return true
  })
})

test('refuses a socket that is not encrypted before writing anything', async () => {
  const server = new FakeImap(() => {}, { encrypted: false })
  await assert.rejects(pollInbox(base, () => socketOf(server)), (error: unknown) => {
    assert.ok(error instanceof InboundError)
    assert.match(error.message, /TLS/)
    return true
  })
  assert.deepEqual(server.written, [])
})

test('an empty inbox returns no messages and skips the fetch', async () => {
  const server = new FakeImap((command, tag, reply) => {
    if (command.startsWith('UID SEARCH')) return reply(`* SEARCH\r\n${tag} OK SEARCH completed\r\n`)
    if (command.startsWith('LOGOUT')) return reply(`${tag} OK LOGOUT completed\r\n`)
    return reply(`${tag} OK completed\r\n`)
  })
  const result = await pollInbox(base, () => socketOf(server))
  assert.deepEqual(result.messages, [])
  assert.deepEqual(result.threads, [])
  assert.deepEqual(result.counts, { fetched: 0, unseen: 0, skipped: 0 })
  assert.ok(!server.written.some((line) => line.includes('FETCH')))
})

test('parses MIME: base64, quoted-printable, encoded words and an attachment', () => {
  const message = parseMessage(multipartMessage())
  assert.equal(message.from, '"Ana" <Ana@Example.com>')
  assert.deepEqual(message.to, ['ops@example.com', '"Bo" <bo@example.com>'])
  assert.equal(message.text, 'Café at 10:00.')
  assert.equal(message.html, '<b>Café</b>')
  assert.equal(message.attachments[0]!.contentType, 'application/pdf')
  assert.equal(decodeWords('=?UTF-8?Q?Caf=C3=A9?= and =?UTF-8?B?UGxhbg==?='), 'Café and Plan')
  assert.equal(decodeWords('=?UTF-8?B?UGxhbg==?= =?UTF-8?B?VHdv?='), 'PlanTwo')
})

test('refuses malformed MIME rather than dropping it', () => {
  const noBoundary = ['Content-Type: multipart/mixed', '', '--x', 'hello', '--x--'].join('\r\n')
  assert.throws(() => parseMessage(noBoundary), (error: unknown) => error instanceof InboundError && error.code === 'mime')
  const unclosed = ['Content-Type: multipart/mixed; boundary="x"', '', '--x', 'Content-Type: text/plain', '', 'hi'].join('\r\n')
  assert.throws(() => parseMessage(unclosed), (error: unknown) => error instanceof InboundError && error.code === 'mime')
  assert.throws(() => parseMessage('   '), (error: unknown) => error instanceof InboundError && error.code === 'mime')
})

const message = (overrides: Partial<InboundMessage>): InboundMessage => ({
  from: 'Ana <ana@example.com>',
  to: ['ops@example.com'],
  subject: 'Plan',
  messageId: 'root@example.com',
  inReplyTo: '',
  references: [],
  date: '',
  text: 'body',
  attachments: [],
  ...overrides,
})

test('threads group a reply chain by its References root and normalise subjects', () => {
  const root = message({ subject: 'Plan' })
  const reply = message({ subject: 'Re: Plan', messageId: 'reply@example.com', inReplyTo: 'root@example.com', references: ['root@example.com'] })
  const deep = message({ subject: 'Re: Fwd: Re: Plan', messageId: 'deep@example.com', references: ['root@example.com', 'reply@example.com'] })
  const other = message({ subject: 'Budget', messageId: 'budget@example.com' })

  assert.equal(threadKey(reply), 'root@example.com')
  assert.equal(threadKey(deep), 'root@example.com')
  assert.equal(threadKey(other), 'budget@example.com')
  assert.equal(normaliseSubject('Re: Fwd: Re: Plan'), 'Plan')
  assert.equal(normaliseSubject('Regarding: Plan'), 'Regarding: Plan')

  const threads = groupThreads([root, reply, other, deep])
  assert.equal(threads.length, 2)
  assert.equal(threads[0]!.key, 'root@example.com')
  assert.equal(threads[0]!.messages.length, 3)
  assert.equal(threads[0]!.subject, 'Plan')
  assert.equal(threads[1]!.key, 'budget@example.com')
})

test('inbound identity is unverified unless a caller supplies a verifier', () => {
  const unverified = senderIdentity(message({}))
  assert.equal(unverified.address, 'ana@example.com')
  assert.equal(unverified.displayName, 'Ana')
  assert.equal(unverified.verified, false)

  const verified = senderIdentity(message({ from: 'ana@example.com' }), () => true)
  assert.equal(verified.address, 'ana@example.com')
  assert.equal(verified.verified, true)

  const rejected = senderIdentity(message({}), () => false)
  assert.equal(rejected.verified, false)
})

test('the recording mailbox keeps messages, threads and a stable digest', () => {
  const mailbox = new RecordingMailbox()
  mailbox.add(message({}))
  mailbox.addRaw(multipartMessage())
  // The raw message replies to the first one, so both land in one thread.
  assert.deepEqual(mailbox.counts(), { messages: 2, threads: 1 })
  assert.equal(mailbox.digest(), mailbox.digest())
  assert.match(mailbox.digest(), /^sha256:[0-9a-f]{64}$/)
})
