/**
 * GET /api/operator/queue — the operator's unified attention surface.
 *
 * Assembles four buckets from native Quicksilver records:
 *   needsDecision  — decisions awaiting approval, proposed, or rollback-proposed
 *   needsAction    — i-owe commitments due soonest first
 *   waitingOnOthers — they-owe commitments past their checkBackAt date
 *   upcoming       — commitments and scheduled items due within the next 7 days
 *
 * Pure read. No state changes. Needs decision:read permission. A source that
 * cannot be reached is a refusal, never a quiet empty queue.
 */

import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { operatorReads, operatorRefusal } from '@/lib/operator-reads'

export const dynamic = 'force-dynamic'

/**
 * GET /api/operator/queue
 *
 * Returns { observedAt, buckets: { needsDecision[], needsAction[], waitingOnOthers[], upcoming[] }, counts }
 */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'decisions')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })

  const source = operatorReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    return NextResponse.json(await source.reads.queue(), { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[operator/queue] failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = operatorRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
