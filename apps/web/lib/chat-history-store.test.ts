import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  appendChatTurn,
  CHAT_HISTORY_LIMIT,
  clearChatHistory,
  loadChatHistory,
  retainedChatTurns,
} from './chat-history-store.ts'

const root = mkdtempSync(join(tmpdir(), 'qs-chat-history-'))
after(() => rmSync(root, { recursive: true, force: true }))

const env = (tenantId = 'tenant-one') => ({ QUICKSILVER_CHAT_HISTORY_DIR: root, QUICKSILVER_TENANT_ID: tenantId })
const response = (answer: string) => ({ answer, links: [], confidence: 0.9 })

test('a turn is stored and read back with its response', async () => {
  const caller = { principalId: 'entity-ana' }
  await appendChatTurn(caller, 'What needs approval?', response('Two decisions.'), env())
  const turns = await loadChatHistory(caller, env())
  assert.equal(turns.length, 1)
  assert.equal(turns[0]?.question, 'What needs approval?')
  assert.equal(turns[0]?.response.answer, 'Two decisions.')
  assert.ok(!Number.isNaN(Date.parse(turns[0]?.at ?? '')))
})

test('only the newest twenty turns are kept', async () => {
  const caller = { principalId: 'entity-capped' }
  for (let index = 0; index < CHAT_HISTORY_LIMIT + 5; index++) {
    await appendChatTurn(caller, `Question ${index}`, response(`Answer ${index}`), env())
  }
  const turns = await loadChatHistory(caller, env())
  assert.equal(turns.length, CHAT_HISTORY_LIMIT)
  assert.equal(turns[0]?.question, 'Question 5')
  assert.equal(turns.at(-1)?.question, `Question ${CHAT_HISTORY_LIMIT + 4}`)
})

test('turns older than thirty days are dropped', () => {
  const now = new Date('2026-12-12T00:00:00.000Z')
  const fresh = { question: 'Fresh', response: response('yes'), at: '2026-12-11T00:00:00.000Z' }
  const stale = { question: 'Stale', response: response('no'), at: '2026-10-01T00:00:00.000Z' }
  assert.deepEqual(retainedChatTurns([stale, fresh], now), [fresh])
})

test('expired turns are deleted from the file, not only hidden by the read', async () => {
  const principalId = 'entity-expired'
  const path = join(root, 'tenant-one', `${createHash('sha256').update(principalId).digest('hex').slice(0, 32)}.json`)
  mkdirSync(join(root, 'tenant-one'), { recursive: true })
  const stale = { question: 'Old question', response: response('old'), at: '2026-01-01T00:00:00.000Z' }
  const fresh = { question: 'New question', response: response('new'), at: new Date().toISOString() }
  writeFileSync(path, JSON.stringify({ version: 1, turns: [stale, fresh] }))

  const turns = await loadChatHistory({ principalId }, env())
  assert.deepEqual(turns.map((turn) => turn.question), ['New question'])
  const stored = JSON.parse(readFileSync(path, 'utf8')) as { turns: Array<{ question: string }> }
  assert.deepEqual(stored.turns.map((turn) => turn.question), ['New question'])
})

test('history is scoped to one tenant and one principal', async () => {
  const ana = { principalId: 'entity-ana-shared' }
  const ben = { principalId: 'entity-ben-shared' }
  await appendChatTurn(ana, 'Ana only', response('for Ana'), env())
  assert.equal((await loadChatHistory(ben, env())).length, 0)
  assert.equal((await loadChatHistory(ana, env('tenant-two'))).length, 0)
  assert.equal((await loadChatHistory(ana, env())).length, 1)
})

test('a new conversation deletes only that principal history', async () => {
  const caller = { principalId: 'entity-clear' }
  await appendChatTurn(caller, 'Remember me', response('once'), env())
  await clearChatHistory(caller, env())
  assert.deepEqual(await loadChatHistory(caller, env()), [])
  await clearChatHistory(caller, env())
})

test('a malformed turn or a blank principal is refused', async () => {
  await assert.rejects(appendChatTurn({ principalId: '' }, 'Question', response('answer'), env()), /authenticated principal/)
  await assert.rejects(appendChatTurn({ principalId: 'entity-ana' }, 'x', response('answer'), env()), /2 to 2,000/)
  await assert.rejects(appendChatTurn({ principalId: 'entity-ana' }, 'Valid question', { answer: '' }, env()), /non-empty answer/)
  await assert.rejects(appendChatTurn({ principalId: 'entity-ana' }, 'Valid question', 'not an object', env()), /response object/)
})
