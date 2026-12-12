/**
 * Merge stored chat history with messages already on screen.
 *
 * The history read is asynchronous, so a person can send a question before it
 * arrives. The live messages win their place at the end; stored turns go before
 * them. Only an exact stored copy of a live question and answer is dropped, so a
 * reload does not show the same exchange twice.
 */
export interface ChatHistoryMessage {
  id: string
  question: string
  response?: { answer: string } | undefined
}

export function mergeChatHistory<T extends ChatHistoryMessage>(history: readonly T[], current: readonly T[]): T[] {
  if (current.length === 0) return [...history]
  const answered = new Set(
    current
      .filter((message): message is T & { response: { answer: string } } => message.response !== undefined)
      .map((message) => `${message.question}\u0000${message.response.answer}`),
  )
  return [...history.filter((turn) => !answered.has(`${turn.question}\u0000${turn.response?.answer ?? ''}`)), ...current]
}
