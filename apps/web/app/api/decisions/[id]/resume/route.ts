/**
 * POST /api/decisions/[id]/resume — re-run the kernel's automatic step for a
 * decision that is still waiting in `proposed`.
 *
 * The stored recommendation is not trusted. The kernel is asked again from the
 * decision's recorded proposal, policies and evidence, and only an
 * `execute-autonomously` answer moves it to `approved`, stamped with the
 * process definition that allowed the transition. Anything else stays proposed
 * and the refusal carries the kernel's recommendation.
 *
 * The host route of the same name has a different job — withdrawing a proposed
 * rollback, which `DecisionLifecycle.resume` performs. This route is the
 * console's "check the process again" action.
 *
 * Resume is served by the native store. The Sanity decision source has no
 * adapter for it: the route refuses instead of writing to a different store.
 */

import { NextResponse } from 'next/server'
import { errorCode } from '@/lib/api-errors'
import { authorizeDecisionRoute } from '@/lib/nqc-approval'
import { takeWebRateLimit } from '@/lib/route-guard'
import {
  DECISION_LIFECYCLE_PROCESS,
  decisionStorageSource,
  openNativeDecisionDomain,
  resumeNativeDecision,
} from '@/lib/native-decision-store'
import { nativeDecisionRefusal } from '@/lib/native-decision-http'

export const runtime = 'nodejs'

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params
  if (!id) return NextResponse.json({ error: 'Missing decision id', code: 'invalid-request' }, { status: 400 })

  // A valid principal with decision:read or decision:propose, before any read or write.
  const caller = await authorizeDecisionRoute(req, 'resume')
  if (!caller.ok) return NextResponse.json({ error: caller.reason, code: errorCode(caller.status) }, { status: caller.status })
  const limited = takeWebRateLimit('write', caller.principalId)
  if (limited) return NextResponse.json(limited.body, { status: limited.status, headers: limited.headers })

  if (decisionStorageSource() !== 'native') {
    return NextResponse.json(
      { error: 'Resume is served by the native decision store; the Sanity decision source has no resume adapter.', code: 'conflict' },
      { status: 501, headers: { 'cache-control': 'no-store' } },
    )
  }

  const domain = openNativeDecisionDomain({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: 'human' })
  try {
    const result = await resumeNativeDecision(domain, id)
    return NextResponse.json(
      {
        id,
        status: result.record.fields.status,
        supervisorId: null,
        at: result.record.updatedAt,
        process: {
          engine: 'on',
          definitionId: DECISION_LIFECYCLE_PROCESS.id,
          definitionName: DECISION_LIFECYCLE_PROCESS.name,
          version: DECISION_LIFECYCLE_PROCESS.version,
          transitionId: result.transition.id,
          from: result.transition.from,
          to: result.transition.to,
          recommendation: result.recommendation,
          reasons: result.reasons,
        },
        source: 'native',
      },
      { headers: { 'cache-control': 'no-store' } },
    )
  } catch (error) {
    return nativeDecisionRefusal(error)
  }
}
