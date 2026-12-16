import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createNativeHost } from '@quicksilver/strapi-plugin-quicksilver/host/server.ts'
import { createHostShadowStore } from '@quicksilver/strapi-plugin-quicksilver/host/shadow-store.ts'
import { digestToken } from '@quicksilver/strapi-plugin-quicksilver/host/config.ts'
import {
  ShadowAdminRefusal,
  nativeShadowStoreDir,
  shadowCreate,
  shadowGet,
  shadowOverview,
  shadowUpdateOverlay,
} from './native-shadow.ts'
import { nativeOperatorStoreDir } from './native-operator-store.ts'

const caller = { principalId: 'entity-shadow-reviewer', principalKind: 'human' as const }
const source = {
  intentId: 'intent-web-shadow',
  department: 'operations',
  description: 'Move the maintenance window to Friday.',
  kernel: { recommendation: 'request-approval', riskLevel: 2 },
}

test('the web shadow client writes only the overlay and refuses stale or source fields', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-web-'))
  const env = { QUICKSILVER_NATIVE_SHADOW_STORE_DIR: root, QUICKSILVER_TENANT_ID: 'tenant-a' }
  try {
    assert.equal(nativeShadowStoreDir(env), root)
    const empty = await shadowOverview(caller, env)
    assert.equal(empty.source, 'native-local')
    assert.deepEqual(empty.records, [])

    const created = await shadowCreate(caller, source, 'shadow-web-1', env)
    assert.equal(created.id, 'shadow-web-1')
    assert.equal(created.revision, 0)

    // The HTTP body is not narrowed to overlay keys: the store must refuse a
    // source field even when the TypeScript caller sends one.
    const sourceWrite = { department: 'finance' } as unknown as { verdict?: string | null }
    await assert.rejects(
      () => shadowUpdateOverlay(caller, 'shadow-web-1', sourceWrite, 0, env),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 400,
    )
    const judged = await shadowUpdateOverlay(caller, 'shadow-web-1', { verdict: 'accepted', note: 'Proceed.' }, 0, env)
    assert.equal(judged.verdict, 'accepted')
    assert.equal(judged.revision, 1)
    assert.equal(judged.description, source.description)

    await assert.rejects(
      () => shadowUpdateOverlay(caller, 'shadow-web-1', { verdict: 'rejected' }, 0, env),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 409,
    )

    const tenantB = { ...env, QUICKSILVER_TENANT_ID: 'tenant-b' }
    assert.deepEqual((await shadowOverview(caller, tenantB)).records, [])
    await assert.rejects(
      () => shadowGet(caller, 'shadow-web-1', tenantB),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 403 && error.code === 'tenant-mismatch',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the shadow root follows the shared native priority and matches the operator root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-root-'))
  try {
    const testEnv = { NODE_TEST_CONTEXT: '1' }
    assert.equal(nativeShadowStoreDir(testEnv), nativeOperatorStoreDir(testEnv), 'the in-process fallback is the operator root')
    for (const key of ['QUICKSILVER_NATIVE_OPERATOR_STORE_DIR', 'QUICKSILVER_NATIVE_DATA_DIR', 'QUICKSILVER_DATA_DIR'] as const) {
      const configured = { ...testEnv, [key]: root }
      assert.equal(nativeShadowStoreDir(configured), root, `${key} sets the shadow root`)
      assert.equal(nativeShadowStoreDir(configured), nativeOperatorStoreDir(configured), `${key} is shared with the operator store`)
    }
    const override = {
      ...testEnv,
      QUICKSILVER_NATIVE_SHADOW_STORE_DIR: join(root, 'shadow'),
      QUICKSILVER_NATIVE_OPERATOR_STORE_DIR: join(root, 'operator'),
    }
    assert.equal(nativeShadowStoreDir(override), join(root, 'shadow'), 'the shadow override wins over the operator root')

    const env = {
      QUICKSILVER_NATIVE_OPERATOR_STORE_DIR: root,
      QUICKSILVER_TENANT_ID: 'tenant-a',
      NODE_TEST_CONTEXT: '1',
    }
    const created = await shadowCreate(caller, source, 'shadow-shared-1', env)
    const fromOperatorRoot = createHostShadowStore(root)
    assert.equal((await fromOperatorRoot.get('tenant-a', created.id)).description, source.description)
    assert.equal((await shadowGet(caller, created.id, env)).kernel.riskLevel, 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a service caller is refused, and a Sanity-refused shadow request never falls back to a legacy store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-refuse-'))
  const env = { QUICKSILVER_NATIVE_SHADOW_STORE_DIR: root, QUICKSILVER_TENANT_ID: 'tenant-a' }
  try {
    await assert.rejects(
      () => shadowOverview({ principalId: 'entity-service', principalKind: 'service' }, env),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 403,
    )
    await assert.rejects(
      () => shadowOverview(caller, { ...env, QUICKSILVER_READ_SOURCE: 'sanity' }),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 503 && error.code === 'sanity-shadow-not-native',
    )
    await assert.rejects(
      () => shadowCreate(caller, source, 'shadow-refused', { ...env, QUICKSILVER_READ_SOURCE: 'sanity' }),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 503 && error.code === 'sanity-shadow-not-native',
    )
    assert.deepEqual((await shadowOverview(caller, env)).records, [], 'the refusal wrote nothing to the native store')
    const legacySwitch = ['QUICKSILVER', 'SHADOW', 'STORE'].join('_')
    await assert.rejects(
      () => shadowOverview(caller, { ...env, [legacySwitch]: 'sanity' }),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 503 && error.code === 'sanity-shadow-not-native',
    )
    await assert.rejects(
      () => shadowOverview(caller, { ...env, QUICKSILVER_SHADOW_SOURCE: 'sanity' }),
      (error: unknown) => error instanceof ShadowAdminRefusal && error.status === 503 && error.code === 'sanity-shadow-not-native',
    )
    assert.throws(
      () => createHostShadowStore(root, { env: { ...env, [legacySwitch]: 'sanity' } }),
      /sanity is retired/,
      'the host shadow store refuses a legacy Sanity store selection before opening storage',
    )
    assert.deepEqual((await shadowOverview(caller, env)).records, [], 'legacy selectors neither fall back nor write native data')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('no shadow runtime module reaches Sanity, and the boundary ledger names none', () => {
  const runtime = [
    './native-shadow.ts',
    './shadow-admin-http.ts',
    './route-guard.ts',
    './console-auth.ts',
    '../app/api/shadow/route.ts',
    '../app/api/shadow/[id]/route.ts',
    '../app/shadow/page.tsx',
    '../../../quicksilver/host/shadow-store.ts',
    '../../../quicksilver/host/server.ts',
    '../../../quicksilver/cms/catalog.ts',
    '../../../quicksilver/cms/catalog-sections.ts',
    '../../../packages/host/src/native-shadow-log.ts',
    '../../../packages/host/src/onboard-cli.ts',
    '../../../packages/host/src/operate-store.ts',
    '../../../packages/host/src/operate-cli.ts',
    '../../../packages/host/src/whatif-cli.ts',
    '../../../packages/host/src/tasks-setup.ts',
    '../../../packages/host/src/tasks-cli.ts',
    '../../../packages/host/src/tasks.ts',
    '../../../packages/host/src/decisions-api.ts',
    '../../../packages/host/src/main.ts',
    '../../../scripts/native-migration-rehearsal-native.ts',
  ]
  const forbidden = [
    '@sanity/client',
    '@sanity/',
    "from 'sanity'",
    'getSanityClient',
    'requireStudioSanityClient',
    'sanity-client',
    'SANITY_READ_TOKEN',
    'SANITY_WRITE_TOKEN',
    'SANITY_AUTH_TOKEN',
    'SANITY_DEPLOY_TOKEN',
    'client.fetch(',
    '*[_type',
    'createOrReplace',
    'createIfNotExists',
  ]
  for (const path of runtime) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8')
    for (const token of forbidden) {
      assert.equal(source.includes(token), false, `${path} holds no ${token}`)
    }
  }

  const web = readFileSync(new URL('./native-shadow.ts', import.meta.url), 'utf8')
  assert.match(web, /resolveNativeShadowStoreDir/, 'the web client must use the shared shadow root resolver')
  const host = readFileSync(new URL('../../../quicksilver/host/shadow-store.ts', import.meta.url), 'utf8')
  for (const symbol of ['createHostShadowStore', 'resolveNativeShadowStoreDir', 'assertTenant', 'updateOverlay']) {
    assert.match(host, new RegExp(symbol), `shadow-store.ts must keep ${symbol}`)
  }
  const server = readFileSync(new URL('../../../quicksilver/host/server.ts', import.meta.url), 'utf8')
  assert.match(server, /createHostShadowStore/, 'the host routes must use the native shadow store')
  const cli = readFileSync(new URL('../../../packages/host/src/native-shadow-log.ts', import.meta.url), 'utf8')
  assert.match(cli, /resolveNativeShadowStoreDir/, 'the host CLI and operator paths must use the shared shadow root resolver')

  const allowlist = JSON.parse(readFileSync(new URL('./sanity-boundary.allowlist.json', import.meta.url), 'utf8')) as { entries: Array<{ path: string }> }
  for (const entry of allowlist.entries) {
    assert.doesNotMatch(entry.path, /shadow/, `${entry.path} is not a shadow module`)
  }
})

test('the web shadow client uses the native host when one is configured', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-shadow-host-'))
  const token = `shadow-web-host-${'k'.repeat(24)}`
  const assertionKey = `shadow-web-assertion-${'z'.repeat(24)}`
  const host = createNativeHost({
    config: {
      dataDir: root,
      assertionKey,
      tokens: [{ digest: digestToken(token), tenantId: 'tenant-a', principalId: 'entity-shadow-host', human: true }],
    },
  })
  try {
    const { url } = await host.listen(0, '127.0.0.1')
    const env = {
      QUICKSILVER_NATIVE_API_URL: url,
      QUICKSILVER_NATIVE_ASSERTION_KEY: assertionKey,
      QUICKSILVER_TENANT_ID: 'tenant-a',
    }
    const overview = await shadowOverview(caller, env)
    assert.equal(overview.source, 'native')
    const created = await shadowCreate(caller, source, 'shadow-host-1', env)
    assert.equal(created.id, 'shadow-host-1')
    const updated = await shadowUpdateOverlay(caller, 'shadow-host-1', { verdict: 'modified' }, 0, env)
    assert.equal(updated.verdict, 'modified')
    assert.equal((await shadowGet(caller, 'shadow-host-1', env)).kernel.riskLevel, 2)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
