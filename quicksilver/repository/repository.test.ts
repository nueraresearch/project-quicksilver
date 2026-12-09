import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileStore, MemoryStore, TenantRepository } from './index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { OTHER_TENANT_ID, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

function repository(store = new MemoryStore()): TenantRepository {
  return new TenantRepository(store, { now: () => at })
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('a record is written and read back inside its tenant, and returned copies cannot mutate the store', async () => {
  const repo = repository()
  const scope = seedScope()
  const written = await repo.put(scope, { id: 'policy-1', type: 'policy', fields: { name: 'Policy one' } })
  assert.equal(written.tenantId, scope.tenantId)
  assert.equal(written.createdAt, at.toISOString())

  const read = await repo.get(scope, 'policy', 'policy-1')
  assert.equal(read?.fields.name, 'Policy one')

  read!.fields.name = 'changed by a caller'
  assert.equal((await repo.get(scope, 'policy', 'policy-1'))?.fields.name, 'Policy one')

  const listed = await repo.list(scope, 'policy')
  assert.deepEqual(listed.map((record) => record.id), ['policy-1'])
})

test('a second tenant cannot read or list another tenant records, and reusing an id stays separate', async () => {
  const repo = repository()
  const alpha = seedScope()
  const beta = seedScope({ tenantId: OTHER_TENANT_ID, principalId: 'entity-other-founder' })

  await repo.put(alpha, { id: 'policy-1', type: 'policy', fields: { name: 'Alpha policy' } })
  assert.equal(await repo.get(beta, 'policy', 'policy-1'), undefined)
  assert.deepEqual(await repo.list(beta, 'policy'), [])

  await repo.put(beta, { id: 'policy-1', type: 'policy', fields: { name: 'Beta policy' } })
  assert.equal((await repo.get(alpha, 'policy', 'policy-1'))?.fields.name, 'Alpha policy')
  assert.equal((await repo.get(beta, 'policy', 'policy-1'))?.fields.name, 'Beta policy')
  assert.deepEqual((await repo.list(alpha, 'policy')).map((record) => record.tenantId), [alpha.tenantId])
})

test('an invalid tenant, a missing principal and a path-like id refuse before anything is written', async () => {
  const repo = repository()
  await refuses(repo.put({ tenantId: '../escape', principalId: 'entity-founder' }, { id: 'policy-1', type: 'policy', fields: {} }), 'invalid-input')
  await refuses(repo.put({ tenantId: seedScope().tenantId, principalId: '  ' }, { id: 'policy-1', type: 'policy', fields: {} }), 'unauthorized')
  await refuses(repo.put(seedScope(), { id: '../../etc/passwd', type: 'policy', fields: {} }), 'invalid-input')
  await refuses(repo.get(seedScope(), 'policy', '../policy'), 'invalid-input')
  await refuses(repo.list(seedScope(), 'not-a-type' as never), 'invalid-input')
  assert.deepEqual(await repo.list(seedScope(), 'policy'), [])
})

test('a record can be deleted inside its tenant, and another tenant cannot delete it', async () => {
  const repo = repository()
  const alpha = seedScope()
  const beta = seedScope({ tenantId: OTHER_TENANT_ID, principalId: 'entity-other-founder' })
  await repo.put(alpha, { id: 'policy-1', type: 'policy', fields: { name: 'Delete me' } })

  assert.equal(await repo.delete(beta, 'policy', 'policy-1'), false)
  assert.equal((await repo.get(alpha, 'policy', 'policy-1'))?.fields.name, 'Delete me')
  assert.equal(await repo.delete(alpha, 'policy', 'policy-1'), true)
  assert.equal(await repo.get(alpha, 'policy', 'policy-1'), undefined)
  assert.equal(await repo.delete(alpha, 'policy', 'policy-1'), false)
  await refuses(repo.delete(alpha, 'policy', '../policy'), 'invalid-input')
  await refuses(repo.delete({ tenantId: '../escape', principalId: 'entity-founder' }, 'policy', 'policy-1'), 'invalid-input')
})

test('an audit trail is append-only: it may grow, never shrink or be rewritten', async () => {
  const repo = repository()
  const scope = seedScope()
  const first = { at: '2026-09-01T00:00:00.000Z', event: 'proposed', actorId: 'entity-founder' }
  await repo.put(scope, { id: 'decision-1', type: 'decision', fields: { audit: [first] } })

  await repo.put(scope, {
    id: 'decision-1',
    type: 'decision',
    fields: { audit: [first, { at: '2026-09-02T00:00:00.000Z', event: 'approved', actorId: 'entity-ops-lead' }] },
  })
  await refuses(repo.put(scope, { id: 'decision-1', type: 'decision', fields: { audit: [] } }), 'conflict')
  await refuses(
    repo.put(scope, {
      id: 'decision-1',
      type: 'decision',
      fields: { audit: [{ ...first, actorId: 'someone-else' }] },
    }),
    'conflict',
  )
})

test('the file store survives a reload, writes owner-only files, and refuses malformed stored data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-native-'))
  const scope = seedScope()
  await new TenantRepository(new FileStore(root), { now: () => at }).put(scope, {
    id: 'policy-1',
    type: 'policy',
    fields: { name: 'On disk' },
  })

  const file = join(root, scope.tenantId, 'policy', 'policy-1.json')
  assert.equal((await stat(file)).mode & 0o777, 0o600)
  assert.equal((await readFile(file, 'utf8')).includes('On disk'), true)

  const reloaded = new TenantRepository(new FileStore(root), { now: () => at })
  assert.equal((await reloaded.get(scope, 'policy', 'policy-1'))?.fields.name, 'On disk')

  const otherTenant = seedScope({ tenantId: OTHER_TENANT_ID })
  assert.equal(await reloaded.get(otherTenant, 'policy', 'policy-1'), undefined)

  const directory = join(root, scope.tenantId, 'policy')
  await mkdir(directory, { recursive: true })
  assert.equal(await reloaded.delete(scope, 'policy', 'policy-1'), true)
  assert.equal(await reloaded.get(scope, 'policy', 'policy-1'), undefined)
  await new TenantRepository(new FileStore(root), { now: () => at }).put(scope, { id: 'policy-1', type: 'policy', fields: { name: 'On disk' } })
  await writeFile(join(directory, 'policy-2.json'), '{ not json', 'utf8')
  await refuses(reloaded.list(scope, 'policy'), 'store-failure')

  await writeFile(
    join(directory, 'policy-3.json'),
    JSON.stringify({ id: 'policy-3', type: 'policy', tenantId: OTHER_TENANT_ID, fields: {}, createdAt: at.toISOString(), updatedAt: at.toISOString() }),
    'utf8',
  )
  await refuses(reloaded.get(scope, 'policy', 'policy-3'), 'tenant-mismatch')
})
