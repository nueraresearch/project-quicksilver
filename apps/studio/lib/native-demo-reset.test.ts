/**
 * The demo reset writes through the native repository.
 *
 * - it deletes records a visitor created, including one the seed does not know;
 * - it restores the exact seed counts;
 * - it never touches another tenant;
 * - its source contains no Sanity client, GROQ or write token.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { seed } from '../seed/index.ts'
import { resetDemoNatively } from './native-demo-reset.ts'

const TENANT = 'demo-reset-test'
const OTHER = 'demo-reset-other'
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function root(): string {
  const created = mkdtempSync(join(tmpdir(), 'qs-native-reset-'))
  roots.push(created)
  return created
}

test('the demo reset deletes visitor records and restores the seed counts', async () => {
  const directory = root()
  const repository = new TenantRepository(new FileStore(directory))
  const scope = { tenantId: TENANT, principalId: 'visitor' }
  await resetDemoNatively({ root: directory, tenantId: TENANT })
  await repository.put(scope, { id: 'decision-visitor-test', type: 'decision', fields: { title: 'Visitor test', status: 'proposed' } })
  await repository.put({ tenantId: OTHER, principalId: 'other' }, { id: 'decision-other', type: 'decision', fields: { title: 'Other tenant' } })

  const result = await resetDemoNatively({ root: directory, tenantId: TENANT })
  assert.equal(result.deleted.decision, seed.decisions.length + 1)
  assert.equal(result.counts.decisions, seed.decisions.length)
  assert.equal(await repository.get(scope, 'decision', 'decision-visitor-test'), undefined)
  assert.equal((await repository.get(scope, 'decision', seed.decisions[0]!._id))?.fields.title, seed.decisions[0]!.question)
  assert.equal((await repository.list({ tenantId: OTHER, principalId: 'other' }, 'decision')).length, 1)

  const again = await resetDemoNatively({ root: directory, tenantId: TENANT })
  assert.deepEqual(again.counts, result.counts)
})

test('the native reset refuses legacy Sanity selectors before deleting or seeding anything', async () => {
  for (const selector of ['QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_SHADOW_STORE', 'QUICKSILVER_SEED_STORE', 'QUICKSILVER_CMS_SOURCE', 'QUICKSILVER_CONTENT_STORE']) {
    const directory = root()
    await assert.rejects(
      () => resetDemoNatively({ root: directory, tenantId: TENANT, env: { [selector]: 'sanity' } }),
      /sanity is retired/,
      selector,
    )
    assert.deepEqual(await new TenantRepository(new FileStore(directory)).list({ tenantId: TENANT, principalId: 'visitor' }, 'decision'), [])
  }
})

test('the native reset source has no Sanity client, GROQ or write token', () => {
  const source = readFileSync(new URL('./native-demo-reset.ts', import.meta.url), 'utf8')
  for (const forbidden of ['@sanity/client', '@sanity/', "from 'sanity'", 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'SANITY_READ_TOKEN', 'SANITY_WRITE_TOKEN', 'SANITY_AUTH_TOKEN', 'SANITY_DEPLOY_TOKEN', 'SANITY_STUDIO_PROJECT_ID', 'createOrReplace', 'createIfNotExists', 'client.fetch(', '*[_type']) {
    assert.equal(source.includes(forbidden), false, `the native reset still references ${forbidden}`)
  }
})
