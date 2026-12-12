import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { register } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { digestToken } from '../../../packages/kernel/src/identity/tokens.ts'
import { setAuthorizationAuditAppender } from './authorization-audit-store.ts'
import type { AssistantOutput } from '@quicksilver/agent'

register('./route-test-loader.mjs', import.meta.url)
setAuthorizationAuditAppender(async () => 'chat-history-route-test')

const { GET, POST } = await import('../app/api/chat/route.ts')

const root = mkdtempSync(join(tmpdir(), 'qs-chat-route-'))
after(() => rmSync(root, { recursive: true, force: true }))

const token = (name: string) => `${name}-${'r'.repeat(40)}`
const TOKENS = { ana: token('chat-ana'), ben: token('chat-ben') }
const PRINCIPALS = JSON.stringify([
  { id: 'entity-chat-ana', kind: 'human', tenantId: 'acme', roles: ['viewer'], tokenDigest: digestToken(TOKENS.ana) },
  { id: 'entity-chat-ben', kind: 'human', tenantId: 'acme', roles: ['viewer'], tokenDigest: digestToken(TOKENS.ben) },
])

process.env.QUICKSILVER_PRINCIPALS = PRINCIPALS
process.env.QUICKSILVER_TENANT_ID = 'acme'
process.env.QUICKSILVER_CHAT_HISTORY_DIR = root
// A developer `.env` with a small limit must not turn this run into a 429.
delete process.env.QUICKSILVER_WEB_RATE_LIMIT_MODEL
delete process.env.QUICKSILVER_WEB_RATE_LIMIT_WRITE

const answer = async (): Promise<AssistantOutput> => ({
  answer: 'Policy 17 needs a human approval.',
  links: [],
  showAttention: false,
  confidence: 0.9,
  offers: [],
  toolCalls: [],
  modelId: 'test-model',
  usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
})

const request = (method: 'GET' | 'POST', bearer: string, body?: unknown) =>
  new Request('http://localhost:3000/api/chat', {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

const turnsOf = async (response: Response) =>
  ((await response.json()) as { turns: Array<{ question: string; response: { answer: string } }> }).turns

test('POST /api/chat stores the turn for that principal and GET does not show it to another', async () => {
  const posted = await POST(request('POST', TOKENS.ana, { message: 'Which policy applies?' }), undefined, { ask: answer })
  assert.equal(posted.status, 200)
  assert.equal(((await posted.json()) as { answer: string }).answer, 'Policy 17 needs a human approval.')

  const mine = await GET(request('GET', TOKENS.ana))
  assert.equal(mine.status, 200)
  const turns = await turnsOf(mine)
  assert.deepEqual(turns.map((turn) => turn.question), ['Which policy applies?'])
  assert.equal(turns[0]?.response.answer, 'Policy 17 needs a human approval.')

  const other = await GET(request('GET', TOKENS.ben))
  assert.equal(other.status, 200)
  assert.deepEqual(await turnsOf(other), [])
})
