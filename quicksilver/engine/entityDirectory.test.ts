import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import type { TenantScope } from '../utils/types.ts'
import {
  assertNativeEntitySelection,
  createEntity,
  getEntityRow,
  listEntityDirectory,
  updateEntity,
  validateEntityInput,
  writeEntity,
} from './entityDirectory.ts'

const TENANT = 'tenant-entities'
const OTHER = 'tenant-other'
const ADMIN = 'entity-admin'

function scope(tenantId = TENANT, principalId = ADMIN): TenantScope {
  return { tenantId, principalId }
}

async function repositoryWithModel() {
  const repository = new TenantRepository(new MemoryStore())
  const at = scope()
  await repository.put(at, { id: 'capability-deploy', type: 'capability', fields: { name: 'Deploy', baseRiskLevel: 1 } })
  await repository.put(at, { id: 'department-ops', type: 'department', fields: { name: 'Operations' } })
  await repository.put(at, { id: 'policy-deploy', type: 'policy', fields: { name: 'Deploy policy', effect: 'allow', priority: 1, rules: { scope: 'deploy' } } })
  return repository
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('a native entity write is stored with its relations and an audit entry, and the directory reads it back', async () => {
  const repository = await repositoryWithModel()
  const created = await writeEntity(repository, scope(), 'entity-ana', {
    name: 'Ana Silva',
    entityType: 'human',
    capabilities: ['capability-deploy'],
    departmentId: 'department-ops',
    permissions: ['policy-deploy'],
    availability: 'business hours',
    riskProfile: 2,
    costProfile: 'medium',
  }, 'create')

  assert.equal(created.id, 'entity-ana')
  assert.equal(created.tenantId, TENANT)
  assert.equal(created.fields.kind, 'human')
  assert.deepEqual(created.fields.capabilities, ['capability-deploy'])
  assert.deepEqual(created.fields.departments, ['department-ops'])
  const audit = created.fields.audit as Array<{ event: string; actorId: string }>
  assert.deepEqual(audit.map((entry) => [entry.event, entry.actorId]), [['entity-created', ADMIN]])

  const page = await listEntityDirectory(repository, scope())
  assert.equal(page.total, 1)
  assert.equal(page.truncated, false)
  assert.deepEqual(page.entities[0], {
    id: 'entity-ana',
    name: 'Ana Silva',
    entityType: 'human',
    availability: 'business hours',
    riskProfile: 2,
    costProfile: 'medium',
    department: 'Operations',
    reportsTo: null,
    capabilities: [{ id: 'capability-deploy', name: 'Deploy' }],
  })

  const row = await getEntityRow(repository, scope(), 'entity-ana')
  assert.equal(row?.name, 'Ana Silva')
})

test('an entity update appends audit, keeps the created record and can clear a relation', async () => {
  const repository = await repositoryWithModel()
  await repository.put(scope(), { id: 'entity-lead', type: 'entity', fields: { name: 'Lead', kind: 'human', capabilities: [] } })
  await writeEntity(repository, scope(), 'entity-ana', {
    name: 'Ana Silva',
    entityType: 'human',
    capabilities: ['capability-deploy'],
    reportsToId: 'entity-lead',
  }, 'create')

  const updated = await writeEntity(repository, scope(TENANT, 'entity-admin-2'), 'entity-ana', {
    name: 'Ana Silva',
    entityType: 'agent',
    reportsToId: null,
  }, 'update')
  assert.equal(updated.fields.kind, 'agent')
  assert.equal(updated.fields.reportsTo, undefined)
  assert.deepEqual(updated.fields.capabilities, [])
  const audit = updated.fields.audit as Array<{ event: string }>
  assert.deepEqual(audit.map((entry) => entry.event), ['entity-created', 'entity-updated'])
  assert.equal(updated.createdAt, (await repository.get(scope(), 'entity', 'entity-ana'))?.createdAt)
})

test('a malformed entity is refused and nothing is persisted', async () => {
  const repository = await repositoryWithModel()
  const bad: Array<[string, unknown, string]> = [
    ['missing name', { entityType: 'human' }, 'invalid-input'],
    ['unknown kind', { name: 'X', entityType: 'wizard' }, 'invalid-input'],
    ['risk out of range', { name: 'X', entityType: 'human', riskProfile: 6 }, 'invalid-input'],
    ['unknown field', { name: 'X', entityType: 'human', nickname: 'xx' }, 'invalid-input'],
    ['dangling capability', { name: 'X', entityType: 'human', capabilities: ['capability-missing'] }, 'unknown-record'],
    ['dangling department', { name: 'X', entityType: 'human', departmentId: 'department-missing' }, 'unknown-record'],
    ['dangling policy', { name: 'X', entityType: 'human', permissions: ['policy-missing'] }, 'unknown-record'],
  ]
  for (const [label, input, code] of bad) {
    await refuses(writeEntity(repository, scope(), 'entity-bad', input, 'create'), code)
    assert.equal(await repository.get(scope(), 'entity', 'entity-bad'), undefined, label)
  }
  await refuses(writeEntity(repository, scope(), 'entity-self', { name: 'Self', entityType: 'human', reportsToId: 'entity-self' }, 'create'), 'invalid-input')
  assert.equal(await repository.get(scope(), 'entity', 'entity-self'), undefined)
  assert.deepEqual(Object.keys(validateEntityInput({ name: 'X', entityType: 'robot' })).sort(), [
    'availability', 'capabilities', 'constraints', 'costProfile', 'departmentId', 'entityType', 'name', 'permissions', 'reportsToId', 'riskProfile',
  ])
})

test('a create refuses an existing entity and an update refuses a missing one', async () => {
  const repository = await repositoryWithModel()
  await writeEntity(repository, scope(), 'entity-ana', { name: 'Ana', entityType: 'human' }, 'create')
  await refuses(writeEntity(repository, scope(), 'entity-ana', { name: 'Ana', entityType: 'human' }, 'create'), 'conflict')
  await refuses(writeEntity(repository, scope(), 'entity-missing', { name: 'No one', entityType: 'human' }, 'update'), 'unknown-record')
})

test('the directory is tenant-scoped and names only records in that tenant', async () => {
  const repository = await repositoryWithModel()
  await writeEntity(repository, scope(), 'entity-ana', { name: 'Ana', entityType: 'human', capabilities: ['capability-deploy'] }, 'create')
  assert.equal((await listEntityDirectory(repository, scope(OTHER))).total, 0)
  const page = await listEntityDirectory(repository, scope())
  assert.equal(page.total, 1)
  assert.deepEqual(page.entities[0]?.capabilities, [{ id: 'capability-deploy', name: 'Deploy' }])
})

test('the directory reports truncation only when a record exists beyond the limit', async () => {
  const repository = await repositoryWithModel()
  for (let index = 0; index < 3; index++) {
    await repository.put(scope(), { id: `entity-${index}`, type: 'entity', fields: { name: `Entity ${index}`, kind: 'human' } })
  }
  const exact = await listEntityDirectory(repository, scope(), 3)
  assert.equal(exact.entities.length, 3)
  assert.equal(exact.truncated, false)
  assert.equal(exact.total, 3)

  const over = await listEntityDirectory(repository, scope(), 2)
  assert.equal(over.entities.length, 2)
  assert.equal(over.truncated, true)
  assert.equal(over.total, 3)
  assert.deepEqual(over.entities.map((entity) => entity.name), ['Entity 0', 'Entity 1'])
})

test('a native create generates an id when omitted, preserves explicit ids, and orders by name then id', async () => {
  const repository = await repositoryWithModel()
  const generated = await createEntity(repository, scope(), { name: 'Zed', entityType: 'service' })
  assert.match(generated.id, /^entity-[0-9a-f-]{36}$/)
  const explicit = await createEntity(repository, scope(), { name: 'Ana', entityType: 'human' }, 'entity-ana')
  assert.equal(explicit.id, 'entity-ana')
  await createEntity(repository, scope(), { name: 'Ana', entityType: 'agent' }, 'entity-ana-2')
  await updateEntity(repository, scope(), 'entity-ana', { name: 'Ana', entityType: 'agent' })

  const page = await listEntityDirectory(repository, scope())
  assert.deepEqual(page.entities.map((entity) => entity.id), ['entity-ana', 'entity-ana-2', generated.id])
  assert.deepEqual(page.entities.map((entity) => entity.name), ['Ana', 'Ana', 'Zed'])
})

test('a legacy Sanity entity selection fails closed before opening the store', () => {
  assert.doesNotThrow(() => assertNativeEntitySelection({}))
  assert.doesNotThrow(() => assertNativeEntitySelection({ QUICKSILVER_READ_SOURCE: 'native' }))
  for (const name of [
    'QUICKSILVER_ENTITY_SOURCE', 'QUICKSILVER_ENTITY_STORE', 'QUICKSILVER_READ_SOURCE', 'QUICKSILVER_DECISION_SOURCE',
    'QUICKSILVER_OPERATOR_SOURCE', 'QUICKSILVER_OPERATOR_STORE', 'QUICKSILVER_SHADOW_SOURCE', 'QUICKSILVER_SHADOW_STORE',
    'QUICKSILVER_SEED_SOURCE', 'QUICKSILVER_SEED_STORE', 'QUICKSILVER_CONTENT_SOURCE', 'QUICKSILVER_CONTENT_STORE',
    'QUICKSILVER_CMS_SOURCE', 'QUICKSILVER_CMS_STORE', 'QUICKSILVER_STUDIO_SOURCE', 'QUICKSILVER_STUDIO_STORE',
  ]) {
    assert.throws(() => assertNativeEntitySelection({ [name]: 'sanity' }), /sanity is retired/)
  }
})
