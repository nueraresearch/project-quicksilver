import assert from 'node:assert/strict'
import { Duplex } from 'node:stream'
import { test } from 'node:test'

import { createOperatorSmtpChannel, createOperatorSmtpSubmit, operatorMailRecipientAllowed } from './operator-mail.ts'

const PASSWORD = 'smtp-' + 'p'.repeat(20)

/**
 * The same fake server the SMTP suite uses: implicit TLS on 465, AUTH PLAIN,
 * then MAIL/RCPT/DATA. It records every byte the client writes, so a test can
 * prove what actually went out rather than that a function returned.
 */
function fakeSmtpServer(writes: string[]): { connector: (options: unknown) => Duplex; connections: () => number } {
  let count = 0
  return {
    connections: () => count,
    connector: () => {
      count += 1
      const socket = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          const line = chunk.toString()
          writes.push(line)
          if (line.startsWith('EHLO')) this.push('250-smtp.example.com\r\n250 AUTH PLAIN\r\n')
          else if (line.startsWith('AUTH')) this.push('235 authenticated\r\n')
          else if (line.startsWith('DATA')) this.push('354 send message\r\n')
          else if (!line.startsWith('QUIT')) this.push('250 accepted\r\n')
          callback()
        },
      })
      queueMicrotask(() => { socket.emit('secureConnect'); socket.push('220 ready\r\n') })
      return socket
    },
  }
}

const options = (connector: (options: unknown) => Duplex) => ({
  host: 'smtp.example.com',
  username: 'ops@example.com',
  password: PASSWORD,
  from: 'ops@example.com',
  recipients: ['@example.com'],
  connector: connector as never,
})

test('operator mail: the channel sends through the same SMTP transport as the governed tool', async () => {
  const writes: string[] = []
  const server = fakeSmtpServer(writes)
  const channel = createOperatorSmtpChannel(options(server.connector))
  assert.equal(channel.kind, 'email')

  await channel.send('client@example.com', 'Hello from the operator.', { subject: 'Weekly recap', idempotencyKey: 'comm-1' })

  assert.equal(server.connections(), 1)
  assert.ok(writes.some((line) => line.startsWith('AUTH PLAIN ')), 'the transport authenticated')
  assert.ok(
    writes.some((line) => line.includes(Buffer.from('Hello from the operator.').toString('base64'))),
    'the body went out through the transport',
  )
  assert.ok(writes.some((line) => line.includes('=?UTF-8?B?')), 'the subject is MIME encoded')
  assert.ok(!JSON.stringify(writes).includes(PASSWORD), 'the password never appears in what was written')
})

test('operator mail: a recipient outside the allowlist is refused before any connection', async () => {
  const writes: string[] = []
  const server = fakeSmtpServer(writes)
  const channel = createOperatorSmtpChannel(options(server.connector))

  await assert.rejects(channel.send('stranger@elsewhere.org', 'Should not leave'), /allowlist/)
  assert.equal(server.connections(), 0)
  assert.equal(writes.length, 0)
})

test('operator mail: a header injection in the subject is refused before any connection', async () => {
  const writes: string[] = []
  const server = fakeSmtpServer(writes)
  const channel = createOperatorSmtpChannel(options(server.connector))

  await assert.rejects(channel.send('client@example.com', 'Body', { subject: 'Hi\r\nBcc: spy@example.com' }), /subject/)
  assert.equal(server.connections(), 0)
})

test('operator mail: an empty body is refused and an empty allowlist cannot be built', async () => {
  const writes: string[] = []
  const server = fakeSmtpServer(writes)
  const channel = createOperatorSmtpChannel(options(server.connector))
  await assert.rejects(channel.send('client@example.com', '   '), /body/)
  assert.equal(server.connections(), 0)

  assert.throws(
    () => createOperatorSmtpSubmit({ ...options(server.connector), recipients: [] }),
    /at least one allowed recipient/,
  )
  assert.throws(
    () => createOperatorSmtpSubmit({ ...options(server.connector), from: 'not-an-address' }),
    /from address/,
  )
})

test('operator mail: the configured sender wins over the message', async () => {
  const writes: string[] = []
  const server = fakeSmtpServer(writes)
  const submit = createOperatorSmtpSubmit(options(server.connector))
  await submit({ from: 'spoofed@evil.example', to: 'client@example.com', subject: 'Hi', text: 'Body', idempotencyKey: 'comm-2' })
  assert.ok(writes.some((line) => line.startsWith('MAIL FROM:<ops@example.com>')), 'the configured from address is used')
  assert.ok(!writes.some((line) => line.includes('spoofed@evil.example')))
})

test('operator mail: a transport failure is an error, never a silent success', async () => {
  const channel = createOperatorSmtpChannel(options(() => {
    const socket = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback() } })
    queueMicrotask(() => socket.emit('error', new Error('connection reset')))
    return socket
  }))
  await assert.rejects(channel.send('client@example.com', 'Body'), /SMTP submission failed/)
})

test('operator mail: the allowlist matches whole domains only', () => {
  assert.equal(operatorMailRecipientAllowed('person@example.com', ['@example.com']), true)
  assert.equal(operatorMailRecipientAllowed('person@example.com.evil.org', ['@example.com']), false)
  assert.equal(operatorMailRecipientAllowed('person@example.com@evil.org', ['@example.com']), false)
  assert.equal(operatorMailRecipientAllowed('ops@example.com', ['ops@example.com']), true)
  assert.equal(operatorMailRecipientAllowed('other@example.com', ['ops@example.com']), false)
})
