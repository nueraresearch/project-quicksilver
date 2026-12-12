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
} from './chat-history-store.ts'

const root = mkdtempSync(join(tmpdir(), 'qs-chat-history-'))
after(() => rmSync(root, { recursive: true, force: true }))

const env = (tenantId = 'tenant-one') => ({ QUICKSILVER_CHAT_HISTORY_DIR: root, QUICKSILVER_TENANT_ID: tenantId })
const response = (answer: string) => ({ answer, links: [], confidence: 0.9 })
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString()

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

test('expired turns are deleted from the file, and the rest stay oldest first', async () => {
  const principalId = 'entity-expired'
  const path = join(root, 'tenant-one', `${createHash('sha256').update(principalId).digest('hex').slice(0, 32)}.json`)
  mkdirSync(join(root, 'tenant-one'), { recursive: true })
  // Stored newest first, with one turn past the thirty-day retention.
  writeFileSync(path, JSON.stringify({
    version: 1,
    turns: [
      { question: 'Two days ago', response: response('two'), at: daysAgo(2) },
      { question: 'Forty days ago', response: response('old'), at: daysAgo(40) },
      { question: 'Ten days ago', response: response('ten'), at: daysAgo(10) },
    ],
  }))

  const turns = await loadChatHistory({ principalId }, env())
  assert.deepEqual(turns.map((turn) => turn.question), ['Ten days ago', 'Two days ago'])
  const stored = JSON.parse(readFileSync(path, 'utf8')) as { turns: Array<{ question: string }> }
  assert.deepEqual(stored.turns.map((turn) => turn.question), ['Ten days ago', 'Two days ago'])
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
