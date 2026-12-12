/**
 * The agent's context comes from the native tenant store.
 *
 * These cases prove:
 * - every section is returned in the fixed order, with the records that went in;
 * - a limit bounds one section and says it truncated;
 * - another tenant sees none of this tenant's records;
 * - an unknown type, an out-of-range limit, an extra argument and a blank
 *   principal are refused;
 * - the agent tool is read-only, logs the call, and records a failure.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import type { EvaluatorToolCall } from '@quicksilver/kernel'
import { CONTEXT_ORDER } from '@quicksilver/strapi-plugin-quicksilver/context/contextBuilder.ts'
import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

import { createNativeContextTools, nativeTenantContext, parseContextToolArgs } from './native-agent-context.ts'
import { openNativeDecisionDomain } from './native-decision-store.ts'

const root = mkdtempSync(join(tmpdir(), 'qs-native-context-'))
after(() => rmSync(root, { recursive: true, force: true }))

const caller = { principalId: 'entity-context' }

function envFor(tenantId = 'acme'): Record<string, string | undefined> {
  return { NODE_TEST_CONTEXT: '1', QUICKSILVER_TENANT_ID: tenantId, QUICKSILVER_NATIVE_DATA_DIR: root }
}

async function seed(): Promise<void> {
  const domain = openNativeDecisionDomain(caller, envFor())
  await domain.repository.put(domain.scope, { id: 'organization-acme', type: 'organization', fields: { name: 'Acme' } })
  await domain.repository.put(domain.scope, { id: 'policy-context', type: 'policy', fields: { name: 'Context policy', effect: 'allow', priority: 1, rules: { scope: 'context' } } })
  await domain.repository.put(domain.scope, { id: 'policy-context-2', type: 'policy', fields: { name: 'Second policy', effect: 'deny', priority: 2, rules: { scope: 'context' } } })
}

function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  return assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code).then(() => undefined)
}

test('the whole tenant context keeps its fixed order and names every record', async () => {
  await seed()
  const context = await nativeTenantContext(caller, {}, envFor())

  assert.equal(context.tenantId, 'acme')
  assert.deepEqual(context.sections.map((section) => section.type), [...CONTEXT_ORDER])
  const policy = context.sections.find((section) => section.type === 'policy')
  assert.deepEqual(policy?.records.map((record) => record.id).sort(), ['policy-context', 'policy-context-2'])
  assert.ok(context.provenance.some((entry) => entry.type === 'policy' && entry.id === 'policy-context'))
  assert.equal(context.truncated, false)
})

test('one section can be bounded, and the result says it truncated', async () => {
  await seed()
  const context = await nativeTenantContext(caller, { type: 'policy', limit: 1 }, envFor())

  assert.deepEqual(context.sections.map((section) => section.type), [...CONTEXT_ORDER])
  const policy = context.sections.find((section) => section.type === 'policy')
  assert.equal(policy?.records.length, 1)
  assert.equal(policy?.total, 2)
  assert.equal(policy?.truncated, true)
  assert.equal(context.truncated, true)
})

test('another tenant sees none of this tenant records', async () => {
  await seed()
  const context = await nativeTenantContext(caller, {}, envFor('other-tenant'))
  assert.equal(context.provenance.length, 0)
  assert.ok(context.sections.every((section) => section.total === 0))
})

test('an unknown type, an out-of-range limit and an extra argument are refused', async () => {
  await refuses(Promise.resolve().then(() => parseContextToolArgs({ type: 'secrets' })), 'invalid-input')
  await refuses(Promise.resolve().then(() => parseContextToolArgs({ limit: 101 })), 'invalid-input')
  await refuses(Promise.resolve().then(() => parseContextToolArgs({ limit: -1 })), 'invalid-input')
  await refuses(Promise.resolve().then(() => parseContextToolArgs({ tenantId: 'other' })), 'invalid-input')
  await refuses(Promise.resolve().then(() => parseContextToolArgs('policy')), 'invalid-input')
})

test('a blank principal is refused instead of reading a default tenant', async () => {
  await assert.rejects(nativeTenantContext({ principalId: '' }, {}, envFor()), /authenticated principal/)
})

test('the agent tool reads context and logs the call it made', async () => {
  await seed()
  const callLog: EvaluatorToolCall[] = []
  const tools = createNativeContextTools(caller, callLog, envFor()) as Record<string, {
    execute: (args: unknown) => Promise<{ provenance: Array<{ id: string }> }>
  }>

  const result = await tools.initial_context.execute({ type: 'policy' })
  assert.ok(result.provenance.some((entry) => entry.id === 'policy-context'))
  assert.deepEqual(callLog.map((call) => [call.name, call.succeeded, call.detail]), [['initial_context', true, 'policy']])
})

test('a refused tool call is logged as a failure and returns nothing', async () => {
  await seed()
  const callLog: EvaluatorToolCall[] = []
  const tools = createNativeContextTools(caller, callLog, envFor()) as Record<string, { execute: (args: unknown) => Promise<unknown> }>

  // The kernel refuses an argument outside the declared schema before any read.
  await refuses(tools.initial_context.execute({ type: 'secrets' }), 'unauthorized')
  assert.deepEqual(callLog.map((call) => [call.name, call.succeeded]), [['initial_context', false]])
})
