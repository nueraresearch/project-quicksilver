import assert from 'node:assert/strict'
import { Duplex } from 'node:stream'
import { test } from 'node:test'

import { buildSmtpPayload, sendSmtpMail, smtpMode, type SmtpConnector, type SmtpMessage } from './smtp.ts'

// No network and no certificates: every server is a scripted Duplex, and the
// TLS upgrade is an injected seam. A pass here proves the protocol order this
// module writes, not that a real mail server accepted anything.

const PASSWORD = 'mail-' + 'p'.repeat(16)
const MESSAGE: SmtpMessage = {
  from: 'owner@example.com',
  to: 'ops@example.com',
  subject: 'Plan',
  text: 'hello',
  idempotencyKey: 'acme:1',
}

interface PlainOptions {
  starttls: 'ok' | '454' | 'none'
}

/** A plaintext server: greeting, EHLO with or without STARTTLS, nothing else. */
function plainServer(writes: string[], events: string[], options: PlainOptions): Duplex {
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const line = chunk.toString()
      writes.push(line)
      if (line.startsWith('EHLO')) {
        this.push(options.starttls === 'none'
          ? '250-smtp.example.com\r\n250 AUTH PLAIN\r\n'
          : '250-smtp.example.com\r\n250-STARTTLS\r\n250 AUTH PLAIN\r\n')
      } else if (line.startsWith('STARTTLS')) {
        events.push('starttls')
        this.push(options.starttls === '454' ? '454 TLS not available\r\n' : '220 ready to start TLS\r\n')
      } else {
        // Any other command on the plaintext socket is a protocol violation.
        events.push('plain:' + line.slice(0, 4))
        this.push('500 unexpected command in plaintext\r\n')
      }
      callback()
    },
  })
  queueMicrotask(() => {
    stream.emit('connect')
    stream.push('220 smtp.example.com ready\r\n')
  })
  return stream
}

/** An encrypted server stub. It has no greeting unless one is asked for. */
function tlsServer(writes: string[], events: string[], options: { greeting?: boolean } = {}): Duplex {
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const line = chunk.toString()
      writes.push(line)
      if (line.startsWith('EHLO')) this.push('250-smtp.example.com\r\n250 AUTH PLAIN LOGIN\r\n')
      else if (line.startsWith('AUTH')) {
        events.push('auth')
        this.push('235 authenticated\r\n')
      } else if (line.startsWith('MAIL FROM') || line.startsWith('RCPT TO')) this.push('250 ok\r\n')
      else if (line.startsWith('DATA')) this.push('354 send message\r\n')
      else if (line.startsWith('QUIT')) { /* close quietly */ }
      else this.push('250 queued\r\n')
      callback()
    },
  })
  queueMicrotask(() => {
    stream.emit('secureConnect')
    if (options.greeting) stream.push('220 smtp.example.com ready\r\n')
  })
  return stream
}

function options(overrides: Record<string, unknown>) {
  return {
    host: 'smtp.example.com',
    port: 587,
    username: 'owner@example.com',
    password: PASSWORD,
    ...overrides,
  }
}

test('STARTTLS on 587 upgrades the socket before any credential and submits', async () => {
  const plainWrites: string[] = []
  const tlsWrites: string[] = []
  const events: string[] = []
  const result = await sendSmtpMail(options({
    plainConnector: () => plainServer(plainWrites, events, { starttls: 'ok' }),
    upgrade: () => {
      events.push('upgrade')
      return tlsServer(tlsWrites, events)
    },
  }), MESSAGE)

  assert.match(result.messageId, /^<[0-9a-f]{64}@quicksilver\.local>$/)
  assert.ok(plainWrites.some((line) => line.startsWith('STARTTLS')))
  assert.equal(plainWrites.some((line) => line.startsWith('AUTH')), false, 'a credential must never cross the plaintext socket')
  assert.ok(tlsWrites.some((line) => line.startsWith('AUTH PLAIN ')))
  assert.ok(tlsWrites.some((line) => line.startsWith('EHLO')))
  assert.ok(tlsWrites.some((line) => line.includes('Message-ID: <')))
  assert.ok(events.indexOf('upgrade') < events.indexOf('auth'), 'AUTH is written only after the TLS socket exists')
})

test('a server that does not advertise STARTTLS is refused with no plaintext downgrade', async () => {
  const plainWrites: string[] = []
  let upgrades = 0
  await assert.rejects(
    sendSmtpMail(options({
      plainConnector: () => plainServer(plainWrites, [], { starttls: 'none' }),
      upgrade: () => {
        upgrades += 1
        return tlsServer([], [])
      },
    }), MESSAGE),
    /STARTTLS/,
  )
  assert.equal(upgrades, 0, 'the socket is never upgraded when the server refuses to offer TLS')
  assert.equal(plainWrites.some((line) => line.startsWith('AUTH')), false)
  assert.equal(plainWrites.some((line) => line.startsWith('STARTTLS')), false)
})

test('a STARTTLS command answered 454 is refused before a credential is sent', async () => {
  const plainWrites: string[] = []
  let upgrades = 0
  await assert.rejects(
    sendSmtpMail(options({
      plainConnector: () => plainServer(plainWrites, [], { starttls: '454' }),
      upgrade: () => {
        upgrades += 1
        return tlsServer([], [])
      },
    }), MESSAGE),
    /SMTP command refused/,
  )
  assert.equal(upgrades, 0)
  assert.equal(plainWrites.some((line) => line.startsWith('AUTH')), false)
})

test('a failed TLS handshake never sends credentials', async () => {
  const plainWrites: string[] = []
  await assert.rejects(
    sendSmtpMail(options({
      plainConnector: () => plainServer(plainWrites, [], { starttls: 'ok' }),
      upgrade: () => {
        const stream = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback() } })
        queueMicrotask(() => stream.destroy(new Error('handshake failed')))
        return stream
      },
    }), MESSAGE),
    /SMTP submission failed/,
  )
  assert.equal(plainWrites.some((line) => line.startsWith('AUTH')), false)
})

test('implicit TLS on 465 still works and keeps the single-part payload', async () => {
  const writes: string[] = []
  let requested: unknown
  const connector: SmtpConnector = (connection) => {
    requested = connection
    return tlsServer(writes, [], { greeting: true })
  }
  await sendSmtpMail(options({ port: 465 }), MESSAGE, connector)

  assert.deepEqual(requested, { host: 'smtp.example.com', port: 465, servername: 'smtp.example.com', rejectUnauthorized: true })
  assert.ok(writes.some((line) => line.startsWith('AUTH PLAIN ')))
  const payload = writes.find((line) => line.includes('Message-ID: <'))
  assert.ok(payload !== undefined)
  assert.ok(payload.includes('Content-Type: text/plain; charset=utf-8'))
  assert.equal(payload.includes('multipart/mixed'), false)
})

test('attachments become one multipart/mixed entity with base64 parts', async () => {
  const writes: string[] = []
  await sendSmtpMail(options({ port: 465 }), {
    ...MESSAGE,
    text: 'body text',
    attachments: [{ filename: 'report.pdf', contentType: 'application/pdf', content: Buffer.from('PDFDATA') }],
  }, () => tlsServer(writes, [], { greeting: true }))

  const payload = writes.find((line) => line.includes('multipart/mixed'))
  assert.ok(payload !== undefined, 'the DATA payload is multipart')
  assert.ok(payload.includes('Content-Disposition: attachment; filename="report.pdf"'))
  assert.ok(payload.includes(Buffer.from('PDFDATA').toString('base64')))
  assert.ok(payload.includes(Buffer.from('body text').toString('base64')))
  assert.match(payload, /--qs-[0-9a-f]{32}[^\n]*\r\n/) 
  assert.ok(payload.includes('--qs-') && /--qs-[0-9a-f]{32}--/.test(payload))
})

test('an unsafe attachment is refused before any connection opens', async () => {
  let connections = 0
  const connector: SmtpConnector = () => {
    connections += 1
    return tlsServer([], [], { greeting: true })
  }
  await assert.rejects(
    sendSmtpMail(options({ port: 465 }), {
      ...MESSAGE,
      attachments: [{ filename: 'report\r\nBcc: spy@example.com', contentType: 'application/pdf', content: 'x' }],
    }, connector),
    /attachment filenames/,
  )
  await assert.rejects(
    sendSmtpMail(options({ port: 465 }), {
      ...MESSAGE,
      attachments: [{ filename: 'report.pdf', contentType: 'application/pdf\r\nX: y', content: 'x' }],
    }, connector),
    /content type/,
  )
  assert.equal(connections, 0)
})

test('mode defaults, attachment bounds and payload construction are explicit', () => {
  assert.equal(smtpMode({}), 'implicit-tls')
  assert.equal(smtpMode({ port: 465 }), 'implicit-tls')
  assert.equal(smtpMode({ port: 587 }), 'starttls')
  assert.equal(smtpMode({ port: 465, mode: 'starttls' }), 'starttls')
  assert.throws(() => smtpMode({ mode: 'plaintext' as never }), /implicit-tls or starttls/)

  const messageId = '<' + 'a'.repeat(64) + '@quicksilver.local>'
  const eleven = Array.from({ length: 11 }, (_unused, index) => ({ filename: `part-${index}.txt`, contentType: 'text/plain', content: 'x' }))
  assert.throws(() => buildSmtpPayload({ ...MESSAGE, attachments: eleven }, messageId), /at most 10/)
  assert.throws(
    () => buildSmtpPayload({ ...MESSAGE, attachments: [{ filename: 'big.bin', contentType: 'application/octet-stream', content: Buffer.alloc(5 * 1024 * 1024 + 1) }] }, messageId),
    /may not exceed/,
  )
  assert.equal(buildSmtpPayload(MESSAGE, messageId).includes('multipart/mixed'), false)
  assert.ok(buildSmtpPayload({ ...MESSAGE, attachments: [{ filename: 'naïve.txt', contentType: 'text/plain', content: 'x' }] }, messageId).includes("filename*=UTF-8''na%C3%AFve.txt"))
})
