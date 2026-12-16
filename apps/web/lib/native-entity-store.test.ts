/**
 * The native entity directory is the console's only entity store.
 *
 * These cases prove:
 * - an entity write is persisted through the tenant repository and read back;
 * - the record survives a new store instance (durable, owner-only files);
 * - a malformed entity, a dangling relation and a duplicate id are refused and
 *   nothing is written;
 * - another tenant sees nothing, and the Sanity read source is refused.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

import {
  createNativeEntity,
  getNativeEntity,
  nativeEntityDirectory,
  nativeEntityKind,
  nativeEntityStoreDir,
  openNativeEntityDomain,
  updateNativeEntity,
} from './native-entity-store.ts'
import { companyModelReads } from './company-reads.ts'
import { nativeDecisionStoreDir, openNativeDecisionDomain } from './native-decision-store.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const TENANT = 'tenant-entities-web'
const ADMIN = 'entity-admin'

function envFor(dir: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return { ...process.env, NODE_TEST_CONTEXT: '1', QUICKSILVER_TENANT_ID: TENANT, QUICKSILVER_NATIVE_DATA_DIR: dir, ...extra }
}

async function seedModel(domain: ReturnType<typeof openNativeEntityDomain>) {
  await domain.repository.put(domain.scope, { id: 'capability-deploy', type: 'capability', fields: { name: 'Deploy', baseRiskLevel: 2, entities: [] } })
  await domain.repository.put(domain.scope, { id: 'department-ops', type: 'department', fields: { name: 'Operations' } })
  await domain.repository.put(domain.scope, { id: 'policy-deploy', type: 'policy', fields: { name: 'Deploy policy', effect: 'allow', priority: 1, rules: { scope: 'deploy' } } })
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('an entity write is persisted natively and read back through the directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-store-'))
  roots.push(dir)
  const env = envFor(dir)
  assert.equal(nativeEntityStoreDir(env), dir)
  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  await seedModel(domain)

  const created = await createNativeEntity(domain, 'entity-ana', {
    name: 'Ana Silva',
    entityType: 'human',
    capabilities: ['capability-deploy'],
    departmentId: 'department-ops',
    permissions: ['policy-deploy'],
    availability: 'business hours',
    riskProfile: 2,
  })
  assert.equal(created.fields.kind, 'human')
  assert.deepEqual((created.fields.audit as Array<{ event: string }>).map((entry) => entry.event), ['entity-created'])
  assert.match(readFileSync(join(dir, TENANT, 'entity', 'entity-ana.json'), 'utf8'), /Ana Silva/)

  // A new domain instance reads the same file: this is a durable store, not memory.
  const reopened = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  const company = await nativeEntityDirectory(reopened)
  assert.equal(company.source, 'native')
  assert.equal(company.total, 1)
  assert.equal(company.truncated, false)
  assert.deepEqual(company.entities[0], {
    id: 'entity-ana',
    name: 'Ana Silva',
    entityType: 'human',
    availability: 'business hours',
    riskProfile: 2,
    costProfile: null,
    department: 'Operations',
    reportsTo: null,
    capabilities: [{ id: 'capability-deploy', name: 'Deploy' }],
  })
  assert.deepEqual(company.capabilities.map((row) => [row.id, row.name, row.riskLevel]), [['capability-deploy', 'Deploy', 2]])
  assert.equal((await getNativeEntity(reopened, 'entity-ana'))?.name, 'Ana Silva')
})

test('an entity update appends audit and a missing entity refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-update-'))
  roots.push(dir)
  const env = envFor(dir)
  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  await seedModel(domain)
  await createNativeEntity(domain, 'entity-ana', { name: 'Ana', entityType: 'human' })

  const updated = await updateNativeEntity(domain, 'entity-ana', { name: 'Ana Silva', entityType: 'agent', riskProfile: 3 })
  assert.equal(updated.fields.kind, 'agent')
  assert.deepEqual((updated.fields.audit as Array<{ event: string }>).map((entry) => entry.event), ['entity-created', 'entity-updated'])
  assert.equal(await nativeEntityKind({ principalId: ADMIN }, 'entity-ana', env), 'agent')

  await refuses(updateNativeEntity(domain, 'entity-missing', { name: 'No one', entityType: 'human' }), 'unknown-record')
})

test('a malformed entity is refused rather than persisted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-bad-'))
  roots.push(dir)
  const env = envFor(dir)
  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  await seedModel(domain)

  const cases: Array<[unknown, string]> = [
    [{}, 'invalid-input'],
    [{ name: 'X', entityType: 'wizard' }, 'invalid-input'],
    [{ name: 'X', entityType: 'human', riskProfile: 9 }, 'invalid-input'],
    [{ name: 'X', entityType: 'human', capabilities: ['capability-missing'] }, 'unknown-record'],
    [{ name: 'X', entityType: 'human', departmentId: 'department-missing' }, 'unknown-record'],
  ]
  for (const [input, code] of cases) {
    await refuses(createNativeEntity(domain, 'entity-bad', input), code)
    assert.equal(await getNativeEntity(domain, 'entity-bad'), null)
  }
  await refuses(createNativeEntity(domain, 'entity-bad', { name: 'X', entityType: 'human', extra: true }), 'invalid-input')

  await createNativeEntity(domain, 'entity-ana', { name: 'Ana', entityType: 'human' })
  await refuses(createNativeEntity(domain, 'entity-ana', { name: 'Ana again', entityType: 'human' }), 'conflict')
})

test('an entity is tenant-scoped and a named Sanity source is refused', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-tenant-'))
  roots.push(dir)
  const env = envFor(dir)
  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  await createNativeEntity(domain, 'entity-ana', { name: 'Ana', entityType: 'human' })

  const other = openNativeEntityDomain({ principalId: 'entity-other', principalKind: 'human' }, envFor(dir, { QUICKSILVER_TENANT_ID: 'tenant-other' }))
  assert.equal((await nativeEntityDirectory(other)).total, 0)
  // The id exists, but in another tenant: the read refuses rather than returning null.
  await refuses(getNativeEntity(other, 'entity-ana'), 'tenant-mismatch')
  await refuses(updateNativeEntity(other, 'entity-ana', { name: 'Stolen', entityType: 'human' }), 'unknown-record')

  const retired = companyModelReads({ principalId: ADMIN }, envFor(dir, { QUICKSILVER_READ_SOURCE: 'sanity' }))
  assert.equal(retired.ok, false)
  if (!retired.ok) {
    assert.equal(retired.status, 503)
    assert.equal(retired.body.code, 'sanity-read-retired')
  }
})

test('a native create generates an id when omitted and a direct legacy Sanity selection refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-generated-'))
  roots.push(dir)
  const env = envFor(dir)
  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  const created = await createNativeEntity(domain, { name: 'Generated Service', entityType: 'service' })
  assert.match(created.id, /^entity-[0-9a-f-]{36}$/)
  assert.equal((await getNativeEntity(domain, created.id))?.name, 'Generated Service')

  for (const name of ['QUICKSILVER_READ_SOURCE', 'QUICKSILVER_ENTITY_SOURCE', 'QUICKSILVER_ENTITY_STORE', 'QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_OPERATOR_SOURCE', 'QUICKSILVER_OPERATOR_STORE']) {
    assert.throws(
      () => openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, envFor(dir, { [name]: 'sanity' })),
      /sanity is retired/,
      name,
    )
  }
})

test('the native directory and decisions share one store root and one tenant', async () => {
  // The decision store and the entity store must not create two datasets.
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-shared-'))
  roots.push(dir)
  const entityOnly = envFor(dir, {
    QUICKSILVER_NATIVE_DATA_DIR: undefined,
    QUICKSILVER_NATIVE_ENTITY_STORE_DIR: dir,
    QUICKSILVER_NATIVE_DECISION_STORE_DIR: undefined,
  })
  assert.equal(nativeEntityStoreDir(entityOnly), dir)
  assert.equal(nativeDecisionStoreDir(entityOnly), dir)

  const decisionOnly = envFor(dir, {
    QUICKSILVER_NATIVE_DATA_DIR: undefined,
    QUICKSILVER_NATIVE_ENTITY_STORE_DIR: undefined,
    QUICKSILVER_NATIVE_DECISION_STORE_DIR: dir,
  })
  assert.equal(nativeEntityStoreDir(decisionOnly), dir)
  assert.equal(nativeDecisionStoreDir(decisionOnly), dir)

  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, entityOnly)
  await createNativeEntity(domain, 'entity-shared', { name: 'Shared', entityType: 'human' })
  const decisionDomain = openNativeDecisionDomain({ principalId: ADMIN, principalKind: 'human' }, entityOnly)
  assert.equal((await decisionDomain.repository.get(decisionDomain.scope, 'entity', 'entity-shared'))?.fields.name, 'Shared')
  assert.equal((await nativeEntityDirectory(domain)).entities[0]?.id, 'entity-shared')
})

test('every entity-domain path uses native storage and carries no Sanity client, GROQ or token', () => {
  const files = [
    './native-entity-store.ts',
    './company-reads.ts',
    './native-company-reads.ts',
    './native-reads.ts',
    './native-plan.ts',
    './native-decision-store.ts',
    './operator-reads.ts',
    './native-operator-store.ts',
    './native-operator-http.ts',
    './business-dashboard.ts',
    '../app/api/entities/route.ts',
    '../app/api/plan/route.ts',
    '../app/api/operator/queue/route.ts',
    '../app/api/operator/calendar/route.ts',
    '../app/api/operator/reviews/route.ts',
    '../app/api/dashboard/overview/route.ts',
    '../app/api/inbox/route.ts',
    '../app/entities/page.tsx',
    '../app/page.tsx',
    '../../../quicksilver/engine/entityDirectory.ts',
    '../../../quicksilver/host/server.ts',
    '../../../quicksilver/host/kernel-authorize.ts',
    '../../../scripts/native-migration-rehearsal-native.ts',
    '../../studio/seed/native.ts',
    '../../studio/seed/entities.ts',
    '../../studio/seed/loader.ts',
    '../../studio/seed/processes.ts',
    '../../studio/scripts/smoke-test.ts',
    '../../studio/scripts/demo-reset.ts',
    '../../studio/lib/native-demo-reset.ts',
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
  for (const file of files) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const token of forbidden) {
      assert.equal(source.includes(token), false, `${file} still references ${token}`)
    }
  }

  const route = readFileSync(new URL('../app/api/entities/route.ts', import.meta.url), 'utf8')
  const store = readFileSync(new URL('./native-entity-store.ts', import.meta.url), 'utf8')
  const host = readFileSync(new URL('../../../quicksilver/host/server.ts', import.meta.url), 'utf8')
  assert.match(route, /companyModelReads/, 'the entities route must read through the native seam')
  for (const symbol of ['openNativeEntityDomain', 'nativeEntityDirectory', 'createNativeEntity', 'updateNativeEntity', 'nativeEntityActor']) {
    assert.match(store, new RegExp(symbol), `native-entity-store.ts must keep ${symbol}`)
  }
  for (const symbol of ['createEntity', 'updateEntity', 'assertNativeEntitySelection']) {
    assert.match(host, new RegExp(symbol), `the native host must keep ${symbol}`)
  }

  const allowlist = JSON.parse(readFileSync(new URL('./sanity-boundary.allowlist.json', import.meta.url), 'utf8')) as { entries: Array<{ path: string }> }
  for (const entry of allowlist.entries) {
    assert.doesNotMatch(entry.path, /entity|entities|company|operator/, `${entry.path} is not an entity-domain alternative`)
  }
})
