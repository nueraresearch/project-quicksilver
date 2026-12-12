/**
 * Operator Reviews API (Operator Organization Layer — Phase 3).
 *
 * GET  /api/operator/reviews — List recent operator reviews (or live preview when unpersisted).
 * POST /api/operator/reviews — Generate and persist a new review snapshot on demand.
 *
 * Reviews are assembled deterministically from native records; no model and no
 * external service takes part. Guarded by decision:read (GET) and memory:write (POST).
 */

import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { operatorReads, operatorRefusal } from '@/lib/operator-reads'
import type { ReviewCadence } from '@quicksilver/operator'

export const dynamic = 'force-dynamic'

const CADENCES: readonly ReviewCadence[] = ['daily', 'weekly', 'stale-loops', 'approvals']

/**
 * GET /api/operator/reviews
 */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'decisions')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })

  const source = operatorReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    return NextResponse.json(
      { observedAt: new Date().toISOString(), reviews: await source.reads.reviews() },
      { headers: { 'cache-control': 'no-store' } },
    )
  } catch (error) {
    console.error('[operator/reviews] get failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = operatorRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}

/**
 * POST /api/operator/reviews — Generate and persist a review snapshot.
 */
export async function POST(request: Request) {
  const caller = await guardWebRoute(request, 'memory/write')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })

  let body: { cadence?: ReviewCadence } = {}
  try {
    body = (await request.json()) as { cadence?: ReviewCadence }
  } catch {
    // Body is optional
  }

  const cadence: ReviewCadence = CADENCES.includes(body.cadence as ReviewCadence) ? (body.cadence as ReviewCadence) : 'daily'

  const source = operatorReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    return NextResponse.json(
      { observedAt: new Date().toISOString(), review: await source.reads.createReview(cadence) },
      { status: 201, headers: { 'cache-control': 'no-store' } },
    )
  } catch (error) {
    console.error('[operator/reviews] persistence failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = operatorRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
