/**
 * Console route for governor human authority actions.
 *
 * This is the only human authority path. It requires a configured OIDC
 * sign-in and a valid OIDC browser session whose allowlisted identity maps to
 * the governor authority principal (`jeremy-bebe`). Pasted tokens, the shared
 * supervisor token, local sign-in, and any other browser session are refused.
 * When OIDC is not configured, the route refuses every action, including
 * charter bootstrap.
 *
 * The route never accepts a principal, role, or human flag from the request
 * body. It mints a short-lived assertion for the verified OIDC principal and
 * tenant `governor`, and the native host gateway maps that principal to the
 * authority role from its own trusted server-side configuration.
 */
import { createPrivateKey } from 'node:crypto'

import { GOVERNOR_PRINCIPALS, GOVERNOR_TENANT_ID } from '@quicksilver/strapi-plugin-quicksilver/governor/types.ts'
import { checkWhoami } from './nqc-approval.ts'
import { NativeHostError, nativePost, readSource, type NativeHostSettings } from './native-host.ts'
import { oidcConfigProblems, readOidcBrowserSession, type BrowserSessionPrincipal, type OidcBrowserEnv } from './oidc-browser-auth.ts'

export const GOVERNOR_AUTHORITY_SIGNING_KEY_ENV = 'QUICKSILVER_NATIVE_AUTHORITY_SIGNING_KEY'
export const GOVERNOR_AUTHORITY_KEY_ID_ENV = 'QUICKSILVER_NATIVE_AUTHORITY_KEY_ID'

export const GOVERNOR_AUTHORITY_PRINCIPAL = GOVERNOR_PRINCIPALS.authority
export const GOVERNOR_AUTHORITY_ACTIONS = [
  'bootstrap-charter',
  'amend-charter',
  'approve',
  'accept',
  'reject',
  'resolve-quarantine',
] as const

const GOVERNOR_HOST_ACTIONS = ['submit', 'evaluate', 'status'] as const
const FORBIDDEN_BODY_FIELDS = new Set([
  'principal',
  'principalId',
  'verifiedPrincipal',
  'caller',
  'role',
  'governorRole',
  'credential',
  'human',
])
const MAX_BODY_BYTES = 64 * 1024

type Env = OidcBrowserEnv & Readonly<Record<string, string | undefined>>

export interface GovernorAuthorityDeps {
  readOidcSession?: (request: Request, env: OidcBrowserEnv) => Promise<BrowserSessionPrincipal | null>
  fetch?: typeof fetch
}

function reply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function handleGovernorAuthority(
  request: Request,
  env: Env = process.env,
  deps: GovernorAuthorityDeps = {},
): Promise<Response> {
  // A pasted static token is never accepted for governor authority, valid or
  // not. Validate it only to return the right refusal: unknown token is 401,
  // a known token (including the shared supervisor token) is 403.
  const authorization = request.headers.get('authorization')
  if (authorization !== null) {
    const who = checkWhoami(authorization, env)
    if (!who.ok) return reply(who.status, who.body)
    return reply(403, {
      error: 'Governor authority actions require an OIDC browser session; static and pasted tokens are refused.',
      code: 'governor-oidc-required',
    })
  }

  if (oidcConfigProblems(env).length > 0) {
    return reply(401, {
      error: 'Governor authority actions require a configured OIDC sign-in; charter bootstrap is refused without OIDC.',
      code: 'governor-oidc-unavailable',
    })
  }

  let session: BrowserSessionPrincipal | null
  try {
    session = await (deps.readOidcSession ?? readOidcBrowserSession)(request, env)
  } catch (error) {
    console.error('[governor] OIDC session lookup failed', error instanceof Error ? error.name : 'UnknownError')
    return reply(503, { error: 'Browser session storage is unavailable.', code: 'unavailable' })
  }
  if (!session) {
    return reply(401, { error: 'An OIDC browser session is required.', code: 'unauthenticated' })
  }
  if (session.kind !== 'human' || session.id !== GOVERNOR_AUTHORITY_PRINCIPAL) {
    return reply(403, {
      error: 'Only the OIDC-authenticated governor authority principal may perform governor authority actions.',
      code: 'forbidden',
    })
  }

  let text: string
  try {
    text = await request.text()
  } catch {
    return reply(400, { error: 'The request body could not be read.', code: 'invalid-request' })
  }
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    return reply(413, { error: 'The request body is too large.', code: 'payload-too-large' })
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return reply(400, { error: 'The request body must be valid JSON.', code: 'invalid-request' })
  }
  if (!isRecord(body)) {
    return reply(400, { error: 'The request body must be a JSON object.', code: 'invalid-request' })
  }
  for (const key of Object.keys(body)) {
    if (FORBIDDEN_BODY_FIELDS.has(key)) {
      return reply(400, {
        error: `Request body field ${key} is refused; identity and role come from the authenticated OIDC session.`,
        code: 'invalid-request',
      })
    }
  }
  const action = body.action
  if (typeof action !== 'string' || action.trim() === '') {
    return reply(400, { error: 'A governor action is required.', code: 'invalid-request' })
  }
  if ((GOVERNOR_HOST_ACTIONS as readonly string[]).includes(action)) {
    return reply(403, {
      error: `The human authority route cannot perform ${action}; that action belongs to another governor role.`,
      code: 'forbidden',
    })
  }
  if (!(GOVERNOR_AUTHORITY_ACTIONS as readonly string[]).includes(action)) {
    return reply(400, { error: 'Unknown governor authority action.', code: 'invalid-request' })
  }

  const source = readSource(env)
  if (source.kind !== 'native') {
    return reply(503, {
      error: 'The governor host is not configured; no authority action can be sent.',
      code: 'governor-host-unavailable',
    })
  }
  const authorityPrivateKey = env[GOVERNOR_AUTHORITY_SIGNING_KEY_ENV]?.trim().replace(/\\n/g, '\n') ?? ''
  const authorityKeyId = env[GOVERNOR_AUTHORITY_KEY_ID_ENV]?.trim() ?? ''
  if (authorityPrivateKey === '' || authorityKeyId === '') {
    return reply(503, {
      error: `Governor authority actions require ${GOVERNOR_AUTHORITY_SIGNING_KEY_ENV} and ${GOVERNOR_AUTHORITY_KEY_ID_ENV}; shared-secret assertions are refused.`,
      code: 'governor-host-unavailable',
    })
  }
  let signingKey: string
  try {
    // Validate the Ed25519 key here so a misconfigured console fails closed before the host call.
    const parsed = createPrivateKey(authorityPrivateKey)
    if (parsed.asymmetricKeyType !== 'ed25519') throw new Error('not ed25519')
    signingKey = authorityPrivateKey
  } catch {
    return reply(503, {
      error: `${GOVERNOR_AUTHORITY_SIGNING_KEY_ENV} must be a PEM-encoded Ed25519 private key.`,
      code: 'governor-host-unavailable',
    })
  }
  const host: NativeHostSettings = {
    url: source.config.url,
    assertion: {
      key: source.config.assertionKey,
      tenantId: GOVERNOR_TENANT_ID,
      principalId: session.id,
      human: true,
      authority: {
        keyId: authorityKeyId,
        privateKey: signingKey,
      },
    },
  }

  try {
    const result = await nativePost<unknown>(
      host,
      '/api/governor/actions',
      { ...body, action },
      deps.fetch ?? fetch,
    )
    return reply(200, result as Record<string, unknown>)
  } catch (error) {
    if (error instanceof NativeHostError) {
      const status = error.status ?? 503
      const code = status === 401 ? 'unauthenticated' : status === 403 ? 'forbidden' : status === 409 ? 'conflict' : 'governor-refused'
      return reply(status, { error: error.message, code })
    }
    console.error('[governor] host request failed', error instanceof Error ? error.name : 'UnknownError')
    return reply(503, { error: 'The governor host could not be reached.', code: 'governor-host-unavailable' })
  }
}
