/**
 * Email over the host's native SMTP transport.
 *
 * The operator owns the channel; the transport stays in `@quicksilver/host`
 * (`packages/host/src/smtp.ts`, implicit TLS 465 and STARTTLS 587). It is
 * injected as `submit` so this package never duplicates the TLS, AUTH or
 * message construction, and a caller that has the host transport wires it in
 * with `createOperatorSmtpMail` (`packages/host/src/operator-mail.ts`).
 *
 * Two rules live here, before the transport is reached:
 *
 * - the recipient must be on the operator's allowlist, exactly as the governed
 *   `notification.send` tool requires, so an operator reply cannot become a
 *   message to a stranger;
 * - the subject and the body are bounded and must be free of control
 *   characters, because a newline in a header is protocol injection.
 *
 * Approval is not this adapter's job: `CommunicationsDispatcher` refuses a
 * send whose draft is not approved, and that check runs before an adapter is
 * called. The adapter cannot send what it is never handed.
 */
import type { ChannelAdapter, InboundMessage, SendOptions } from './types.ts'

export interface SmtpSubmission {
  from: string
  to: string
  subject: string
  text: string
  /** Stable per communication, so a retried send reuses the Message-ID. */
  idempotencyKey: string
}

export type SmtpSubmitter = (message: SmtpSubmission) => Promise<{ messageId: string }>

export interface SmtpEmailOptions {
  from: string
  /** Exact addresses or whole domains (`@example.com`). */
  recipients: readonly string[]
  submit: SmtpSubmitter
  id?: string
}

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/
const CONTROL = /[\u0000-\u001f\u007f]/

export function operatorRecipientAllowed(to: string, allowed: readonly string[]): boolean {
  const address = to.trim().toLowerCase()
  if (!ADDRESS.test(address)) return false
  return allowed.some((entry) => {
    const rule = entry.trim().toLowerCase()
    return rule.startsWith('@')
      ? address.endsWith(rule) && address.split('@').length === 2
      : address === rule
  })
}

export class SmtpEmailAdapter implements ChannelAdapter {
  readonly kind = 'email' as const
  readonly id: string
  private readonly from: string
  private readonly recipients: readonly string[]
  private readonly submit: SmtpSubmitter

  constructor(options: SmtpEmailOptions) {
    if (!ADDRESS.test(options.from) || CONTROL.test(options.from)) throw new Error('SMTP email needs a from address on one line.')
    if (options.recipients.length === 0) throw new Error('SMTP email needs at least one allowed recipient.')
    if (typeof options.submit !== 'function') throw new Error('SMTP email needs the host transport as submit.')
    this.id = options.id ?? 'email-smtp'
    this.from = options.from
    this.recipients = [...options.recipients]
    this.submit = options.submit
  }

  async start(_onMessage: (m: InboundMessage) => void): Promise<void> {
    // The native SMTP path is outbound here; inbound mail is polled by the host
    // (`packages/host/src/inbound.ts`), not pushed to this adapter.
  }

  async send(replyTo: string, text: string, options: SendOptions = {}): Promise<void> {
    const to = replyTo.trim().toLowerCase()
    if (!operatorRecipientAllowed(to, this.recipients)) {
      throw new Error('Refusing to send: the recipient is not on the operator allowlist.')
    }
    if (typeof text !== 'string' || !text.trim() || text.length > 5000) {
      throw new Error('Refusing to send: the body must be 1 to 5000 characters.')
    }
    const subject = (options.subject ?? 'Quicksilver').trim()
    if (!subject || subject.length > 200 || CONTROL.test(subject)) {
      throw new Error('Refusing to send: the subject must be 1 to 200 characters on one line.')
    }
    await this.submit({
      from: this.from,
      to,
      subject,
      text,
      idempotencyKey: options.idempotencyKey ?? to,
    })
  }

  async stop(): Promise<void> {}
}
