import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { EvaluationEntry } from './handlers.ts'
import {
  createNativeEvaluationSink,
  persistHostEvaluations,
  resolveEvaluationStorePath,
} from './evaluation-store.ts'

const entry: EvaluationEntry = {
  runId: 'run-1',
  nodeId: 'step-1',
  agentId: 'nq-query',
  modelId: 'test-model',
  subject: 'What changed?',
  requestedBy: 'entity-operator',
  evaluation: {
    reasoningScore: 0.9,
    hallucinationRisk: 'low',
    brittleness: 'low',
    safetyDecision: 'ALLOW',
    issues: [],
    corrections: [],
  } as unknown as EvaluationEntry['evaluation'],
}

test('host evaluation persistence: empty writes succeed without opening a writer', async () => {
  let called = false
  const result = await persistHostEvaluations([], async () => { called = true })
  assert.deepEqual(result, { persisted: true, ids: [] })
  assert.equal(called, false)
})

test('host evaluation persistence: writes native evaluationRecord JSONL without private reasoning', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qs-host-eval-'))
  try {
    const path = join(dir, 'evaluations.jsonl')
    const sink = createNativeEvaluationSink(path)
    const first = await sink([entry])
    assert.equal(first.persisted, true)
    assert.equal(first.ids.length, 1)
    const second = await sink([entry])
    assert.equal(second.persisted, true)
    assert.notEqual(second.ids[0], first.ids[0], 'append-only: repeated writes get new ids')
    const rows = (await readFile(path, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.equal(rows.length, 2)
    assert.equal(rows[0]?._type, 'evaluationRecord')
    assert.equal(rows[0]?._id, first.ids[0])
    assert.equal(rows[0]?.source, 'workflow-run')
    assert.equal(rows[0]?.runId, 'run-1')
    assert.equal('chainOfThought' in (rows[0] ?? {}), false)
    assert.equal('reasoningTrace' in (rows[0] ?? {}), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host evaluation persistence: failed audit writes are explicit and return no false ids', async () => {
  const warnings: unknown[] = []
  const result = await persistHostEvaluations([entry], async () => { throw new Error('store offline') }, (_message, error) => warnings.push(error))
  assert.deepEqual(result, { persisted: false, ids: [], error: 'The evaluation could not be saved to the audit store.' })
  assert.equal((warnings[0] as Error).message, 'store offline')
})

test('host evaluation store path uses the explicit path, then the host data directory', () => {
  assert.equal(resolveEvaluationStorePath('/tmp/data', { QUICKSILVER_EVALUATION_STORE_PATH: '/tmp/eval.jsonl' }), '/tmp/eval.jsonl')
  assert.equal(resolveEvaluationStorePath('/tmp/data', {}), join('/tmp/data', 'evaluations.jsonl'))
  assert.equal(resolveEvaluationStorePath(undefined, {}), undefined)
})
