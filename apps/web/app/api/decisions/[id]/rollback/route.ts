/**
 * POST /api/decisions/[id]/rollback — Day 12: propose a rollback decision.
 *
 * Creates a new `decision` document seeded for rollback. The original decision
 * is referenced as the parent. The new decision enters at awaiting-approval
 * so the UI can re-use the Approve / Reject buttons to confirm the rollback.
 *
 * With QUICKSILVER_PROCESS_ENGINE=on, the kernel first authorizes moving the
 * ORIGINAL decision to `rollback-proposed` (allowed only after an observed
 * deviation or a failed execution, and only by a human). The new rollback
 * decision then enters the lifecycle like any other: its first transition
 * (`route-to-human`, via decision.kind = rollback) is taken by the kernel.
 */

import { NextResponse } from 'next/server'
import { errorCode } from '@/lib/api-errors'
import { safeErrorName } from '@/lib/safe-log'
import { getSanityClient } from '@/lib/sanity-client'
import { z } from 'zod'
import { authorizeTransition, nextAutomaticTransition } from '@quicksilver/kernel'
import { verifySupervisorCredential } from '@/lib/nqc-approval'
import { takeWebRateLimit } from '@/lib/route-guard'
import { proposeLegacyRollback } from '@/lib/rollback-proposal'
import { decisionStorageSource, openNativeDecisionDomain, rollbackNativeDecision } from '@/lib/native-decision-store'
import { nativeDecisionRefusal } from '@/lib/native-decision-http'
import {
  KERNEL_ACTOR,
  commitTransition,
  factsFromDecision,
  invalidDefinitionBody,
  isRevisionConflict,
  loadDecisionLifecycle,
  processView,
  refusal,
  transitionFields,
  uiOperator,
} from '@/lib/process-engine'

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

  if (decisionStorageSource() === 'native') {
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

  if (!process.env.NEXT_PUBLIC_SANITY_PROJECT_ID) {
    return NextResponse.json({ error: 'Sanity not configured', code: 'internal-error' }, { status: 500 })
  }

  try {
    const client = getSanityClient('write')
    const original = await client.fetch<{
      _id: string
      _rev: string
      selectedAction: string
      status: string
      kind?: string | null
      riskLevel?: number | null
      requiredApproval?: boolean | null
      observedDeviation?: boolean | null
      policySnapshotVersion?: string | null
      policyChecks?: unknown[]
    } | null>(
      `*[_type == "decision" && _id == $id][0]{ _id, _rev, selectedAction, status, kind, riskLevel, requiredApproval, observedDeviation, policySnapshotVersion, policyChecks }`,
      { id },
    )
    if (!original) {
      return NextResponse.json({ error: 'Decision not found', code: 'not-found' }, { status: 404 })
    }
    const supervisorEntity = await client.fetch<{ entityType: string } | null>(
      '*[_type == "entity" && _id == $id][0]{ entityType }',
      { id: supervisor.supervisorId },
    )
    if (supervisorEntity?.entityType !== 'human') {
      return NextResponse.json({ error: 'Configured supervisor must resolve to a human entity.', code: 'forbidden' }, { status: 403 })
    }

    // ── Process engine path ────────────────────────────────────────────────
    const lifecycle = await loadDecisionLifecycle(client)
    if (lifecycle.kind === 'invalid') {
      return NextResponse.json(invalidDefinitionBody(lifecycle), { status: 409 })
    }
    if (lifecycle.kind === 'ready') {
      const { definition } = lifecycle
      const actor = uiOperator(supervisor.supervisorId)
      // Earlier rollback attempts for this decision, newest first: the facts
      // behind `retry-rollback` (a failed rollback may be retried once nothing
      // else is still in flight).
      const attempts = await client.fetch<Array<{ status: string }>>(
        `*[_type == "decision" && rollbackOf._ref == $id] | order(coalesce(createdAt, _createdAt) desc){ status }`,
        { id },
      )
      const facts = {
        ...factsFromDecision(original),
        'rollback.lastAttemptFailed': attempts.length > 0 && attempts[0]!.status === 'failed',
        'rollback.pendingAttempts': attempts.filter((a) => ['proposed', 'awaiting-approval', 'approved'].includes(a.status)).length,
      }
      const step = authorizeTransition({ definition, currentState: original.status, to: 'rollback-proposed', facts, actor })
      if (!step.allowed) return NextResponse.json(refusal(step, definition), { status: 409 })

      const now = new Date().toISOString()
      try {
        await commitTransition(client, original._id, original._rev, definition, step, actor, now)
      } catch (err) {
        if (isRevisionConflict(err)) {
          return NextResponse.json({ error: 'This decision changed while you were acting on it. Reload and try again.', code: 'conflict' }, { status: 409 })
        }
        throw err
      }

      // The rollback is its own decision, entering the same lifecycle.
      const rollbackId = `decision-rollback-${id}-${Date.now()}`
      const rollbackFacts = { 'decision.kind': 'rollback' }
      const first = nextAutomaticTransition(definition, definition.initialState, rollbackFacts)
      const firstFields = first ? transitionFields(definition, first, KERNEL_ACTOR, now) : null
      await client.create({
        _id: rollbackId,
        _type: 'decision',
        kind: 'rollback',
        // Separation of duties: the supervisor who proposes a rollback may not approve it alone.
        requestedBy: supervisor.supervisorId,
        proposedBy: supervisor.supervisorId,
        rollbackOf: { _type: 'reference', _ref: original._id },
        question: `Roll back: ${original.selectedAction}`,
        context: [{ _type: 'reference', _ref: original._id, _key: original._id }],
        candidateActions: [],
        selectedAction: summary ?? `Roll back: ${original.selectedAction}`,
        reasoningSummary: step.transition?.id === 'retry-rollback'
          ? 'Retry: the previous rollback attempt failed to execute. Rolling back again to reach the last known-good state.'
          : original.observedDeviation
          ? 'Closed-loop recovery: monitoring detected the metric moving in the wrong direction after execution. Rolling back the change is the first corrective action.'
          : 'Recovery after a failed execution: rolling back to the last known-good state.',
        evidence: [],
        constraints: [],
        policyChecks: original.policyChecks ?? [],
        policySnapshotVersion: original.policySnapshotVersion,
        requiredApproval: true,
        status: firstFields?.status ?? definition.initialState,
        ...(firstFields ? { process: firstFields.process, processHistory: [firstFields.historyEntry] } : {}),
        createdAt: now,
      })

      return NextResponse.json({
        rollbackDecisionId: rollbackId,
        parentDecisionId: id,
        parentStatus: step.to,
        parentProcess: processView(definition, step.to!, facts, step.transition?.id),
        process: processView(definition, firstFields?.status ?? definition.initialState, rollbackFacts, first?.transition?.id),
      })
    }

    // ── Legacy path (engine off, or definition not seeded yet) ─────────────
    // A decision with a pending rollback gets that rollback back (200, alreadyProposed) instead of another copy.
    const proposal = await proposeLegacyRollback(client, original, summary, Date.now())
    return NextResponse.json(
      proposal.alreadyProposed
        ? proposal
        : { rollbackDecisionId: proposal.rollbackDecisionId, parentDecisionId: proposal.parentDecisionId },
    )
  } catch (err) {
    console.error('[/api/decisions/[id]/rollback]', safeErrorName(err))
    return NextResponse.json(
      { error: 'Rollback failed', code: 'internal-error', detail: safeErrorName(err) },
      { status: 500 },
    )
  }
}
