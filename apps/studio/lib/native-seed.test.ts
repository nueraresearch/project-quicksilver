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
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { seed } from '../seed/index.ts'
import { nativeSeedRoot, seedNatively, seedProcessesNatively } from '../seed/native.ts'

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

/** Every file under the tenant with its bytes, so a re-seed can be compared exactly. */
function filesUnder(root: string, tenantId: string): Record<string, string> {
  const files: Record<string, string> = {}
  const base = join(root, tenantId)
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else files[full] = readFileSync(full, 'utf8')
    }
  }
  if (existsSync(base)) walk(base)
  return files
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

test('a second seed writes nothing and leaves every file byte-identical', async () => {
  const directory = root()
  const first = await seedNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  const before = filesUnder(directory, TENANT)
  assert.ok(Object.keys(before).length > 40, 'the seed wrote its record files')
  const seededTotal = first.written ?? 0

  const second = await seedNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  assert.equal(second.written, 0, 'a second seed writes no record')
  assert.equal(second.unchanged, seededTotal, 'every record already matched the corpus')
  assert.deepEqual(filesUnder(directory, TENANT), before, 'no file bytes changed, timestamps included')

  // The process seed follows the same rule.
  await seedProcessesNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  const afterProcesses = filesUnder(directory, TENANT)
  const repeat = await seedProcessesNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  assert.equal(repeat.written, 0, 'a second process seed writes no record')
  assert.deepEqual(filesUnder(directory, TENANT), afterProcesses)
})

test('the seed root follows the shared ontology resolver and writes where decisions and entities live', async () => {
  const entityRoot = root()
  const decisionRoot = root()
  const dataRoot = root()
  const sharedRoot = root()
  const env = {
    QUICKSILVER_NATIVE_ENTITY_STORE_DIR: entityRoot,
    QUICKSILVER_NATIVE_DECISION_STORE_DIR: decisionRoot,
    QUICKSILVER_NATIVE_DATA_DIR: dataRoot,
    QUICKSILVER_DATA_DIR: sharedRoot,
  }
  assert.equal(nativeSeedRoot(env), entityRoot, 'the entity override wins')
  assert.equal(nativeSeedRoot({ ...env, QUICKSILVER_NATIVE_ENTITY_STORE_DIR: undefined }), decisionRoot, 'the decision override is shared')
  assert.equal(nativeSeedRoot({ QUICKSILVER_NATIVE_DATA_DIR: dataRoot, QUICKSILVER_DATA_DIR: sharedRoot }), dataRoot)
  assert.equal(nativeSeedRoot({ QUICKSILVER_DATA_DIR: sharedRoot }), sharedRoot)
  assert.match(nativeSeedRoot({}), /data[\\/]native$/)

  const seeded = await seedNatively({ tenantId: TENANT, actorId: 'seed-test', env: { QUICKSILVER_NATIVE_DECISION_STORE_DIR: decisionRoot } })
  assert.equal(seeded.root, decisionRoot)
  const repository = repositoryAt(decisionRoot)
  const scope = { tenantId: TENANT, principalId: 'seed-test' }
  assert.equal((await repository.list(scope, 'entity')).length, seed.entities.length)
  assert.equal((await repository.list(scope, 'decision')).length, seed.decisions.length)
  assert.equal(existsSync(join(entityRoot, TENANT)), false, 'the unused override received no files')
})

test('a seed root that cannot be opened as a store fails closed', async () => {
  const directory = root()
  const notADirectory = join(directory, 'not-a-store')
  writeFileSync(notADirectory, 'not a store directory')

  await assert.rejects(() => seedNatively({ root: notADirectory, tenantId: TENANT }))
})

test('a seed is tenant-scoped and a blank tenant is refused', async () => {
  const directory = root()
  await seedNatively({ root: directory, tenantId: TENANT, actorId: 'seed-test' })
  const before = filesUnder(directory, TENANT)

  // Seeding another tenant leaves the first tenant untouched and writes its own.
  await seedNatively({ root: directory, tenantId: OTHER, actorId: 'seed-test' })
  assert.deepEqual(filesUnder(directory, TENANT), before, 'the first tenant did not change')
  assert.ok(Object.keys(filesUnder(directory, OTHER)).length > 40, 'the second tenant received its own files')
  const otherDecisions = await repositoryAt(directory).list({ tenantId: OTHER, principalId: 'someone-else' }, 'decision')
  assert.equal(otherDecisions.length, seed.decisions.length)
  assert.ok(otherDecisions.every((record) => record.tenantId === OTHER), 'the second tenant rows carry its tenant')

  await assert.rejects(() => seedNatively({ root: directory, tenantId: ' ', actorId: 'seed-test' }), /tenant id is required/i)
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

test('native seeding refuses every legacy Sanity selector before writing anything', async () => {
  const selectors = [
    'QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_ENTITY_SOURCE', 'QUICKSILVER_SHADOW_SOURCE', 'QUICKSILVER_SHADOW_STORE',
    'QUICKSILVER_SEED_SOURCE', 'QUICKSILVER_SEED_STORE', 'QUICKSILVER_CONTENT_SOURCE', 'QUICKSILVER_CONTENT_STORE',
    'QUICKSILVER_CMS_SOURCE', 'QUICKSILVER_CMS_STORE', 'QUICKSILVER_STUDIO_SOURCE', 'QUICKSILVER_STUDIO_STORE',
  ]
  for (const [index, selector] of selectors.entries()) {
    const directory = join(root(), `retired-${index}`)
    await assert.rejects(
      () => seedNatively({ root: directory, tenantId: TENANT, env: { [selector]: 'sanity' } }),
      /sanity is retired/,
      selector,
    )
    await assert.rejects(
      () => seedProcessesNatively({ root: directory, tenantId: TENANT, env: { [selector]: 'sanity' } }),
      /sanity is retired/,
      selector,
    )
    assert.equal(existsSync(directory), false, `${selector} wrote no seed files`)
  }
})

test('the seed path has no Sanity client, GROQ or write token', () => {
  for (const file of ['../seed/loader.ts', '../seed/processes.ts', '../seed/native.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    for (const forbidden of ['@sanity/client', '@sanity/', "from 'sanity'", 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'SANITY_READ_TOKEN', 'SANITY_WRITE_TOKEN', 'SANITY_AUTH_TOKEN', 'SANITY_DEPLOY_TOKEN', 'SANITY_STUDIO_PROJECT_ID', 'createOrReplace', 'createIfNotExists', 'client.fetch(', '*[_type']) {
      assert.equal(source.includes(forbidden), false, `${file} still references ${forbidden}`)
    }
  }
})
