import { NextResponse } from 'next/server'
import { buildDecisionAudit } from '@/lib/decision-audit'
import { companyModelReads, readRefusal } from '@/lib/company-reads'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'

export const dynamic = 'force-dynamic'

const ID = /^[A-Za-z0-9._:-]{1,200}$/

/**
 * GET /api/decisions/:id/audit — the decision's audit trail as a downloadable JSON file, with a
 * digest of the record. Read-only; needs audit:read. Exporting is itself traced by the request log.
 *
 * Reads through the same seam as the decision page, so the export cannot come
 * from a different store than the one the console displayed.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const caller = await guardWebRoute(request, 'decisions/audit')
  if (!caller.ok) return publicationRefusal(caller)

  const { id } = await params
  if (!ID.test(id)) return NextResponse.json({ error: 'That is not a decision id.', code: 'invalid-request' }, { status: 400 })

  const reads = companyModelReads({
    principalId: caller.principalId,
    tenantId: caller.tenantId,
    ...(caller.principalKind === undefined ? {} : { principalKind: caller.principalKind }),
  })
  if (!reads.ok) return NextResponse.json(reads.body, { status: reads.status, headers: { 'cache-control': 'no-store' } })

  try {
    const detail = await reads.reads.getDecision(id, { id: caller.principalId })
    if (detail === null) {
      return NextResponse.json({ error: 'Decision not found.', code: 'not-found' }, { status: 404, headers: { 'cache-control': 'no-store' } })
    }
    const { viewer: _viewer, source, ...decision } = detail
    const body = buildDecisionAudit(
      { _id: detail.id, _type: 'decision', ...decision, source: source ?? reads.reads.source },
      caller.principalId,
    )
    return new NextResponse(JSON.stringify(body, null, 2), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="decision-${id.replace(/[^A-Za-z0-9._-]/g, '_')}-audit.json"`,
        'cache-control': 'no-store',
      },
    })
  } catch (error) {
    const refusal = readRefusal(reads.reads.source, error)
    console.error('[decisions] audit export failed', error instanceof Error ? error.name : 'UnknownError')
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
