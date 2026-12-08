/**
 * Native seeding.
 *
 * These cases prove the seed path is the Quicksilver CMS module, not Sanity:
 * - every seed group lands in the ontology store under the tenant with the
 *   expected record count, and a second run is idempotent;
 * - the records use native field shapes (a policy rules object, `kind` on an
 *   entity, id arrays rather than references), so the kernel and the console
 *   can read them without a Sanity adapter;
 * - another tenant sees none of it;
 * - `seed:processes` writes workflows and leaves the rest alone;
 * - no seed source imports a Sanity client, GROQ or a write token.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { seed } from '../seed/index.ts'
import { seedNatively, seedProcessesNatively } from '../seed/native.ts'

const TENANT = 'tenant-native-seed'
const OTHER = 'tenant-native-seed-other'
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function root(): string {
  const created = mkdtempSync(join(tmpdir(), 'qs-native-seed-'))
  roots.push(created)
  return created
}

function repositoryAt(root: string) {
  return new TenantRepository(new FileStore(root))
}

test('the whole seed dataset lands natively, with native field shapes', async () => {
  const directory = root()
  const result = await seedNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  assert.equal(result.tenantId, TENANT)
  assert.deepEqual(result.counts, {
    organization: 1,
    capabilities: seed.capabilities.length,
    policies: seed.policies.length,
    entities: seed.entities.length,
    departments: seed.departments.length,
    objectives: seed.objectives.length,
    workflows: seed.workflows.length,
    evidence: seed.evidence.length,
    decisions: seed.decisions.length,
  })

  const repository = repositoryAt(directory)
  const scope = { tenantId: TENANT, principalId: 'seed-test' }
  for (const [type, expected] of [
    ['organization', 1],
    ['capability', seed.capabilities.length],
    ['policy', seed.policies.length],
    ['entity', seed.entities.length],
    ['department', seed.departments.length],
    ['objective', seed.objectives.length],
    ['workflow', seed.workflows.length],
    ['evidence', seed.evidence.length],
    ['decision', seed.decisions.length],
  ] as const) {
    assert.equal((await repository.list(scope, type)).length, expected, type)
  }

  const policy = (await repository.list(scope, 'policy')).find((record) => record.id === seed.policies[0]?._id)
  assert.equal(typeof policy?.fields.rules, 'object')
  assert.equal((policy?.fields.rules as Record<string, unknown>).scope, seed.policies[0]?.scope)
  const entity = (await repository.list(scope, 'entity')).find((record) => record.id === seed.entities[0]?._id)
  assert.equal(entity?.fields.kind, seed.entities[0]?.entityType)
  assert.equal(entity?.fields._type, undefined)
  const decision = (await repository.list(scope, 'decision')).find((record) => record.id === seed.decisions[0]?._id)
  assert.equal(decision?.fields.title, seed.decisions[0]?.question)
  assert.equal(decision?.fields._type, undefined)

  // Idempotent: a second run replaces the same records rather than duplicating.
  const again = await seedNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  assert.deepEqual(again.counts, result.counts)
  assert.equal((await repository.list(scope, 'decision')).length, seed.decisions.length)
})

test('another tenant sees none of the seeded records', async () => {
  const directory = root()
  await seedNatively({ root: directory, tenantId: TENANT })
  const repository = repositoryAt(directory)
  assert.deepEqual(await repository.list({ tenantId: OTHER, principalId: 'someone-else' }, 'decision'), [])
})

test('the process seed writes workflows and leaves the rest alone', async () => {
  const directory = root()
  await seedProcessesNatively({ root: directory, tenantId: TENANT })
  const repository = repositoryAt(directory)
  const scope = { tenantId: TENANT, principalId: 'seed' }
  assert.equal((await repository.list(scope, 'workflow')).length, seed.workflows.length)
  assert.equal((await repository.list(scope, 'decision')).length, 0)
  assert.equal((await repository.list(scope, 'policy')).length, 0)
})

test('the seed path has no Sanity client, GROQ or write token', () => {
  for (const file of ['../seed/loader.ts', '../seed/processes.ts', '../seed/native.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const forbidden of ['@sanity/client', 'getSanityClient', 'requireStudioSanityClient', 'SANITY_WRITE_TOKEN', 'createOrReplace', 'client.fetch(', '*[_type']) {
      assert.equal(source.includes(forbidden), false, `${file} still references ${forbidden}`)
    }
  }
})
