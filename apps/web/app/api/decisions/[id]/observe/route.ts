/**
 * POST /api/decisions/[id]/observe — Day 12 closed-loop: observe + diagnose.
 *
 * Reads the newest native metric and the decision's own evidence, compares the
 * metric to its baseline, and records the observation on the native decision.
 * The status does not change; a deviation is its own audit event, and it is the
 * fact a rollback requires.
 *
 * The body is optional: `{ note?, deviation? }`. Without a stored metric and
 * without an explicit deviation there is nothing to record, and the reply says
 * so, exactly as the metric-less Sanity path did.
 *
 * Observation is served by the native store. The Sanity decision source has no
 * adapter for it: the route refuses instead of writing to a different store.
 */

import { NextResponse } from 'next/server'
import { errorCode } from '@/lib/api-errors'
import { authorizeDecisionRoute } from '@/lib/nqc-approval'
import { takeWebRateLimit } from '@/lib/route-guard'
import { decisionStorageSource, observeNativeDecision, openNativeDecisionDomain } from '@/lib/native-decision-store'
import { nativeDecisionRefusal } from '@/lib/native-decision-http'

export const runtime = 'nodejs'

function isBody(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params
  if (!id) return NextResponse.json({ error: 'Missing decision id', code: 'invalid-request' }, { status: 400 })

  // A valid principal with decision:read or decision:propose, before any read or write.
  const caller = await authorizeDecisionRoute(req, 'observe')
  if (!caller.ok) return NextResponse.json({ error: caller.reason, code: errorCode(caller.status) }, { status: caller.status })
  const limited = takeWebRateLimit('write', caller.principalId)
  if (limited) return NextResponse.json(limited.body, { status: limited.status, headers: limited.headers })

  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    // The body is optional.
  }
  if (!isBody(body)) {
    return NextResponse.json({ error: 'The observation body must be an object.', code: 'invalid-request' }, { status: 400 })
  }
  if (body.note !== undefined && (typeof body.note !== 'string' || body.note.trim() === '')) {
    return NextResponse.json({ error: 'note must be non-empty text when given.', code: 'invalid-request' }, { status: 400 })
  }
  if (body.deviation !== undefined && typeof body.deviation !== 'boolean') {
    return NextResponse.json({ error: 'deviation must be a boolean when given.', code: 'invalid-request' }, { status: 400 })
  }

  if (decisionStorageSource() !== 'native') {
    return NextResponse.json(
      { error: 'Observation is served by the native decision store; the Sanity decision source has no observe adapter.', code: 'conflict' },
      { status: 501, headers: { 'cache-control': 'no-store' } },
    )
  }

  const domain = openNativeDecisionDomain({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: 'human' })
  try {
    const result = await observeNativeDecision(domain, id, {
      ...(typeof body.note === 'string' ? { note: body.note } : {}),
      ...(typeof body.deviation === 'boolean' ? { deviation: body.deviation } : {}),
    })
    return NextResponse.json(
      {
        decisionId: id,
        status: result.record.fields.status,
        observed: result.observed,
        diagnosis: result.diagnosis,
        deviationDetected: result.deviationDetected,
        recommendedRollback: result.recommendedRollback,
        source: 'native',
      },
      { headers: { 'cache-control': 'no-store' } },
    )
  } catch (error) {
    return nativeDecisionRefusal(error)
  }
}
