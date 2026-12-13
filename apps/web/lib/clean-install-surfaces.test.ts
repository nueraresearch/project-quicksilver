import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { register as registerLoader } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LOCAL_SESSION_COOKIE, startLocalSession } from './local-identity.ts'
import { resolveAgentCatalogStorePath } from './agent-catalog-store.ts'
import { nativeDecisionStoreDir } from './native-decision-store.ts'
import { resolveTelemetryStorePath } from './telemetry-store.ts'
import { resolveWorkflowPublicationStorePath } from './workflow-publication-store.ts'
import { resolveLocalIdentityPath } from './local-identity.ts'
import { resolveOidcSessionStorePath } from './oidc-session-store.ts'
import { AUTHORIZATION_AUDIT_PATH_ENV } from './local-authorization-audit.ts'

registerLoader('./route-test-loader.mjs', import.meta.url)

/**
 * A fresh install, end to end: no OIDC provider, no Sanity project or token and
 * no model key. Every surface the native stores own must answer 200 for the
 * locally resolved owner, and the one capability that genuinely needs an
 * external provider must refuse with one typed error that names it.
 */
const CREDENTIAL = /SANITY|SMTP|RESEND|OPENAI|ANTHROPIC|AZURE|GOOGLE|MODEL_MODE|MODEL_API|CONTEXT_TOKEN|OIDC|NQC_|QUICKSILVER_/i

async function withCleanEnv<T>(dir: string, run: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const key of Object.keys(process.env)) {
    if (CREDENTIAL.test(key)) {
      saved.set(key, process.env[key])
      delete process.env[key]
    }
  }
  process.env.QUICKSILVER_NATIVE_DATA_DIR = dir
  try {
    return await run()
  } finally {
    delete process.env.QUICKSILVER_NATIVE_DATA_DIR
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

function cookieOf(response: Response): string {
  const header = response.headers.get('set-cookie') ?? ''
  const match = new RegExp(`${LOCAL_SESSION_COOKIE}=([A-Za-z0-9_-]+)`).exec(header)
  assert.ok(match, 'the sign-in response sets a session cookie')
  return `${LOCAL_SESSION_COOKIE}=${match[1]}`
}

test('every native console surface serves the local owner on an empty credential set', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-clean-surfaces-'))
  try {
    await withCleanEnv(dir, async () => {
      const signIn = await startLocalSession(new Request('http://localhost/api/auth/local/start'), process.env)
      const cookie = cookieOf(signIn)
      const request = (path: string) => new Request(`http://localhost${path}`, { headers: { cookie } })

      const surfaces: Array<[string, string, string]> = [
        ['monitoring/workflows', '../app/api/monitoring/workflows/route.ts', 'GET'],
        ['monitoring/traces', '../app/api/monitoring/traces/route.ts', 'GET'],
        ['agents/catalog', '../app/api/agents/catalog/route.ts', 'GET'],
        ['dashboard/finance', '../app/api/dashboard/finance/route.ts', 'GET'],
        ['entities', '../app/api/entities/route.ts', 'GET'],
        ['operator/queue', '../app/api/operator/queue/route.ts', 'GET'],
        ['operator/calendar', '../app/api/operator/calendar/route.ts', 'GET'],
        ['operator/reviews', '../app/api/operator/reviews/route.ts', 'GET'],
        ['dashboard/overview', '../app/api/dashboard/overview/route.ts', 'GET'],
        ['inbox', '../app/api/inbox/route.ts', 'GET'],
        ['decisions', '../app/api/decisions/route.ts', 'GET'],
      ]
      for (const [name, module, method] of surfaces) {
        const loaded = await import(module) as Record<string, (request: Request) => Promise<Response>>
        const handler = loaded[method]
        assert.ok(handler, `${name} exports ${method}`)
        const response = await handler(request(`/api/${name}`))
        assert.equal(response.status, 200, `${name}: ${response.status} ${await response.clone().text()}`)
      }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a model-backed route refuses with one typed error that names the missing provider', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-clean-model-'))
  try {
    await withCleanEnv(dir, async () => {
      const { isLlmConfigured } = await import('@quicksilver/agent')
      const { modelProviderRefusal, MODEL_PROVIDER_UNCONFIGURED } = await import('./model-capability.ts')
      assert.equal(isLlmConfigured(), false)
      const refusal = modelProviderRefusal()
      assert.ok(refusal)
      const body = await refusal.json() as { code?: string; capability?: string; error?: string }
      assert.equal(body.code, MODEL_PROVIDER_UNCONFIGURED)
      assert.equal(body.capability, 'model')
      assert.match(body.error ?? '', /AZURE_API_KEY/)

      const signIn = await startLocalSession(new Request('http://localhost/api/auth/local/start'), process.env)
      const cookie = cookieOf(signIn)
      for (const [path, module, payload] of [
        ['/api/query', '../app/api/query/route.ts', '{"question":"hello"}'],
        ['/api/chat', '../app/api/chat/route.ts', '{"message":"hello"}'],
      ] as const) {
        const { POST } = await import(module) as { POST: (request: Request) => Promise<Response> }
        const response = await POST(new Request(`http://localhost${path}`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: payload,
        }))
        assert.equal(response.status, 503, `${path} refuses at the point of use`)
        const body = await response.json() as { code?: string; capability?: string }
        assert.equal(body.code, MODEL_PROVIDER_UNCONFIGURED)
        assert.equal(body.capability, 'model')
      }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the retired Sanity mock flag does not select a Sanity store, and the decision domain has no Sanity path', () => {
  assert.equal(nativeDecisionStoreDir({ QS_SANITY_MOCK: '1', QUICKSILVER_DECISION_SOURCE: 'sanity' }), nativeDecisionStoreDir({}))
  for (const file of ['native-decision-store.ts', 'native-plan.ts']) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
    for (const forbidden of ['@sanity/client', 'getSanityClient', 'client.fetch(', '*[_type']) {
      assert.equal(source.includes(forbidden), false, `${file} still references ${forbidden}`)
    }
  }
})

test('no store path needs an OIDC, Sanity or model variable to resolve', () => {
  const paths = [
    resolveAgentCatalogStorePath({}),
    resolveTelemetryStorePath({}),
    resolveWorkflowPublicationStorePath({}),
    resolveLocalIdentityPath({}),
    resolveOidcSessionStorePath({}),
  ]
  for (const path of paths) assert.ok(path.length > 0)
  assert.equal(paths.some((path) => /SANITY|OIDC|API_KEY/.test(path)), false)
  assert.equal(AUTHORIZATION_AUDIT_PATH_ENV.includes('SANITY'), false)
})
