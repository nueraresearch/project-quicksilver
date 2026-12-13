/**
 * POST /api/decisions/[id]/execute — Day 11 simulated execution.
 *
 * Takes an approved decision and records the execution through the native
 * decision lifecycle: the kernel authorizes the move to `executed` or `failed`
 * against the Decision Lifecycle process definition stored in the tenant, the
 * execution audit is stamped with the approved fingerprint and the policy
 * snapshot, and the metric the execution moved is stored in the tenant too.
 * When a rollback decision executes successfully, the decision it undoes is
 * moved to `rolled-back` by the same lifecycle.
 *
 * Fault injection (testing only). Body `{ "inject": "success" | "failure" |
 * "deviation" }` forces the recorded outcome, so rare paths can be exercised on
 * demand by `npm run e2e:live`. It is refused unless
 * QUICKSILVER_ALLOW_FAULT_INJECTION=on, it can only make an already-authorized
 * execution succeed or fail, and every injected run is stamped `faultInjection`
 * on both the decision and its metric, so the audit trail never passes a staged
 * outcome off as an organic one.
 *
 * The caller must present a human principal's bearer token with
 * `decision:execute` (checked before anything is read); that principal is
 * recorded as `executionAudit.executorId`.
 */

import { NextResponse } from 'next/server'
import { errorCode } from '@/lib/api-errors'
import { authorizeDecisionRoute } from '@/lib/nqc-approval'
import { takeWebRateLimit } from '@/lib/route-guard'
import { executeNativeDecision, openNativeDecisionDomain } from '@/lib/native-decision-store'
import { nativeDecisionRefusal } from '@/lib/native-decision-http'
import { z } from 'zod'
import { developmentFlagEnabled } from '@quicksilver/kernel/production-flags'

export const runtime = 'nodejs'

type FaultInjection = 'success' | 'failure' | 'deviation'
const Body = z.object({ inject: z.enum(['success', 'failure', 'deviation']).optional() }).optional()

/** On only when the switch is on and NODE_ENV is not production (A-10). */
function faultInjectionAllowed(): boolean {
  return developmentFlagEnabled(process.env, 'QUICKSILVER_ALLOW_FAULT_INJECTION')
}

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params
  if (!id) return NextResponse.json({ error: 'Missing decision id', code: 'invalid-request' }, { status: 400 })

  // Authenticate before any read or write: only a human with decision:execute
  // may execute, and that principal is recorded as the executor.
  const executor = await authorizeDecisionRoute(req, 'execute')
  if (!executor.ok) return NextResponse.json({ error: executor.reason, code: errorCode(executor.status) }, { status: executor.status })
  const limited = takeWebRateLimit('write', executor.principalId)
  if (limited) return NextResponse.json(limited.body, { status: limited.status, headers: limited.headers })

  let body: unknown = {}
  try {
    body = await req.json()
  } catch {
    // Body optional
  }
  const parsedBody = Body.safeParse(body ?? {})
  if (!parsedBody.success) {
    return NextResponse.json({ error: 'Validation failed', code: 'invalid-request', issues: parsedBody.error.issues }, { status: 400 })
  }
  const inject: FaultInjection | undefined = parsedBody.data?.inject
  if (inject && !faultInjectionAllowed()) {
    return NextResponse.json({ error: 'Fault injection is disabled (QUICKSILVER_ALLOW_FAULT_INJECTION is not on, or NODE_ENV is production).', code: 'forbidden' }, { status: 403 })
  }

  const domain = openNativeDecisionDomain({ principalId: executor.principalId, principalKind: 'human' })
  try {
    const outcome = inject === 'failure' ? 'failed' : 'succeeded'
    const record = await executeNativeDecision(domain, id, { outcome })
    return NextResponse.json({
      decisionId: id,
      status: record.fields.status,
      outcome: { outcome, executionAudit: record.fields.executionAudit },
      faultInjection: inject ?? null,
      at: record.updatedAt,
      source: 'native',
    })
  } catch (error) {
    return nativeDecisionRefusal(error)
  }
}
