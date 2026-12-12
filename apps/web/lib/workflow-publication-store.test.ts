/**
 * The native (file-backed) default of the workflow publication store.
 *
 * These tests deliberately do not pass a Sanity client: they exercise the path a deployment uses when no
 * client is injected, with an explicit store path so the suite never touches a real data directory. They
 * also prove the fail-closed half — no configured path means a read or a write refuses instead of quietly
 * serving empty data or creating a stray file.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { register } from 'node:module'
import type { WorkflowGraph } from '@quicksilver/kernel'

register('./route-test-loader.mjs', import.meta.url)
const {
  WorkflowPublicationFault,
  createWorkflowDraft,
  getActivePublishedWorkflow,
  listRecentWorkflowExecutions,
  listWorkflowExecutions,
  listWorkflowPublications,
  publishWorkflow,
  recordWorkflowExecution,
  resolveWorkflowPublicationStorePath,
  reviewWorkflow,
  rollbackWorkflow,
  submitWorkflowForReview,
} = await import('./workflow-publication-store.ts')

const ENV_KEYS = ['NODE_TEST_CONTEXT', 'QUICKSILVER_TENANT_ID', 'QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH', 'QUICKSILVER_DATA_DIR'] as const

/** Set the native store environment for one test and return a restore function. */
function useNativeStore(path?: string): () => void {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  process.env.NODE_TEST_CONTEXT = '1'
  process.env.QUICKSILVER_TENANT_ID = 'tenant-native'
  delete process.env.QUICKSILVER_DATA_DIR
  if (path) process.env.QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH = path
  else delete process.env.QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH
  return () => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const graph = (version: number, doneLabel = 'Done'): WorkflowGraph => ({
  schemaVersion: 1,
  id: 'native-wf',
  version,
  entryNodeId: 'start',
  nodes: [{ id: 'start', kind: 'trigger', label: 'Start' }, { id: 'done', kind: 'output', label: doneLabel }],
  edges: [{ id: 'e1', from: 'start', to: 'done' }],
})

const alice = { id: 'alice', kind: 'human' as const }
const bob = { id: 'bob', kind: 'human' as const }
const carol = { id: 'carol', kind: 'human' as const }
const execution = (runId: string, completedAt: number) => ({
  runId,
  workflowId: 'native-wf',
  version: 1,
  digest: 'digest-1',
  requestedBy: 'alice',
  status: 'succeeded' as const,
  startedAt: completedAt - 1,
  completedAt,
  durationMs: 1,
  evaluationCount: 0,
})

test('native store carries a workflow from draft through independent review, publication and rollback', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qs-wp-native-'))
  const path = join(directory, 'store.jsonl')
  const restore = useNativeStore(path)
  try {
    const draft = await createWorkflowDraft(graph(1), alice)
    assert.equal(draft.version, 1)
    assert.equal(draft.status, 'draft')

    const initial = await listWorkflowPublications('native-wf')
    assert.deepEqual(initial.versions.map((version) => version.version), [1])
    assert.equal(initial.audit[0]?.event, 'draft-created')

    await assert.rejects(createWorkflowDraft(graph(1), alice), (error: unknown) => error instanceof WorkflowPublicationFault && error.status === 409)

    await submitWorkflowForReview('native-wf', 1, alice)
    await reviewWorkflow('native-wf', 1, bob, 'Independent review for the native store test.')
    const published = await publishWorkflow('native-wf', 1, carol)
    assert.equal(published.status, 'published')
    assert.equal((await getActivePublishedWorkflow('native-wf')).version, 1)

    await createWorkflowDraft(graph(2, 'Done v2'), alice)
    await submitWorkflowForReview('native-wf', 2, alice)
    await reviewWorkflow('native-wf', 2, bob, 'Independent review for the native store test.')
    await publishWorkflow('native-wf', 2, carol)

    const history = await listWorkflowPublications('native-wf')
    assert.deepEqual(history.versions.map((version) => version.version), [2, 1])
    assert.ok(history.audit.some((entry) => entry.event === 'deprecated' && entry.version === 1))

    const rolledBack = await rollbackWorkflow('native-wf', 1, carol)
    assert.equal(rolledBack.version, 1)
    assert.equal(rolledBack.rollbackOfVersion, 1)
    assert.equal((await getActivePublishedWorkflow('native-wf')).version, 1)

    const final = await listWorkflowPublications('native-wf')
    assert.equal(final.versions.find((version) => version.version === 1)?.status, 'published')
    assert.equal(final.versions.find((version) => version.version === 2)?.status, 'deprecated')
    assert.ok(final.audit.some((entry) => entry.event === 'rolled-back' && entry.version === 1))
    assert.match(readFileSync(path, 'utf8'), /"event":"rolled-back"/)
  } finally {
    restore()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('native store records executions idempotently and reports truncation against the requested limit', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'qs-wp-native-'))
  const path = join(directory, 'store.jsonl')
  const restore = useNativeStore(path)
  try {
    const base = Date.now()
    await recordWorkflowExecution(execution('run-1', base - 3000))
    await recordWorkflowExecution(execution('run-2', base - 2000))
    await recordWorkflowExecution(execution('run-3', base - 1000))
    await recordWorkflowExecution(execution('run-3', base - 1000))

    const cut = await listWorkflowExecutions('native-wf', 2)
    assert.equal(cut.executions.length, 2)
    assert.equal(cut.truncated, true)
    assert.deepEqual(cut.executions.map((row) => row.runId), ['run-3', 'run-2'])

    const exact = await listWorkflowExecutions('native-wf', 3)
    assert.equal(exact.executions.length, 3)
    assert.equal(exact.truncated, false)

    const recent = await listRecentWorkflowExecutions(2)
    assert.deepEqual(recent.map((row) => row.runId), ['run-3', 'run-2'])
    assert.equal((await listRecentWorkflowExecutions(10)).length, 3, 'recording the same run twice did not duplicate it')
  } finally {
    restore()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('native store fails closed when no store path or data directory is configured', async () => {
  const restore = useNativeStore(undefined)
  try {
    assert.match(resolveWorkflowPublicationStorePath({}), /quicksilver-web-workflow-publications|workflow-publications\.jsonl$/)

    // In a test process without an explicit path the resolver falls back to a tmpdir file. A missing one
    // must refuse rather than report an empty store or create it on write.
    rmSync(join(tmpdir(), `quicksilver-web-workflow-publications-${process.pid}.jsonl`), { force: true })
    await assert.rejects(listRecentWorkflowExecutions(), /not configured/)
    await assert.rejects(recordWorkflowExecution(execution('run-unconfigured', Date.now())), /not configured/)
  } finally {
    restore()
  }
})
