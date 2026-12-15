/**
 * Capped list routes say when the cap actually cut the result: `truncated` is true only when at least one
 * more row exists beyond the cap, which the stores learn by fetching one extra row, never by guessing.
 */
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'

register('./route-test-loader.mjs', import.meta.url)
const { capRows } = await import('./list-bounds.ts')
const { ENTITY_DIRECTORY_LIMIT } = await import('./company-model.ts')
const { listEntityDirectory } = await import('../../../quicksilver/engine/entityDirectory.ts')
const { MemoryStore, TenantRepository } = await import('../../../quicksilver/repository/index.ts')
const { listWorkflowExecutions, listWorkflowPublications } = await import('./workflow-publication-store.ts')

const originalPath = process.env.QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH
const originalTenant = process.env.QUICKSILVER_TENANT_ID
const roots: string[] = []

after(() => {
  if (originalPath === undefined) delete process.env.QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH
  else process.env.QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH = originalPath
  if (originalTenant === undefined) delete process.env.QUICKSILVER_TENANT_ID
  else process.env.QUICKSILVER_TENANT_ID = originalTenant
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function useStore(rows: Record<string, unknown>[], tenantId = 'tenant-truncation'): void {
  const directory = mkdtempSync(join(tmpdir(), 'qs-workflow-truncation-'))
  roots.push(directory)
  const path = join(directory, 'workflow-publications.jsonl')
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : ''))
  process.env.QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH = path
  process.env.QUICKSILVER_TENANT_ID = tenantId
}

test('capRows is truncated only when a row exists beyond the cap', () => {
  assert.deepEqual(capRows([1, 2, 3], 3), { rows: [1, 2, 3], truncated: false })
  assert.deepEqual(capRows([1, 2, 3, 4], 3), { rows: [1, 2, 3], truncated: true })
  assert.deepEqual(capRows([], 3), { rows: [], truncated: false })
})

test('the native company directory reports truncated:false at exactly the cap and true one row past it', async () => {
  const repository = new TenantRepository(new MemoryStore())
  const scope = { tenantId: 'tenant-truncation', principalId: 'entity-seed' }
  for (let n = 0; n <= ENTITY_DIRECTORY_LIMIT; n++) {
    await repository.put(scope, { id: `entity-${n}`, type: 'entity', fields: { name: `Entity ${n}`, kind: 'human', capabilities: [] } })
  }

  const over = await listEntityDirectory(repository, scope, ENTITY_DIRECTORY_LIMIT)
  assert.equal(over.entities.length, ENTITY_DIRECTORY_LIMIT)
  assert.equal(over.total, ENTITY_DIRECTORY_LIMIT + 1)
  assert.equal(over.truncated, true)

  const exact = await listEntityDirectory(repository, scope, ENTITY_DIRECTORY_LIMIT + 1)
  assert.equal(exact.entities.length, ENTITY_DIRECTORY_LIMIT + 1)
  assert.equal(exact.truncated, false)
})

const executionRow = (n: number, tenantId = 'tenant-truncation') => ({
  _id: `workflow-execution-${tenantId}-run-${n}`,
  _rev: 'r1',
  _type: 'workflowExecution',
  tenantId,
  runId: `run-${n}`,
  workflowId: 'w1',
  version: 1,
  digest: 'd',
  requestedBy: 'entity-ana',
  status: 'completed',
  startedAt: '2026-01-01T00:00:00.000Z',
  completedAt: '2026-01-01T00:00:01.000Z',
  durationMs: 1000,
  evaluationCount: 0,
})

test('workflow executions report truncated against the requested limit', async () => {
  const pool = Array.from({ length: 11 }, (_, n) => executionRow(n))
  useStore(pool)
  const cut = await listWorkflowExecutions('w1', 10)
  assert.equal(cut.executions.length, 10)
  assert.equal(cut.truncated, true)

  const exact = await listWorkflowExecutions('w1', 11)
  assert.equal(exact.executions.length, 11)
  assert.equal(exact.truncated, false)

  useStore([])
  const none = await listWorkflowExecutions('w1', 25)
  assert.deepEqual(none, { executions: [], truncated: false })
})

const auditRow = (n: number, tenantId = 'tenant-truncation') => ({
  _id: `workflow-publication-audit-${tenantId}-${n}`,
  _type: 'workflowPublicationAudit',
  tenantId,
  event: 'reviewed',
  graphId: 'w1',
  version: n + 1,
  actorId: 'entity-ana',
  at: `2026-01-01T00:00:${String(n % 60).padStart(2, '0')}.000Z`,
  graphDigest: 'd',
})

test('workflow publications report truncated when the audit trail passes its 100-event cap', async () => {
  const at = (count: number) => Array.from({ length: count }, (_, n) => auditRow(n))
  useStore(at(100))
  const exact = await listWorkflowPublications('w1')
  assert.equal(exact.audit.length, 100)
  assert.equal(exact.truncated, false)

  useStore(at(101))
  const over = await listWorkflowPublications('w1')
  assert.equal(over.audit.length, 100)
  assert.equal(over.truncated, true)
})

test('the pages that render a capped list say so when the server reports truncation', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const entities = read('../app/entities/page.tsx')
  assert.match(entities, /truncated/)
  assert.match(entities, /Showing the first \{entities\.length\} of \{total\} records; more exist/)
  const workflows = read('../app/workflows/page.tsx')
  assert.match(workflows, /publication\.truncated &&[^\n]*more exist/)
  assert.match(workflows, /executionsTruncated &&[^\n]*more exist/)
  const agents = read('../app/agents/page.tsx')
  assert.match(agents, /catalog\.truncated &&[^\n]*more exist/)
  assert.match(agents, /historyTruncated\[agent\.agentId\]/)
})
