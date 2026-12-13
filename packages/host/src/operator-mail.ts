/**
 * The operator's email channel, backed by the host's native SMTP transport.
 *
 * `packages/host/src/smtp.ts` is the only place that speaks SMTP: implicit TLS
 * (465) and STARTTLS (587), `AUTH PLAIN` inside verified TLS, no plaintext
 * downgrade. This module adapts it to the operator's `ChannelAdapter` shape so
 * operator mail and the governed `notification.send` tool share one tested
 * transport. Nothing here sends by itself; the channel is handed to
 * `CommunicationsDispatcher` (`@quicksilver/operator`), which refuses any draft
 * that a human has not approved.
 */
import { sendSmtpMail, validateSmtpOptions, type SmtpConnector, type SmtpMessage, type SmtpOptions } from './smtp.ts'

export interface OperatorSmtpOptions extends SmtpOptions {
  /** The from address the mail server permits. It is not taken from the message. */
  from: string
  /** Exact addresses, or a whole domain as `@example.com`. */
  recipients: readonly string[]
  connector?: SmtpConnector
}

export interface OperatorSmtpMessage {
  from: string
  to: string
  subject: string
  text: string
  idempotencyKey: string
}

export type OperatorSmtpSubmit = (message: OperatorSmtpMessage) => Promise<{ messageId: string }>

const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/
const CONTROL = /[\u0000-\u001f\u007f]/

export function operatorMailRecipientAllowed(to: string, allowed: readonly string[]): boolean {
  const address = to.trim().toLowerCase()
  if (!ADDRESS.test(address)) return false
  return allowed.some((entry) => {
    const rule = entry.trim().toLowerCase()
    return rule.startsWith('@')
      ? address.endsWith(rule) && address.split('@').length === 2
      : address === rule
  })
}

/** The submit function the operator channel is built with. */
export function createOperatorSmtpSubmit(options: OperatorSmtpOptions): OperatorSmtpSubmit {
  validateSmtpOptions(options)
  if (!ADDRESS.test(options.from) || CONTROL.test(options.from)) throw new Error('Operator mail needs a valid from address on one line.')
  if (options.recipients.length === 0) throw new Error('Operator mail needs at least one allowed recipient.')
  return async (message) => {
    if (!operatorMailRecipientAllowed(message.to, options.recipients)) {
      throw new Error('Refusing to send: the recipient is not on the operator allowlist.')
    }
    const outgoing: SmtpMessage = {
      // The configured sender wins over anything a caller put in the message.
      from: options.from,
      to: message.to.trim().toLowerCase(),
      subject: message.subject,
      text: message.text,
      idempotencyKey: message.idempotencyKey,
    }
    return sendSmtpMail(options, outgoing, options.connector)
  }
}

/**
 * The host's operator channel. It satisfies `@quicksilver/operator`'s
 * `ChannelAdapter` structurally, so the host does not depend on the operator
 * package and the operator does not depend on the host.
 */
export function createOperatorSmtpChannel(options: OperatorSmtpOptions): {
  readonly id: string
  readonly kind: 'email'
  start(onMessage: (message: unknown) => void): Promise<void>
  send(to: string, text: string, sendOptions?: { subject?: string; idempotencyKey?: string }): Promise<void>
  stop(): Promise<void>
} {
  const submit = createOperatorSmtpSubmit(options)
  return {
    id: 'email-smtp',
    kind: 'email',
    // Outbound only: inbound mail is polled by `packages/host/src/inbound.ts`,
    // not pushed into the operator channel.
    async start() {},
    async send(to, text, sendOptions = {}) {
      if (typeof text !== 'string' || !text.trim() || text.length > 5000) {
        throw new Error('Refusing to send: the body must be 1 to 5000 characters.')
      }
      const subject = (sendOptions.subject ?? 'Quicksilver').trim()
      if (!subject || subject.length > 200 || CONTROL.test(subject)) {
        throw new Error('Refusing to send: the subject must be 1 to 200 characters on one line.')
      }
      await submit({ from: options.from, to, subject, text, idempotencyKey: sendOptions.idempotencyKey ?? to })
    },
    async stop() {},
  }
}
