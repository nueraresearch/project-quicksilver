/**
 * POST /api/decisions/[id]/rollback — propose a rollback decision.
 *
 * The kernel first authorizes moving the ORIGINAL decision to
 * `rollback-proposed` (allowed only after an observed deviation or a failed
 * execution, and only by a human). The rollback is then its own decision in the
 * same native lifecycle, waiting for a fresh approval, and its first transition
 * (`route-to-human`, via decision.kind = rollback) is taken by the kernel. A
 * decision that already has a pending rollback gets that rollback back instead
 * of another copy.
 *
 * Everything is written through the native decision journal: the route opens the
 * tenant's native decision store and writes the rollback decision and parent audit
 * there. There is no Sanity path.
 */

import { NextResponse } from 'next/server'
import { errorCode } from '@/lib/api-errors'
import { verifySupervisorCredential } from '@/lib/nqc-approval'
import { takeWebRateLimit } from '@/lib/route-guard'
import { z } from 'zod'
import { openNativeDecisionDomain, rollbackNativeDecision } from '@/lib/native-decision-store'
import { nativeDecisionRefusal } from '@/lib/native-decision-http'

const Body = z.object({
  summary: z.string().optional(),
})

export const runtime = 'nodejs'

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params
  // The supervisor credential before the body is read (A-3), then the
  // per-principal write limit (A-5).
  const supervisor = await verifySupervisorCredential(req, 'decision:rollback')
  if (!supervisor.ok) return NextResponse.json({ error: supervisor.reason, code: errorCode(supervisor.status) }, { status: supervisor.status })
  const limited = takeWebRateLimit('write', supervisor.supervisorId)
  if (limited) return NextResponse.json(limited.body, { status: limited.status, headers: limited.headers })

  let body: { summary?: string } = {}
  try {
    body = await req.json()
  } catch {
    /* optional */
  }
  const parsed = Body.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Validation failed', code: 'invalid-request', issues: parsed.error.issues }, { status: 400 })
  }
  const { summary } = parsed.data

  const domain = openNativeDecisionDomain({ principalId: supervisor.supervisorId, principalKind: 'human' })
  try {
    const rollback = await rollbackNativeDecision(domain, id, summary)
    const parent = await domain.repository.get(domain.scope, 'decision', id)
    return NextResponse.json({
      rollbackDecisionId: rollback.id,
      parentDecisionId: id,
      parentStatus: parent?.fields.status ?? null,
      source: 'native',
    })
  } catch (error) {
    return nativeDecisionRefusal(error)
  }
}
