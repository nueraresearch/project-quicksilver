/** Build the channel adapters whose settings are present in the environment. */
import { DiscordAdapter } from './discord.ts'
import { EmailAdapter } from './email.ts'
import { SlackAdapter } from './slack.ts'
import { SmtpEmailAdapter, type SmtpSubmitter } from './smtp-email.ts'
import { TelegramAdapter } from './telegram.ts'
import { TwilioSmsAdapter } from './twilio.ts'
import type { ChannelAdapter } from './types.ts'

export interface EnvironmentOptions {
  /**
   * The host's native SMTP transport (`packages/host/src/smtp.ts`), injected so
   * the operator owns the channel and the host owns TLS. When it is supplied and
   * `QUICKSILVER_SMTP_HOST` and `QUICKSILVER_SMTP_FROM` are set, operator mail
   * goes through it and no vendor mail API is used.
   */
  smtp?: SmtpSubmitter
}

export function adaptersFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  options: EnvironmentOptions = {},
): { adapters: ChannelAdapter[]; sms?: TwilioSmsAdapter; email?: EmailAdapter; smtpEmail?: SmtpEmailAdapter } {
  const adapters: ChannelAdapter[] = []
  const publicUrl = env.QUICKSILVER_GATEWAY_PUBLIC_URL?.replace(/\/+$/, '')
  if (env.TELEGRAM_BOT_TOKEN) adapters.push(new TelegramAdapter({ token: env.TELEGRAM_BOT_TOKEN }))
  if (env.SLACK_APP_TOKEN && env.SLACK_BOT_TOKEN) adapters.push(new SlackAdapter({ appToken: env.SLACK_APP_TOKEN, botToken: env.SLACK_BOT_TOKEN }))
  if (env.DISCORD_BOT_TOKEN) adapters.push(new DiscordAdapter({ token: env.DISCORD_BOT_TOKEN }))
  const sms = env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN && env.TWILIO_FROM && publicUrl
    ? new TwilioSmsAdapter({ accountSid: env.TWILIO_ACCOUNT_SID, authToken: env.TWILIO_AUTH_TOKEN, from: env.TWILIO_FROM, webhookUrl: `${publicUrl}/inbound/sms` })
    : undefined
  if (sms) adapters.push(sms)

  // Native SMTP wins over the vendor mail API when both are configured: the
  // operator must not silently send through a provider a deployment did not
  // choose as its transport.
  const smtpEmail = options.smtp && env.QUICKSILVER_SMTP_HOST && env.QUICKSILVER_SMTP_FROM
    ? new SmtpEmailAdapter({
        from: env.QUICKSILVER_SMTP_FROM,
        recipients: (env.QUICKSILVER_SMTP_RECIPIENTS ?? env.QUICKSILVER_SMTP_FROM)
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean),
        submit: options.smtp,
      })
    : undefined
  if (smtpEmail) adapters.push(smtpEmail)

  const email = env.QUICKSILVER_EMAIL_FROM && env.QUICKSILVER_EMAIL_API_KEY && env.QUICKSILVER_EMAIL_INBOUND_SECRET
    ? new EmailAdapter({ from: env.QUICKSILVER_EMAIL_FROM, apiKey: env.QUICKSILVER_EMAIL_API_KEY, inboundSecret: env.QUICKSILVER_EMAIL_INBOUND_SECRET })
    : undefined
  // Inbound verification still needs the email adapter; it is only pushed as a
  // sending channel when no SMTP transport is configured.
  if (email && !smtpEmail) adapters.push(email)
  return { adapters, sms, email, ...(smtpEmail ? { smtpEmail } : {}) }
}
