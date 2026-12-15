import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'
import type { AgentManifest } from '@quicksilver/kernel'
import { AgentCatalogFault } from './agent-catalog-contract.ts'
import type { AgentActor } from './agent-catalog-store.ts'

register('./route-test-loader.mjs', import.meta.url)
const { createAgentDraft, createAgentRollbackDraft, listAgentCatalog, listAgentDefinitions, publishAgentDefinition, reviewAgentDefinition, submitAgentDefinition } = await import('./agent-catalog-store.ts')

const originalPath = process.env.QUICKSILVER_AGENT_CATALOG_STORE_PATH
const originalTenant = process.env.QUICKSILVER_TENANT_ID
const roots: string[] = []
interface StoreFixture { path: string; tenantId: string }

after(() => {
  if (originalPath === undefined) delete process.env.QUICKSILVER_AGENT_CATALOG_STORE_PATH
  else process.env.QUICKSILVER_AGENT_CATALOG_STORE_PATH = originalPath
  if (originalTenant === undefined) delete process.env.QUICKSILVER_TENANT_ID
  else process.env.QUICKSILVER_TENANT_ID = originalTenant
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function use(store: StoreFixture): StoreFixture {
  process.env.QUICKSILVER_AGENT_CATALOG_STORE_PATH = store.path
  process.env.QUICKSILVER_TENANT_ID = store.tenantId
  return store
}

function setup(tenantId = 'tenant-a'): StoreFixture {
  const directory = mkdtempSync(join(tmpdir(), 'qs-agent-catalog-'))
  roots.push(directory)
  return use({ path: join(directory, 'agent-catalog.jsonl'), tenantId })
}

const manifest = (): AgentManifest => ({ id: 'nuera-quicksilver:compliance', version: 1, authority: 'propose', tasks: ['reasoning', 'evaluation'], maximumImpact: 'moderate', requiresEvaluation: true })
const actor = (id: string): AgentActor => ({ id, kind: 'human' })
const expectConflict = async (promise: Promise<unknown>) => assert.rejects(promise, (error: unknown) => error instanceof AgentCatalogFault && error.status === 409)

test('agent catalog persists isolated immutable versions through draft, independent review, and publication', async () => {
  const store = setup()
  const first = await createAgentDraft({ displayName: 'Compliance Agent', description: 'Reviews policy and compliance tasks.', manifest: manifest() }, actor('author-1'))
  assert.equal(first.version, 1)
  assert.equal(first.manifest.version, 1)
  assert.equal((await listAgentCatalog()).drafts.length, 1)
  assert.equal((await listAgentCatalog('unrelated-reader')).drafts.length, 0, 'the HTTP catalog only exposes a draft to its author')
  await submitAgentDefinition(first.agentId, first.version, actor('author-1'))
  await expectConflict(reviewAgentDefinition(first.agentId, first.version, actor('author-1'), 'Self review must fail.'))
  await assert.rejects(reviewAgentDefinition(first.agentId, first.version, actor('reviewer-1'), 'short'), (error: unknown) => error instanceof AgentCatalogFault && error.status === 400)
  await reviewAgentDefinition(first.agentId, first.version, actor('reviewer-1'), 'Manifest scopes match the approved task family.')
  await expectConflict(reviewAgentDefinition(first.agentId, first.version, actor('reviewer-2'), 'Second review is not allowed.'))
  await expectConflict(publishAgentDefinition(first.agentId, first.version, actor('reviewer-1')))
  await expectConflict(publishAgentDefinition(first.agentId, first.version, actor('author-1')))
  await publishAgentDefinition(first.agentId, first.version, actor('publisher-1'))

  const second = await createAgentDraft({ displayName: 'Compliance Agent', description: 'Reviews policy and compliance tasks with updated scope.', manifest: manifest() }, actor('author-2'))
  assert.equal(second.version, 2)
  assert.equal(second.manifest.version, 2, 'the server binds manifest version to the immutable stored version')
  await submitAgentDefinition(second.agentId, second.version, actor('author-2'))
  await reviewAgentDefinition(second.agentId, second.version, actor('reviewer-2'), 'The revised task scope remains evaluation-gated.')
  await publishAgentDefinition(second.agentId, second.version, actor('publisher-2'))

  const catalog = await listAgentCatalog()
  assert.equal(catalog.agents.find((item) => item.agentId === first.agentId)?.version, 2)
  assert.equal(catalog.drafts.length, 0)
  assert.equal(catalog.reviewQueue.length, 0)
  const versions = await listAgentDefinitions(first.agentId)
  assert.deepEqual(versions.versions.map((item) => [item.version, item.lifecycle]), [[2, 'published'], [1, 'archived']])
  assert.ok(versions.audit.some((item) => item.event === 'deprecated' && item.version === 1))
  assert.equal(versions.audit.length, 9)

  const rollback = await createAgentRollbackDraft(first.agentId, 1, actor('rollback-author'))
  assert.equal(rollback.version, 3)
  assert.equal(rollback.lifecycle, 'draft', 'rollback never directly activates an archived definition')
  assert.equal(rollback.manifest.version, 3, 'rollback copies policy but receives a new immutable version')
  assert.deepEqual(rollback.rollbackFrom, { version: 1, digest: versions.versions[1]!.digest })
  assert.ok((await listAgentCatalog('rollback-author')).drafts.some((item) => item.version === 3))
  await expectConflict(createAgentRollbackDraft(first.agentId, 3, actor('rollback-author-2')))
  await submitAgentDefinition(first.agentId, 3, actor('rollback-author'))
  await reviewAgentDefinition(first.agentId, 3, actor('rollback-reviewer'), 'Rollback restores the previously approved scope.')
  await publishAgentDefinition(first.agentId, 3, actor('rollback-publisher'))
  const restored = await listAgentDefinitions(first.agentId)
  assert.deepEqual(restored.versions.map((item) => [item.version, item.lifecycle]), [[3, 'published'], [2, 'archived'], [1, 'archived']])
  assert.ok(restored.audit.some((item) => item.event === 'rollback-draft-created' && item.detail?.includes('archived v1')))
  assert.equal(restored.audit.length, 14)

  try {
    use({ path: store.path, tenantId: 'tenant-b' })
    const isolated = await listAgentCatalog()
    assert.equal(isolated.drafts.length, 0)
    assert.equal(isolated.agents.some((item) => item.agentId === first.agentId), false)
  } finally {
    use(store)
  }
  assert.ok(readFileSync(store.path, 'utf8').trim().length > 0)
})

test('agent catalog fails closed when stored definition content no longer matches its digest', async () => {
  const store = setup()
  const draft = await createAgentDraft({ displayName: 'Compliance Agent', description: 'Reviews policy and compliance tasks.', manifest: manifest() }, actor('author'))
  const lines = readFileSync(store.path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
  const stored = lines.find((doc) => doc._type === 'agentDefinition')!
  stored.description = 'Modified outside the audited catalog.'
  writeFileSync(store.path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
  await assert.rejects(listAgentDefinitions(draft.agentId), (error: unknown) => error instanceof AgentCatalogFault && error.status === 409)
})

async function seedDrafts(count: number) {
  for (let n = 0; n < count; n++) {
    await createAgentDraft({ displayName: `Agent ${n}`, description: 'Reviews policy and compliance tasks.', manifest: { ...manifest(), id: `nuera-quicksilver:agent-${n}` } }, actor('author-1'))
  }
}

test('the catalog and a definition history report truncated only when a cap actually cut rows', async () => {
  setup()
  assert.equal((await listAgentCatalog()).truncated, false)

  setup()
  await seedDrafts(100)
  const atCap = await listAgentCatalog()
  assert.equal(atCap.drafts.length, 100)
  assert.equal(atCap.audit.length, 100)
  assert.equal(atCap.truncated, false, 'exactly 100 drafts and 100 audit events fit the caps')

  setup()
  await seedDrafts(101)
  const cut = await listAgentCatalog()
  assert.equal(cut.drafts.length, 100)
  assert.equal(cut.audit.length, 100)
  assert.equal(cut.truncated, true)
  assert.equal((await listAgentCatalog('someone-else')).truncated, true, 'the author filter does not hide that the cap cut rows')

  setup()
  const first = await createAgentDraft({ displayName: 'Compliance Agent', description: 'Reviews policy and compliance tasks.', manifest: manifest() }, actor('author-1'))
  assert.equal((await listAgentDefinitions(first.agentId)).truncated, false)
  for (let n = 0; n < 100; n++) await createAgentDraft({ displayName: 'Compliance Agent', description: 'Reviews policy and compliance tasks.', manifest: manifest() }, actor('author-1'))
  const history = await listAgentDefinitions(first.agentId)
  assert.equal(history.versions.length, 100)
  assert.equal(history.truncated, true, '101 versions exist and 100 are returned')
})
