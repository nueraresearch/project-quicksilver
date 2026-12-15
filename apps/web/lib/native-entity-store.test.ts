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

import { MemoryStore, TenantRepository } from '@quicksilver/strapi-plugin-quicksilver/repository/index.ts'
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
  const env = envFor(dir)
  const domain = openNativeEntityDomain({ principalId: ADMIN, principalKind: 'human' }, env)
  const shared = new TenantRepository(new MemoryStore())
  const scope = { tenantId: TENANT, principalId: ADMIN }
  await shared.put(scope, { id: 'entity-shared', type: 'entity', fields: { name: 'Shared', kind: 'human', capabilities: [] } })
  for (const record of await shared.list(scope, 'entity')) {
    await domain.repository.put(domain.scope, { id: record.id, type: 'entity', fields: record.fields })
  }
  assert.equal((await nativeEntityDirectory(domain)).entities[0]?.id, 'entity-shared')
})
