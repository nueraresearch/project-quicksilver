/**
 * POST /api/chat — the chat assistant. It answers questions about the app and the company by
 * reading, as the person asking: every tool it uses is one of the app's own read routes, run with
 * that person's credentials (lib/chat-app-fetch.ts). It cannot approve, execute or change anything.
 *
 * Request body: { message: string, history?: [{ question, answer }], page?: string }   (the last six turns are used)
 * Response:     { answer, links[], confidence, audit, telemetry, nqc }
 *
 * GET /api/chat returns the signed-in person's native conversation; DELETE clears it. History is
 * tenant- and principal-scoped, keeps the newest 20 turns for 30 days, and never comes from the
 * browser as the only copy.
 */

import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { safeErrorName } from '@/lib/safe-log'
import { APP_TOOL_NAMES, askAssistant, buildAppTools, describeSources, estimateModelCostUsd } from '@quicksilver/agent'
import { evaluateNqcRequest } from '@quicksilver/kernel'
import { appFetchFor } from '@/lib/chat-app-fetch'
import { PAGE_HINT } from '@/lib/chat-request'
import { persistEvaluations } from '@/lib/evaluation-store'
import { guardWebRoute } from '@/lib/route-guard'
import { modelProviderRefusal } from '@/lib/model-capability'
import { apiErrorBody, errorCode } from '@/lib/api-errors'
import { persistTraceSpans } from '@/lib/telemetry-store'
import type { TraceSpanInput } from '@/lib/telemetry'
import { appendChatTurn, clearChatHistory, loadChatHistory } from '@/lib/chat-history-store'
import { createNativeContextTools } from '@/lib/native-agent-context'
import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

export const dynamic = 'force-dynamic'

const NO_STORE = { 'cache-control': 'no-store' }

/** A native store refusal as the route's JSON response. */
function historyRefusal(error: unknown): NextResponse {
  if (error instanceof QuicksilverRefusal) {
    const status = error.code === 'invalid-input' ? 400 : error.code === 'payload-too-large' ? 413 : error.code === 'unauthorized' ? 403 : 503
    return NextResponse.json({ error: error.message, code: error.code }, { status, headers: NO_STORE })
  }
  console.error('[/api/chat] history', safeErrorName(error))
  return NextResponse.json({ error: 'The native chat history store could not complete the request.', code: 'unavailable' }, { status: 503, headers: NO_STORE })
}

/** The signed-in person's stored conversation, oldest first. */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'chat/history')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })
  try {
    return NextResponse.json({ turns: await loadChatHistory({ principalId: caller.principalId, tenantId: caller.tenantId }), source: 'native' }, { headers: NO_STORE })
  } catch (error) {
    return historyRefusal(error)
  }
}

/** Start a new conversation: delete the principal's stored turns. */
export async function DELETE(request: Request) {
  const caller = await guardWebRoute(request, 'chat/history')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })
  try {
    await clearChatHistory({ principalId: caller.principalId, tenantId: caller.tenantId })
    return NextResponse.json({ turns: [], source: 'native' }, { headers: NO_STORE })
  } catch (error) {
    return historyRefusal(error)
  }
}

export async function POST(
  req: Request,
  _context?: unknown,
  // A seam for the route test: the model is the one dependency this test cannot
  // supply, and passing it here keeps the production call path unchanged.
  dependencies: { ask?: typeof askAssistant } = {},
) {
  const requester = await guardWebRoute(req, 'chat')
  if (!requester.ok) return NextResponse.json(requester.body, { status: requester.status, headers: requester.headers })

  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json(apiErrorBody('Invalid JSON body', 400), { status: 400 }) }
  const { message, history, page } = (body ?? {}) as { message?: unknown; history?: unknown; page?: unknown }
  if (typeof message !== 'string' || message.trim().length < 2 || message.length > 2_000) {
    return NextResponse.json(apiErrorBody('message must be a string of 2 to 2,000 characters.', 400), { status: 400 })
  }
  if (!dependencies.ask) {
    const noModel = modelProviderRefusal()
    if (noModel) return noModel
  }
  const turns = Array.isArray(history)
    ? history.slice(-6).filter((t): t is { question: string; answer: string } => !!t && typeof t === 'object' && typeof (t as { question?: unknown }).question === 'string' && typeof (t as { answer?: unknown }).answer === 'string')
    : []

  const traceId = randomUUID()
  const requestSpanId = randomUUID()
  const startedAt = Date.now()
  try {
    const fetchApp = appFetchFor(req)
    const ask = dependencies.ask ?? askAssistant
    const result = await ask(message, {
      history: turns,
      buildAppTools: (callLog) => buildAppTools(fetchApp, callLog),
      // Company grounding is the caller's native tenant context, not Sanity Context MCP.
      buildContextTools: (callLog) => createNativeContextTools({ principalId: requester.principalId }, callLog),
      signal: req.signal,
      ...(typeof page === 'string' && PAGE_HINT.test(page) && page.length <= 200 ? { page } : {}),
    })
    const modelSpanId = randomUUID()
    const governance = evaluateNqcRequest({
      agentId: 'nuera-quicksilver:assistant',
      taskType: 'reasoning',
      modelId: result.modelId,
      agentOutput: JSON.stringify({ answer: result.answer, links: result.links }),
      context: result.toolCalls.map((call) => call.name),
      // The detail of a call is for the person reading the answer; it never goes into the evaluation record.
      toolCalls: result.toolCalls.map(({ detail: _detail, ...call }) => call),
      impactLevel: 'low',
    })
    const audit = await persistEvaluations([{
      source: 'query', agentId: 'nuera-quicksilver:assistant', taskType: 'reasoning', modelId: result.modelId,
      subject: message, requestedBy: requester.principalId, evaluation: governance,
    }])
    const completedAt = Date.now()
    const spans: TraceSpanInput[] = [
      { traceId, spanId: requestSpanId, source: 'query', kind: 'request', name: 'chat.request', status: governance.safetyDecision === 'ALLOW' ? 'ok' : 'blocked', startedAt, durationMs: completedAt - startedAt, requestedBy: requester.principalId, agentId: 'nuera-quicksilver:assistant' },
      { traceId, spanId: modelSpanId, parentSpanId: requestSpanId, source: 'query', kind: 'model', name: 'chat.model', status: 'ok', startedAt, durationMs: completedAt - startedAt, requestedBy: requester.principalId, agentId: 'nuera-quicksilver:assistant', modelId: result.modelId, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, totalTokens: result.usage.totalTokens, estimatedCostUsd: estimateModelCostUsd(result.modelId, result.usage.totalTokens) },
      ...result.toolCalls.map((call): TraceSpanInput => ({ traceId, parentSpanId: modelSpanId, source: 'query', kind: 'tool', name: APP_TOOL_NAMES.includes(call.name) ? 'chat.app-tool' : 'chat.tool', status: call.succeeded ? 'ok' : 'error', startedAt: Math.max(startedAt, completedAt - (call.durationMs ?? 0)), durationMs: call.durationMs ?? 0, requestedBy: requester.principalId, agentId: 'nuera-quicksilver:assistant', toolName: call.name, toolSucceeded: call.succeeded })),
      { traceId, parentSpanId: requestSpanId, source: 'query', kind: 'evaluation', name: 'nqc.evaluation', status: governance.safetyDecision === 'ALLOW' ? 'ok' : 'blocked', startedAt: completedAt, durationMs: 0, requestedBy: requester.principalId, agentId: 'nuera-quicksilver:assistant', modelId: result.modelId, safetyDecision: governance.safetyDecision },
    ]
    const telemetry = await persistTraceSpans(spans)
    const payload = {
      answer: result.answer,
      links: result.links,
      showAttention: result.showAttention,
      offers: result.offers,
      confidence: result.confidence,
      toolsUsed: [...new Set(result.toolCalls.map((call) => call.name))],
      sources: describeSources(result.toolCalls, APP_TOOL_NAMES),
      audit: { persisted: audit.persisted, evaluationRecordIds: audit.ids, ...(audit.error ? { error: audit.error } : {}) },
      telemetry: { traceId, persisted: telemetry.persisted },
      nqc: { reasoningScore: governance.reasoningScore, hallucinationRisk: governance.hallucinationRisk, brittleness: governance.brittleness, issues: governance.issues, corrections: governance.corrections, safetyDecision: governance.safetyDecision },
    }
    // History is a record of the answer, not part of the answer: a failed write
    // must not turn a good answer into an error.
    try {
      await appendChatTurn({ principalId: requester.principalId }, message, payload)
    } catch (error) {
      console.error('[/api/chat] history append', safeErrorName(error))
    }
    return NextResponse.json(payload)
  } catch (err) {
    console.error('[/api/chat]', safeErrorName(err))
    const telemetry = await persistTraceSpans([{ traceId, spanId: requestSpanId, source: 'query', kind: 'request', name: 'chat.request', status: 'error', startedAt, durationMs: Date.now() - startedAt, requestedBy: requester.principalId }])
    return NextResponse.json({ error: 'Chat failed', code: errorCode(500), detail: safeErrorName(err), telemetry: { traceId, persisted: telemetry.persisted } }, { status: 500 })
  }
}
