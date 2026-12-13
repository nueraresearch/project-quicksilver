import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CommunicationsDispatcher, type DraftedCommunicationRecord } from '../communications.ts'
import {
  DEFAULT_SMTP_TRANSPORT,
  buildOperatorAdapters,
  loadHostSmtpSubmit,
  smtpOptionsFromEnv,
  smtpTransportSpecifier,
} from './build.ts'
import { SmtpEmailAdapter, type SmtpSubmission, type SmtpSubmitter } from './smtp-email.ts'

/**
 * The CLI-built path: the gateway and automations entrypoints call
 * `buildOperatorAdapters(env)`, so these tests drive exactly that and nothing
 * else. SMTP configuration is environment only; the transport is observed with
 * a recording stand-in so a test can prove it was never reached, while the
 * default resolution test proves the real host module is what a process loads.
 */

const SMTP_ENV = {
  QUICKSILVER_SMTP_HOST: 'smtp.example.com',
  QUICKSILVER_SMTP_USERNAME: 'ops@example.com',
  QUICKSILVER_SMTP_PASSWORD: 'not-a-real-password',
  QUICKSILVER_SMTP_FROM: 'ops@example.com',
  QUICKSILVER_SMTP_RECIPIENTS: '@example.com',
}

const APPROVAL = { by: 'principal-owner', at: '2026-12-13T09:00:00.000Z' }

function draft(overrides: Partial<DraftedCommunicationRecord> = {}): DraftedCommunicationRecord {
  return {
    id: 'comm-cli',
    kind: 'email',
    to: { email: 'client@example.com' },
    subject: 'Weekly recap',
    body: 'Hello from the operator.',
    status: 'approved',
    approval: APPROVAL,
    ...overrides,
  }
}

function recordingTransport(): { submit: SmtpSubmitter; calls: SmtpSubmission[] } {
  const calls: SmtpSubmission[] = []
  return {
    calls,
    submit: async (message) => {
      calls.push(message)
      return { messageId: '<recorded@quicksilver.local>' }
    },
  }
}

test('CLI adapters: SMTP env alone selects the SMTP channel backed by the host transport', async () => {
  // No manual injection: this is what the gateway process does with SMTP env set.
  const { adapters, smtpEmail } = await buildOperatorAdapters(SMTP_ENV)
  assert.ok(smtpEmail, 'the SMTP channel must be built from env alone')
  assert.ok(smtpEmail instanceof SmtpEmailAdapter)
  assert.equal(smtpEmail.kind, 'email')
  assert.ok(adapters.includes(smtpEmail), 'the channel is in the adapter set the gateway starts')

  // The default specifier is the host module, and it yields the submit function
  // that wraps sendSmtpMail.
  assert.equal(smtpTransportSpecifier(SMTP_ENV), DEFAULT_SMTP_TRANSPORT)
  const submit = await loadHostSmtpSubmit(SMTP_ENV)
  assert.equal(typeof submit, 'function')

  // That real submit refuses an outside recipient before any connection attempt.
  await assert.rejects(
    submit!({ from: 'ops@example.com', to: 'stranger@elsewhere.org', subject: 'Hi', text: 'Body', idempotencyKey: 'comm-x' }),
    /allowlist/,
  )
})

test('CLI adapters: a draft and an unapproved draft never reach the SMTP transport, an approved one does', async () => {
  const { submit, calls } = recordingTransport()
  const { adapters } = await buildOperatorAdapters(SMTP_ENV, { transport: submit })
  const dispatcher = new CommunicationsDispatcher(adapters)

  const notApproved = await dispatcher.dispatch(draft({ status: 'draft', approval: undefined }))
  assert.equal(notApproved.success, false)
  assert.match(notApproved.error ?? '', /must be "approved" by a human/)
  assert.equal(calls.length, 0, 'a draft must not reach the transport')

  const noRecord = await dispatcher.dispatch(draft({ approval: undefined }))
  assert.equal(noRecord.success, false)
  assert.match(noRecord.error ?? '', /no approval record/)
  assert.equal(calls.length, 0, 'an approved status with no approver must not reach the transport')

  const approved = await dispatcher.dispatch(draft({ id: 'comm-approved', subject: 'Sent once' }))
  assert.equal(approved.success, true)
  assert.equal(calls.length, 1, 'an approved draft reaches the transport once')
  assert.deepEqual(calls[0], {
    from: 'ops@example.com',
    to: 'client@example.com',
    subject: 'Sent once',
    text: 'Hello from the operator.',
    idempotencyKey: 'comm-approved',
  })
})

test('CLI adapters: the allowlist and injection refusals still hold on the CLI-built channel', async () => {
  const { submit, calls } = recordingTransport()
  const { adapters } = await buildOperatorAdapters(SMTP_ENV, { transport: submit })
  const dispatcher = new CommunicationsDispatcher(adapters)

  const outside = await dispatcher.dispatch(draft({ id: 'comm-outside', to: { email: 'stranger@elsewhere.org' } }))
  assert.equal(outside.success, false)
  assert.match(outside.error ?? '', /allowlist/)
  assert.equal(calls.length, 0)

  const injected = await dispatcher.dispatch(draft({ id: 'comm-inject', subject: 'Hi\r\nBcc: spy@example.com' }))
  assert.equal(injected.success, false)
  assert.match(injected.error ?? '', /subject/)
  assert.equal(calls.length, 0)
})

test('CLI adapters: no SMTP env leaves the Resend path intact for inbound verification', async () => {
  const resendOnly = {
    QUICKSILVER_EMAIL_FROM: 'ops@example.com',
    QUICKSILVER_EMAIL_API_KEY: 're_' + 'k'.repeat(24),
    QUICKSILVER_EMAIL_INBOUND_SECRET: 'inbound-secret-0123456789abcdef-pad',
  }
  const { adapters, email, smtpEmail } = await buildOperatorAdapters(resendOnly)
  assert.equal(smtpEmail, undefined)
  assert.ok(email, 'the Resend adapter is still built so inbound webhooks verify')
  assert.ok(adapters.includes(email!))

  const none = await buildOperatorAdapters({})
  assert.equal(none.smtpEmail, undefined)
  assert.equal(none.email, undefined)
  assert.equal(none.adapters.length, 0)
})

test('CLI adapters: SMTP wins over Resend while the Resend adapter stays for inbound mail', async () => {
  const both = {
    ...SMTP_ENV,
    QUICKSILVER_EMAIL_FROM: 'ops@example.com',
    QUICKSILVER_EMAIL_API_KEY: 're_' + 'k'.repeat(24),
    QUICKSILVER_EMAIL_INBOUND_SECRET: 'inbound-secret-0123456789abcdef-pad',
  }
  const { submit } = recordingTransport()
  const { adapters, email, smtpEmail } = await buildOperatorAdapters(both, { transport: submit })
  assert.ok(smtpEmail)
  assert.ok(email, 'inbound verification still has its adapter')
  assert.equal(adapters.filter((adapter) => adapter.kind === 'email').length, 1, 'only one outbound email channel is started')
  assert.equal(adapters.find((adapter) => adapter.kind === 'email'), smtpEmail)
})

test('CLI adapters: an unusable SMTP configuration refuses with an actionable error', async () => {
  assert.throws(() => smtpOptionsFromEnv({ ...SMTP_ENV, QUICKSILVER_SMTP_PASSWORD: '' }), /QUICKSILVER_SMTP_USERNAME or QUICKSILVER_SMTP_PASSWORD/)
  assert.throws(() => smtpOptionsFromEnv({ ...SMTP_ENV, QUICKSILVER_SMTP_FROM: '' }), /QUICKSILVER_SMTP_FROM/)
  assert.throws(() => smtpOptionsFromEnv({ ...SMTP_ENV, QUICKSILVER_SMTP_PORT: 'abc' }), /QUICKSILVER_SMTP_PORT/)
  assert.throws(() => smtpOptionsFromEnv({ ...SMTP_ENV, QUICKSILVER_SMTP_MODE: 'plain' }), /QUICKSILVER_SMTP_MODE/)

  await assert.rejects(
    buildOperatorAdapters({ ...SMTP_ENV, QUICKSILVER_SMTP_TRANSPORT: '@quicksilver/does-not-exist' }),
    /could not be loaded/,
  )
  await assert.rejects(
    buildOperatorAdapters(SMTP_ENV, { load: async () => ({}) }),
    /does not export createOperatorSmtpSubmit/,
  )
})
