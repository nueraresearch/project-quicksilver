/**
 * The console's read source, and the client it uses for the native Quicksilver
 * host.
 *
 * Read paths choose exactly one source. The native store is the default: with
 * no host configured the console opens the same tenant repository the host
 * serves, in process. When the native host is configured the console reads it
 * over HTTP and never falls back to another source: a half-configured or
 * unreachable host is an error the page shows, not a reason to quietly read a
 * different dataset. Naming a legacy Sanity source is a refusal.
 *
 * Every host request carries a short-lived assertion for the person the console
 * already authenticated, never one shared service token. That is what makes
 * approval attribution, separation of duties and per-person audit real rather
 * than nominal: two console users reach the host as two principals. A console
 * without the assertion key refuses to read the native host instead of
 * collapsing every user into one identity.
 *
 * Server-only: `QUICKSILVER_NATIVE_ASSERTION_KEY` must never reach the browser.
 */
import { legacySanitySelection } from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'
import { ASSERTION_MIN_KEY_LENGTH, mintAssertion } from '@quicksilver/strapi-plugin-quicksilver/host/assertion.ts'
import { mintAuthorityAssertion } from '@quicksilver/strapi-plugin-quicksilver/host/authority-assertion.ts'

const NATIVE_HOST_URL_ENV = 'QUICKSILVER_NATIVE_API_URL'
const NATIVE_HOST_ASSERTION_KEY_ENV = 'QUICKSILVER_NATIVE_ASSERTION_KEY'
const NATIVE_HOST_TRACE_ENV = 'QUICKSILVER_NATIVE_TRACE'
const TENANT_ENV = 'QUICKSILVER_TENANT_ID'

const TIMEOUT_MS = 5_000

export interface NativeHostSettings {
  /** Base URL with no trailing slash, for example `http://127.0.0.1:8788`. */
  url: string
  /** A static service token. Only for callers that are not a signed-in person. */
  token?: string
  /** Mint a per-person assertion for each request instead of reusing a token. */
  assertion?: {
    key: string
    tenantId: string
    principalId: string
    human: boolean
    /** When set, mint a body-bound Ed25519 authority assertion instead of qsa1. */
    authority?: {
      keyId: string
      privateKey: string
    }
  }
}

/** What the console knows about the person it is reading for. */
export interface NativeCaller {
  principalId: string
  principalKind?: 'human' | 'service' | 'agent'
  /** The tenant from the verified session. A store refuses a tenant that contradicts the deployment's. */
  tenantId?: string
}

export interface NativeHostConfig {
  url: string
  assertionKey: string
  tenantId: string
}

export type ReadSource =
  | { kind: 'native'; config: NativeHostConfig }
  | { kind: 'native-local' }
  | { kind: 'invalid'; error: string }

/** Which read source the console uses, from the environment. */
export function readSource(env: Readonly<Record<string, string | undefined>> = process.env): ReadSource {
  const url = env[NATIVE_HOST_URL_ENV]?.trim() ?? ''
  const assertionKey = env[NATIVE_HOST_ASSERTION_KEY_ENV]?.trim() ?? ''
  const legacyToken = env.QUICKSILVER_NATIVE_API_TOKEN?.trim() ?? ''

  // A legacy Sanity selection is refused by the shared guard before any
  // native source is opened; QS_SANITY_MOCK no longer selects anything.
  const retired = legacySanitySelection(env)
  if (retired !== null) {
    return { kind: 'invalid', error: `${retired}=sanity is retired; the console reads native storage only.` }
  }

  if (url === '' && assertionKey === '' && legacyToken === '') return { kind: 'native-local' }

  if (url === '' || assertionKey === '') {
    const detail = legacyToken !== '' && assertionKey === ''
      ? `${NATIVE_HOST_ASSERTION_KEY_ENV} replaces QUICKSILVER_NATIVE_API_TOKEN for console reads: the console must prove each signed-in person, not send one shared identity.`
      : `${NATIVE_HOST_URL_ENV} and ${NATIVE_HOST_ASSERTION_KEY_ENV} must be set together.`
    return {
      kind: 'invalid',
      error: `${detail} Refusing to fall back to another source or to a shared token while the native host is half-configured.`,
    }
  }

  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { kind: 'invalid', error: `${NATIVE_HOST_URL_ENV} must be an http(s) URL, for example http://127.0.0.1:8788.` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { kind: 'invalid', error: `${NATIVE_HOST_URL_ENV} must be an http(s) URL, for example http://127.0.0.1:8788.` }
  }
  if (assertionKey.length < ASSERTION_MIN_KEY_LENGTH) {
    return {
      kind: 'invalid',
      error: `${NATIVE_HOST_ASSERTION_KEY_ENV} must be at least ${ASSERTION_MIN_KEY_LENGTH} characters, and must match the host's assertionKey.`,
    }
  }

  return {
    kind: 'native',
    config: {
      url: parsed.toString().replace(/\/+$/, ''),
      assertionKey,
      tenantId: env[TENANT_ENV]?.trim() || 'default',
    },
  }
}

/** Settings that make every request prove one person's identity. */
export function nativeHostFor(
  source: Extract<ReadSource, { kind: 'native' }>,
  caller: NativeCaller,
): NativeHostSettings {
  return {
    url: source.config.url,
    assertion: {
      key: source.config.assertionKey,
      tenantId: source.config.tenantId,
      principalId: caller.principalId,
      human: caller.principalKind === 'human',
    },
  }
}

export class NativeHostError extends Error {
  /** The host's HTTP status, or null when the request never got an answer. */
  readonly status: number | null

  constructor(message: string, status: number | null) {
    super(message)
    this.name = 'NativeHostError'
    this.status = status
  }
}

/**
 * One authenticated request against the native host. The credential goes in a
 * header only; it is never added to the URL, a log line or an error message.
 */
async function nativeRequest<T>(
  host: NativeHostSettings,
  method: 'GET' | 'POST',
  path: string,
  form: Record<string, unknown> | undefined,
  fetcher: typeof fetch,
): Promise<T> {
  const target = `${host.url}${path}`
  const rawBody = form === undefined ? '' : JSON.stringify(form)
  const token = host.token ?? mintForRequest(host, target, method, rawBody)
  if (token === '') {
    throw new NativeHostError('The native Quicksilver host request has no credential: set a token or an assertion.', null)
  }

  let response: Response
  try {
    response = await fetcher(target, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...(form === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(form === undefined ? {} : { body: rawBody }),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new NativeHostError(`The native Quicksilver host did not answer ${path}.`, null)
  }

  if (process.env[NATIVE_HOST_TRACE_ENV] === '1') {
    console.info(`[native-host] ${method} ${path} -> ${response.status}`)
  }

  if (!response.ok) {
    let message = ''
    try {
      const body = (await response.json()) as { error?: unknown }
      if (typeof body?.error === 'string') message = body.error
    } catch {
      // The host answered with something other than JSON; the status is enough.
    }
    throw new NativeHostError(
      `The native Quicksilver host answered ${response.status}${message ? `: ${message}` : ''} for ${path}.`,
      response.status,
    )
  }

  return (await response.json()) as T
}

/** One authenticated GET against the native host. */
export async function nativeGet<T>(
  host: NativeHostSettings,
  path: string,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  return nativeRequest<T>(host, 'GET', path, undefined, fetcher)
}

/** One authenticated POST against the native host, with a body-bound assertion. */
export async function nativePost<T>(
  host: NativeHostSettings,
  path: string,
  form: Record<string, unknown>,
  fetcher: typeof fetch = fetch,
): Promise<T> {
  return nativeRequest<T>(host, 'POST', path, form, fetcher)
}

function mintForRequest(host: NativeHostSettings, target: string, method: 'GET' | 'POST' = 'GET', body = ''): string {
  if (host.assertion === undefined) return ''
  let pathname: string
  try {
    pathname = new URL(target).pathname
  } catch {
    return ''
  }
  if (host.assertion.authority !== undefined) {
    return mintAuthorityAssertion({
      privateKey: host.assertion.authority.privateKey,
      keyId: host.assertion.authority.keyId,
      tenantId: host.assertion.tenantId,
      principalId: host.assertion.principalId,
      human: host.assertion.human,
      method,
      path: pathname,
      body,
    })
  }
  return mintAssertion({
    key: host.assertion.key,
    tenantId: host.assertion.tenantId,
    principalId: host.assertion.principalId,
    human: host.assertion.human,
    method,
    path: pathname,
  })
}
