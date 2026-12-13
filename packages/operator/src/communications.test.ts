import assert from 'node:assert/strict'
import test from 'node:test'

import {
  CommunicationsDispatcher,
  formatMailtoUrl,
  type DraftedCommunicationRecord,
} from './communications.ts'
import { SmtpEmailAdapter } from './channels/smtp-email.ts'
import type { ChannelAdapter, InboundMessage } from './channels/types.ts'

class MockEmailAdapter implements ChannelAdapter {
  readonly id = 'email'
  readonly kind = 'email' as const
  sent: Array<{ to: string; text: string; subject?: string }> = []

  async start(_onMessage: (m: InboundMessage) => void): Promise<void> {}
  async stop(): Promise<void> {}
  async send(to: string, text: string, options: { subject?: string } = {}): Promise<void> {
    this.sent.push({ to, text, ...(options.subject ? { subject: options.subject } : {}) })
  }
}

const APPROVAL = { by: 'principal-owner', at: '2026-12-13T09:00:00.000Z' }

test('Communications: refuses to dispatch drafted communications without human approval', async () => {
  const adapter = new MockEmailAdapter()
  const dispatcher = new CommunicationsDispatcher([adapter])
  const unapproved: DraftedCommunicationRecord = {
    id: 'comm-1',
    kind: 'email',
    to: { email: 'client@example.com' },
    subject: 'Project Update',
    body: 'Drafted follow-up text.',
    status: 'draft',
  }

  const result = await dispatcher.dispatch(unapproved)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /must be "approved" by a human/)
  // The proof that matters: the transport was never reached.
  assert.equal(adapter.sent.length, 0)
})

test('Communications: an approved status without an approval record still refuses to send', async () => {
  const adapter = new MockEmailAdapter()
  const dispatcher = new CommunicationsDispatcher([adapter])
  const record: DraftedCommunicationRecord = {
    id: 'comm-no-approval',
    kind: 'email',
    to: { email: 'client@example.com' },
    subject: 'Follow-up',
    body: 'Someone flipped the status field.',
    status: 'approved',
  }

  const result = await dispatcher.dispatch(record)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /no approval record/)
  assert.equal(adapter.sent.length, 0)
})

test('Communications: the drafter cannot approve their own draft', async () => {
  const adapter = new MockEmailAdapter()
  const dispatcher = new CommunicationsDispatcher([adapter])
  const record: DraftedCommunicationRecord = {
    id: 'comm-self',
    kind: 'email',
    to: { email: 'client@example.com' },
    subject: 'Follow-up',
    body: 'Self-approved.',
    status: 'approved',
    createdBy: 'principal-drafter',
    approval: { by: 'principal-drafter', at: APPROVAL.at },
  }

  const result = await dispatcher.dispatch(record)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /approver is the principal that drafted it/)
  assert.equal(adapter.sent.length, 0)
})

test('Communications: an approval with no valid timestamp refuses to send', async () => {
  const adapter = new MockEmailAdapter()
  const dispatcher = new CommunicationsDispatcher([adapter])
  const record: DraftedCommunicationRecord = {
    id: 'comm-bad-time',
    kind: 'email',
    to: { email: 'client@example.com' },
    body: 'Missing a date.',
    status: 'approved',
    approval: { by: 'principal-owner', at: 'not-a-date' },
  }

  const result = await dispatcher.dispatch(record)
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /no valid timestamp/)
  assert.equal(adapter.sent.length, 0)
})

test('Communications: dispatches an approved email once, with its subject and id', async () => {
  const mockAdapter = new MockEmailAdapter()
  const dispatcher = new CommunicationsDispatcher([mockAdapter])

  const approved: DraftedCommunicationRecord = {
    id: 'comm-2',
    kind: 'email',
    to: { email: 'client@example.com' },
    subject: 'Approved follow-up',
    body: 'Hello there, here is the recap.',
    status: 'approved',
    deliveryChannel: 'email',
    approval: APPROVAL,
  }

  const result = await dispatcher.dispatch(approved)
  assert.equal(result.success, true)
  assert.equal(result.deliveredVia, 'email-adapter')
  assert.equal(mockAdapter.sent.length, 1)
  assert.equal(mockAdapter.sent[0]?.to, 'client@example.com')
  assert.equal(mockAdapter.sent[0]?.subject, 'Approved follow-up')
})

test('Communications: falls back to mailto-export when no email adapter is wired', async () => {
  const dispatcher = new CommunicationsDispatcher([])

  const approved: DraftedCommunicationRecord = {
    id: 'comm-3',
    kind: 'email',
    to: { email: 'alice@wonderland.org' },
    subject: 'Meeting recap',
    body: 'Notes from our session.',
    status: 'approved',
    deliveryChannel: 'email',
    approval: APPROVAL,
  }

  const result = await dispatcher.dispatch(approved)
  assert.equal(result.success, true)
  assert.equal(result.deliveredVia, 'mailto-export')
  assert.ok(result.externalId?.startsWith('mailto:alice%40wonderland.org?'))
})

test('Communications: formatMailtoUrl creates valid URI and throws without email', () => {
  const valid: DraftedCommunicationRecord = {
    id: 'comm-4',
    kind: 'email',
    to: { email: 'test@example.com' },
    subject: 'Test Subject',
    body: 'Hello World',
    status: 'approved',
  }

  const url = formatMailtoUrl(valid)
  assert.ok(url.includes('mailto:test%40example.com?'))
  assert.ok(url.includes('subject=Test+Subject'))

  assert.throws(
    () => formatMailtoUrl({ ...valid, to: {} }),
    /recipient has no email address/,
  )
})

// The bridge under test: the operator's channel hands the message to the host's
// native SMTP transport, which is the same submit the governed tool uses.
test('Native SMTP: a drafted message reaches the transport only after approval', async () => {
  const submissions: Array<{ to: string; subject: string; text: string; idempotencyKey: string }> = []
  const channel = new SmtpEmailAdapter({
    from: 'ops@example.com',
    recipients: ['@example.com'],
    submit: async (message) => {
      submissions.push({ to: message.to, subject: message.subject, text: message.text, idempotencyKey: message.idempotencyKey })
      return { messageId: '<test@quicksilver.local>' }
    },
  })
  const dispatcher = new CommunicationsDispatcher([channel])

  const draft: DraftedCommunicationRecord = {
    id: 'comm-smtp-draft',
    kind: 'email',
    to: { email: 'client@example.com' },
    subject: 'Draft that must not leave',
    body: 'Not approved yet.',
    status: 'draft',
  }
  const refused = await dispatcher.dispatch(draft)
  assert.equal(refused.success, false)
  assert.equal(submissions.length, 0, 'an unapproved draft must never reach the SMTP transport')

  const approved: DraftedCommunicationRecord = {
    ...draft,
    id: 'comm-smtp-approved',
    status: 'approved',
    approval: APPROVAL,
  }
  const sent = await dispatcher.dispatch(approved)
  assert.equal(sent.success, true)
  assert.equal(submissions.length, 1)
  assert.deepEqual(submissions[0], {
    to: 'client@example.com',
    subject: 'Draft that must not leave',
    text: 'Not approved yet.',
    idempotencyKey: 'comm-smtp-approved',
  })
})

test('Native SMTP: a recipient outside the allowlist is refused at the channel', async () => {
  let calls = 0
  const channel = new SmtpEmailAdapter({
    from: 'ops@example.com',
    recipients: ['@example.com'],
    submit: async () => {
      calls += 1
      return { messageId: '<test@quicksilver.local>' }
    },
  })
  const dispatcher = new CommunicationsDispatcher([channel])
  const result = await dispatcher.dispatch({
    id: 'comm-outsider',
    kind: 'email',
    to: { email: 'stranger@elsewhere.org' },
    subject: 'Hello',
    body: 'Should not leave.',
    status: 'approved',
    approval: APPROVAL,
  })
  assert.equal(result.success, false)
  assert.match(result.error ?? '', /allowlist/)
  assert.equal(calls, 0)
})
