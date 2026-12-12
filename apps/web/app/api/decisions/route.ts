import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { companyModelReads, readRefusal } from '@/lib/company-reads'

export const dynamic = 'force-dynamic'

const STATUSES = ['proposed', 'awaiting-approval', 'approved', 'executed', 'failed', 'rejected', 'rollback-proposed', 'rolled-back'] as const

/**
 * GET /api/decisions?status=&limit=&before= — recent decisions, newest first. Read-only; needs decision:read.
 *
 * `status` may name up to four statuses, comma separated. `before` is the createdAt of the last row
 * already shown, to load the next page. The reply says whether there are more, and counts every
 * status across all decisions so tabs can show how many are waiting.
 *
 * The source is chosen once, in `companyModelReads`, and the response says which one served it.
 */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'decisions')
  if (!caller.ok) return publicationRefusal(caller)

  const url = new URL(request.url)
  const statuses = (url.searchParams.get('status') ?? '').split(',').map((value) => value.trim()).filter(Boolean)
  if (statuses.length > 4 || statuses.some((value) => !(STATUSES as readonly string[]).includes(value))) {
    return NextResponse.json({ error: `status must be up to four of ${STATUSES.join(', ')}, comma separated.`, code: 'invalid-request' }, { status: 400 })
  }
  const rawLimit = url.searchParams.get('limit')
  const limit = rawLimit === null ? 25 : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) return NextResponse.json({ error: 'limit must be a whole number from 1 to 50.', code: 'invalid-request' }, { status: 400 })
  const before = url.searchParams.get('before')
  if (before !== null && (before.length > 40 || Number.isNaN(Date.parse(before)))) return NextResponse.json({ error: 'before must be a date and time.', code: 'invalid-request' }, { status: 400 })

  const source = companyModelReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    const list = await source.reads.listDecisions({ statuses, limit, ...(before === null ? {} : { before }) })
    return NextResponse.json(list, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[decisions] list failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = readRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
