import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { CONTEXT_ORDER, buildContextForTenant } from './contextBuilder.ts'
import { IDS, OTHER_TENANT_ID, seedOntology, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

async function seeded() {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  await seedOntology(repository)
  return { repository, scope: seedScope() }
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('the same data and clock produce the same context, in the fixed section order', async () => {
  const { repository, scope } = await seeded()
  const first = await buildContextForTenant(repository, scope, { now: at })
  const second = await buildContextForTenant(repository, scope, { now: at })
  assert.deepEqual(first, second)
  assert.deepEqual(first.sections.map((section) => section.type), [...CONTEXT_ORDER])
  assert.equal(first.generatedAt, at.toISOString())
  assert.equal(first.truncated, false)
})

test('provenance lists exactly the records included, and entities stay out of the default context', async () => {
  const { repository, scope } = await seeded()
  const context = await buildContextForTenant(repository, scope, { now: at })
  const included = context.sections.flatMap((section) => section.records.map((record) => `${section.type}:${record.id}`))
  assert.deepEqual(context.provenance.map((entry) => `${entry.type}:${entry.id}`), included)
  assert.equal(included.includes(`entity:${IDS.founder}`), false)
  assert.equal(included.includes(`policy:${IDS.denyPolicy}`), true)
  assert.equal(context.sections.every((section) => section.records.every((record, index, all) => index === 0 || all[index - 1].id <= record.id)), true)
})

test('a limit truncates a section, is reported, and never silently drops a whole type', async () => {
  const { repository, scope } = await seeded()
  const context = await buildContextForTenant(repository, scope, { now: at, limits: { capability: 1, policy: 2 } })
  const capability = context.sections.find((section) => section.type === 'capability')
  const policy = context.sections.find((section) => section.type === 'policy')
  assert.equal(capability?.total, 2)
  assert.equal(capability?.records.length, 1)
  assert.equal(capability?.truncated, true)
  assert.equal(policy?.total, 3)
  assert.equal(policy?.records.length, 2)
  assert.equal(policy?.truncated, true)
  assert.equal(context.truncated, true)
})

test('another tenant records never enter context or provenance', async () => {
  const { repository, scope } = await seeded()
  const other = seedScope({ tenantId: OTHER_TENANT_ID, principalId: 'entity-other' })
  await repository.put(other, { id: 'org-elsewhere', type: 'organization', fields: { name: 'Elsewhere' } })

  const context = await buildContextForTenant(repository, scope, { now: at })
  assert.equal(context.provenance.some((entry) => entry.id === 'org-elsewhere'), false)
  assert.equal(context.sections.flatMap((section) => section.records).some((record) => record.id === 'org-elsewhere'), false)
  assert.deepEqual(context.sections.find((section) => section.type === 'organization')?.records.map((record) => record.id), [IDS.organization])
})

test('an invalid limit refuses instead of being coerced', async () => {
  const { repository, scope } = await seeded()
  await refuses(buildContextForTenant(repository, scope, { limits: { policy: -1 } }), 'invalid-input')
  await refuses(buildContextForTenant(repository, scope, { limits: { policy: 1.5 } }), 'invalid-input')
})
