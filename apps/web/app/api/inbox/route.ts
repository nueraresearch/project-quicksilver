/**
 * GET /api/inbox — what needs the signed-in person.
 *
 * Computed from records and from what the person may do; no model is involved. Decisions are read
 * from the native tenant store. Workflows, agents and traces are read through those routes' own handlers
 * with the person's credentials, so each applies its own permission: a source the person may not
 * read is reported as skipped, and one that could not be loaded as unavailable, so a list that is
 * short because something failed never looks like a list that is short because nothing is wrong.
 *
 * Response: { observedAt, items[], sources[], counts: { actionable, other, complete } }
 */

import { NextResponse } from 'next/server'
import { appFetchFor } from '@/lib/app-read-routes'
import { attentionCounts, buildAttention, type DecisionInput, type SourceStatus } from '@/lib/attention'
import { guardWebRoute } from '@/lib/route-guard'
import { apiErrorBody } from '@/lib/api-errors'
import { operatorReads } from '@/lib/operator-reads'

export const dynamic = 'force-dynamic'

const unavailable = (id: SourceStatus['id'], reason: string): SourceStatus => ({ id, status: 'unavailable', reason })
const skipped = (id: SourceStatus['id'], reason: string): SourceStatus => ({ id, status: 'skipped', reason })

export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'inbox')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })

  const fetchApp = appFetchFor(request)
  const who = await fetchApp('/api/whoami')
  const identity = who.body as { principalId?: string; permissions?: string[] } | null
  if (who.status !== 200 || typeof identity?.principalId !== 'string' || !Array.isArray(identity.permissions)) {
    return NextResponse.json(apiErrorBody('Could not check what you are allowed to do.', 503), { status: 503, headers: { 'cache-control': 'no-store' } })
  }
  const me = identity.principalId
  const permissions = identity.permissions
  const can = (permission: string) => permissions.includes(permission)

  const sources: SourceStatus[] = []
  let decisions: DecisionInput[] = []
  const fingerprints: Record<string, string> = {}
  let workflowRuns: Array<{ workflowId: string; status: string; completedAt: number }> = []
  let agentReviewQueue: Array<{ agentId: string; displayName: string; version: number; authoredBy: string; createdAt: number }> = []
  let traceAlerts: Array<{ id: string; severity: 'warning' | 'critical'; summary: string }> = []

  await Promise.all([
    (async () => {
      const source = operatorReads({ principalId: me, tenantId: caller.tenantId, principalKind: caller.principalKind })
      if (!source.ok) return void sources.push(unavailable('decisions', source.body.error))
      try {
        const attention = await source.reads.attention()
        decisions = attention.decisions
        Object.assign(fingerprints, attention.fingerprints)
        sources.push({ id: 'decisions', status: 'ok' })
      } catch (error) {
        console.error('[inbox] decisions failed', error instanceof Error ? error.name : 'UnknownError')
        sources.push(unavailable('decisions', 'Could not load decisions.'))
      }
    })(),
    (async () => {
      if (!can('workflow:read')) return void sources.push(skipped('workflows', 'Needs workflow:read.'))
      const result = await fetchApp('/api/monitoring/workflows')
      if (result.status !== 200) return void sources.push(unavailable('workflows', 'Could not load workflow activity.'))
      workflowRuns = ((result.body as { executions?: Array<{ workflowId: string; status: string; completedAt: number }> }).executions ?? [])
        .map(({ workflowId, status, completedAt }) => ({ workflowId, status, completedAt }))
      sources.push({ id: 'workflows', status: 'ok' })
    })(),
    (async () => {
      if (!can('agent:review')) return void sources.push(skipped('agents', 'Needs agent:review.'))
      const result = await fetchApp('/api/agents/catalog')
      if (result.status !== 200) return void sources.push(unavailable('agents', 'Could not load the agent catalog.'))
      agentReviewQueue = ((result.body as { reviewQueue?: Array<{ agentId: string; displayName: string; version: number; authoredBy: string; createdAt: number }> }).reviewQueue ?? [])
        .map(({ agentId, displayName, version, authoredBy, createdAt }) => ({ agentId, displayName, version, authoredBy, createdAt }))
      sources.push({ id: 'agents', status: 'ok' })
    })(),
    (async () => {
      if (!can('audit:read')) return void sources.push(skipped('traces', 'Needs audit:read.'))
      const result = await fetchApp('/api/monitoring/traces')
      if (result.status !== 200) return void sources.push(unavailable('traces', 'Could not load traces.'))
      traceAlerts = ((result.body as { alerts?: Array<{ id: string; severity: 'warning' | 'critical'; summary: string }> }).alerts ?? [])
        .map(({ id, severity, summary }) => ({ id, severity, summary }))
      sources.push({ id: 'traces', status: 'ok' })
    })(),
  ])

  const order = ['decisions', 'workflows', 'agents', 'traces']
  sources.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  const items = buildAttention({ me, permissions, now: Date.now(), decisions, fingerprints, workflowRuns, agentReviewQueue, traceAlerts })
  return NextResponse.json({ observedAt: new Date().toISOString(), items, sources, counts: attentionCounts(items, sources) }, { headers: { 'cache-control': 'no-store' } })
}
