import assert from 'node:assert/strict'
import test from 'node:test'

import { mergeChatHistory, type ChatHistoryMessage } from './chat-history-merge.ts'

const message = (id: string, question: string, answer?: string): ChatHistoryMessage => ({
  id,
  question,
  ...(answer === undefined ? {} : { response: { answer } }),
})

test('history is returned unchanged when nothing was sent while it loaded', () => {
  const history = [message('h1', 'Old question', 'Old answer')]
  assert.deepEqual(mergeChatHistory(history, []), history)
})

test('a question sent before history arrives stays after the stored turns', () => {
  const history = [message('h1', 'Old question', 'Old answer')]
  const live = message('live', 'Just asked', 'Just answered')
  assert.deepEqual(mergeChatHistory(history, [live]), [...history, live])
})

test('an exact stored copy of a live message is not shown twice', () => {
  const history = [message('h1', 'Same question', 'Same answer')]
  const live = message('live', 'Same question', 'Same answer')
  assert.deepEqual(mergeChatHistory(history, [live]), [live])
})

test('the same question with a different answer is kept', () => {
  const history = [message('h1', 'Same question', 'Older answer')]
  const live = message('live', 'Same question', 'Newer answer')
  assert.deepEqual(mergeChatHistory(history, [live]), [...history, live])
})
