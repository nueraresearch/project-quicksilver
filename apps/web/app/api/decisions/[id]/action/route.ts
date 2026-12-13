/**
 * POST /api/decisions/[id]/action — act on a proposed decision.
 *
 * Body: { action, comment?, expectedActionFingerprint? }. Approvals require
 * the fingerprint returned in the plan response; the approver recorded
 * (`approvedBy`, `approvalRecord.supervisorId`) is the principal authenticated from the
 * `Authorization: Bearer` header, never anything in the body.
 *
 * The decision, its approval record and its audit entry are written through the
 * native decision lifecycle. The kernel authorizes the transition (approve /
 * reject / request-evidence) from the stored status and facts, and the approval
 * is bound to the exact action and policy snapshot the decision was planned
 * under. There is no Sanity path: the native journal is the only store.
 */

import { NextResponse } from 'next/server'
import { errorCode } from '@/lib/api-errors'
import { DecisionActionBody } from '@/lib/decision-action-body'
import { verifySupervisorCredential } from '@/lib/nqc-approval'
import { takeWebRateLimit } from '@/lib/route-guard'
import { applyNativeDecisionAction, openNativeDecisionDomain } from '@/lib/native-decision-store'
import { nativeDecisionRefusal } from '@/lib/native-decision-http'

export const runtime = 'nodejs'

const ActionBody = DecisionActionBody

export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const { id } = await ctx.params
  if (!id) {
    return NextResponse.json({ error: 'Missing decision id', code: 'invalid-request' }, { status: 400 })
  }

  // The supervisor credential before the body is read (A-3), then the
  // per-principal write limit (A-5).
  const supervisor = await verifySupervisorCredential(req)
  if (!supervisor.ok) return NextResponse.json({ error: supervisor.reason, code: errorCode(supervisor.status) }, { status: supervisor.status })
  const limited = takeWebRateLimit('write', supervisor.supervisorId)
  if (limited) return NextResponse.json(limited.body, { status: limited.status, headers: limited.headers })

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body', code: 'invalid-request' }, { status: 400 })
  }
  const parsed = ActionBody.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Validation failed', code: 'invalid-request', issues: parsed.error.issues }, { status: 400 })
  }
  const { action, comment, expectedActionFingerprint } = parsed.data

  const domain = openNativeDecisionDomain({ principalId: supervisor.supervisorId, principalKind: 'human' })
  try {
    const record = await applyNativeDecisionAction(domain, {
      decisionId: id,
      action,
      comment,
      expectedActionFingerprint,
    })
    const approvalRecord = record.fields.approvalRecord
    const approval = typeof approvalRecord === 'object' && approvalRecord !== null ? approvalRecord as Record<string, unknown> : {}
    return NextResponse.json({
      id,
      status: record.fields.status,
      supervisorId: supervisor.supervisorId,
      approvalId: typeof approval.id === 'string' ? approval.id : null,
      approvalFingerprint: typeof approval.actionFingerprint === 'string' ? approval.actionFingerprint : null,
      comment,
      at: record.updatedAt,
      source: 'native',
    })
  } catch (error) {
    return nativeDecisionRefusal(error)
  }
}
