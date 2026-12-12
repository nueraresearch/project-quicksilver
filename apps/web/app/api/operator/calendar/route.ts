/**
 * GET & POST /api/operator/calendar — operator in-app calendar.
 *
 * GET: Lists scheduled items for the operator. Filterable by `from`, `to`, `kind`, `status`.
 * POST: Proposes / records a new scheduled item. Validates kind, startsAt/endsAt, and recurrence cron.
 *
 * Both read and write go through the operator read seam: native by default,
 * Sanity only when it is named explicitly. The record is tenant-scoped and
 * attributed to the signed-in principal.
 *
 * All operations fail closed without authentication.
 * Uses decision:read for GET, memory:write for POST.
 */

import { NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { guardWebRoute, takeWebRateLimit } from '@/lib/route-guard'
import { operatorReads, operatorRefusal } from '@/lib/operator-reads'
import {
  validateScheduledItem,
  type ScheduledItem,
  type ScheduledItemKind,
  type ScheduledItemStatus,
} from '@quicksilver/operator'

export const dynamic = 'force-dynamic'

/**
 * GET /api/operator/calendar
 */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'decisions')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })

  const { searchParams } = new URL(request.url)
  const from = searchParams.get('from') || undefined
  const to = searchParams.get('to') || undefined
  const kind = (searchParams.get('kind') as ScheduledItemKind) || undefined
  const status = (searchParams.get('status') as ScheduledItemStatus) || undefined

  const source = operatorReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    const calendar = await source.reads.calendar({ from, to, kind, status })
    return NextResponse.json(calendar, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[operator/calendar] GET failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = operatorRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}

/**
 * POST /api/operator/calendar
 */
export async function POST(request: Request) {
  const caller = await guardWebRoute(request, 'memory/write')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })

  const limited = takeWebRateLimit('write', caller.principalId)
  if (limited) return NextResponse.json(limited.body, { status: limited.status, headers: limited.headers })

  let body: Record<string, unknown>
  try {
    body = (await request.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ error: 'Malformed JSON payload.', code: 'invalid_json' }, { status: 400 })
  }

  const validation = validateScheduledItem(body as Partial<ScheduledItem>)
  if (!validation.valid) {
    return NextResponse.json(
      { error: `Validation failed: ${validation.errors.join(' ')}`, code: 'validation_error', details: validation.errors },
      { status: 400 },
    )
  }

  const item: ScheduledItem = {
    id: `scheduled-${randomUUID()}`,
    title: String(body.title).trim(),
    kind: body.kind as ScheduledItemKind,
    startsAt: String(body.startsAt),
    endsAt: (body.endsAt as string | undefined) || null,
    allDay: body.allDay === true,
    recurrence: (body.recurrence as string | undefined) || null,
    linkedCommitmentId: (body.linkedCommitmentId as string | undefined) || null,
    linkedDecisionId: (body.linkedDecisionId as string | undefined) || null,
    linkedContactId: (body.linkedContactId as string | undefined) || null,
    notes: (body.notes as string | undefined) || null,
    status: (body.status as ScheduledItemStatus | undefined) || 'upcoming',
    createdBy: caller.principalId,
    createdAt: new Date().toISOString(),
  }

  const source = operatorReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    return NextResponse.json({ item: await source.reads.schedule(item) }, { status: 201 })
  } catch (error) {
    console.error('[operator/calendar] POST write failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = operatorRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
