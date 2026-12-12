/**
 * Where a model-backed run gets its context tools.
 *
 * A caller that supplies tools (the console's native tenant context) must not
 * need a Context MCP endpoint; a caller that supplies none still fails closed
 * when the endpoint is missing, instead of running with no company context.
 */
import assert from 'node:assert/strict'
import { after, test } from 'node:test'

import type { EvaluatorToolCall } from '@quicksilver/kernel'

import { resolveContextTools } from './mcp.ts'

const saved = { url: process.env.SANITY_CONTEXT_MCP_URL, token: process.env.SANITY_CONTEXT_TOKEN, kb: process.env.SANITY_CONTEXT_KB_MCP_URL }
after(() => {
  for (const [name, value] of [['SANITY_CONTEXT_MCP_URL', saved.url], ['SANITY_CONTEXT_TOKEN', saved.token], ['SANITY_CONTEXT_KB_MCP_URL', saved.kb]] as const) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
})

function clearContextEnv(): void {
  delete process.env.SANITY_CONTEXT_MCP_URL
  delete process.env.SANITY_CONTEXT_TOKEN
  delete process.env.SANITY_CONTEXT_KB_MCP_URL
}

test('supplied tools are used without reading a Context MCP endpoint', async () => {
  clearContextEnv()
  const callLog: EvaluatorToolCall[] = []
  const resolved = await resolveContextTools((log) => {
    log.push({ name: 'initial_context', succeeded: true, durationMs: 1 })
    return { initial_context: { description: 'native tenant context' } }
  }, callLog)

  assert.deepEqual(Object.keys(resolved.tools), ['initial_context'])
  assert.deepEqual(resolved.clients, [])
  assert.deepEqual(callLog.map((call) => call.name), ['initial_context'])
})

test('without supplied tools, a missing endpoint refuses instead of running ungrounded', async () => {
  clearContextEnv()
  await assert.rejects(resolveContextTools(undefined, []), /SANITY_CONTEXT_MCP_URL/)
})
