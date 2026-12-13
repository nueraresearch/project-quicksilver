/**
 * The adapter set the operator processes actually build.
 *
 * `gateway-cli.ts` and `automations-cli.ts` call `buildOperatorAdapters(env)`, so
 * a process configured only through SMTP environment variables gets the native
 * SMTP channel with no manual injection.
 *
 * Dependency direction: the operator does not depend on `@quicksilver/host`.
 * The transport module is resolved at runtime by specifier
 * (`@quicksilver/host/operator-mail` by default), which keeps the layer stack
 * one-way: host may shape operator channels, operator never imports host code.
 * A configured SMTP transport that cannot be loaded refuses with an actionable
 * error; it never falls back to a vendor silently.
 */
import { adaptersFromEnv } from './from-env.ts'
import type { SmtpSubmitter } from './smtp-email.ts'

export const DEFAULT_SMTP_TRANSPORT = '@quicksilver/host/operator-mail'

export interface SmtpTransportFactory {
  createOperatorSmtpSubmit(options: Record<string, unknown>): unknown
}

/** A runner used only when SMTP is configured, so a plain checkout still starts. */
export type TransportLoader = (specifier: string) => Promise<{ createOperatorSmtpSubmit?: unknown }>

const importTransport: TransportLoader = (specifier) => import(specifier) as Promise<{ createOperatorSmtpSubmit?: unknown }>

/** Exactly what `adaptersFromEnv` returns, so a CLI keeps the adapter types. */
export type OperatorAdapters = ReturnType<typeof adaptersFromEnv>

export function smtpTransportSpecifier(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env.QUICKSILVER_SMTP_TRANSPORT?.trim()
  return configured && configured.length > 0 ? configured : DEFAULT_SMTP_TRANSPORT
}

/** The options the host transport is built with, or `undefined` when SMTP is off. */
export function smtpOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): Record<string, unknown> | undefined {
  const host = env.QUICKSILVER_SMTP_HOST?.trim()
  if (!host) return undefined
  const username = env.QUICKSILVER_SMTP_USERNAME ?? ''
  const password = env.QUICKSILVER_SMTP_PASSWORD ?? ''
  if (!username || !password) {
    throw new Error('SMTP is configured but QUICKSILVER_SMTP_USERNAME or QUICKSILVER_SMTP_PASSWORD is missing.')
  }
  const from = env.QUICKSILVER_SMTP_FROM?.trim() ?? ''
  if (!from) throw new Error('SMTP is configured but QUICKSILVER_SMTP_FROM is missing.')
  const mode = env.QUICKSILVER_SMTP_MODE?.trim()
  if (mode !== undefined && mode !== '' && mode !== 'starttls' && mode !== 'implicit-tls') {
    throw new Error('QUICKSILVER_SMTP_MODE must be starttls or implicit-tls.')
  }
  const portValue = env.QUICKSILVER_SMTP_PORT?.trim()
  const port = portValue ? Number(portValue) : undefined
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error('QUICKSILVER_SMTP_PORT must be a whole number from 1 to 65535.')
  }
  const recipients = (env.QUICKSILVER_SMTP_RECIPIENTS ?? from)
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  return {
    host,
    ...(port === undefined ? {} : { port }),
    username,
    password,
    from,
    recipients,
    ...(mode === undefined || mode === '' ? {} : { mode }),
  }
}

/**
 * Load the host's submit function from the configured specifier. `undefined`
 * means SMTP is not configured. A specifier that does not load or does not
 * export `createOperatorSmtpSubmit` is a refusal, not a fallback.
 */
export async function loadHostSmtpSubmit(
  env: Readonly<Record<string, string | undefined>>,
  load: TransportLoader = importTransport,
): Promise<SmtpSubmitter | undefined> {
  const options = smtpOptionsFromEnv(env)
  if (!options) return undefined
  const specifier = smtpTransportSpecifier(env)
  let module: { createOperatorSmtpSubmit?: unknown }
  try {
    module = await load(specifier)
  } catch (error) {
    throw new Error(
      `SMTP is configured but the operator transport "${specifier}" could not be loaded (${(error as Error).message}). `
      + 'Install @quicksilver/host or set QUICKSILVER_SMTP_TRANSPORT to a module exporting createOperatorSmtpSubmit.',
    )
  }
  const factory = module.createOperatorSmtpSubmit
  if (typeof factory !== 'function') {
    throw new Error(`The operator transport "${specifier}" does not export createOperatorSmtpSubmit.`)
  }
  const submit = (factory as (input: Record<string, unknown>) => unknown)(options)
  if (typeof submit !== 'function') {
    throw new Error(`createOperatorSmtpSubmit from "${specifier}" did not return a function.`)
  }
  return submit as SmtpSubmitter
}

/**
 * Build the adapter set for a process. `transport` is only for tests and for a
 * caller that already holds a transport; the CLIs pass neither.
 */
export async function buildOperatorAdapters(
  env: Readonly<Record<string, string | undefined>>,
  options: { transport?: SmtpSubmitter; load?: TransportLoader } = {},
): Promise<OperatorAdapters> {
  const smtp = options.transport ?? await loadHostSmtpSubmit(env, options.load ?? importTransport)
  return adaptersFromEnv(env, smtp ? { smtp } : {})
}
