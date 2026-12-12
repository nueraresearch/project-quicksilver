import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { companyModelReads, readRefusal } from '@/lib/company-reads'

export const dynamic = 'force-dynamic'

const ID = /^[A-Za-z0-9._:-]{1,200}$/

/**
 * GET /api/decisions/:id — one decision in full, including the kernel's explanation of why
 * (risk arithmetic, policy guards, the policy revision, and what would change the answer)
 * when it was recorded. Read-only; needs decision:read.
 *
 * The detail view labels the fields its source cannot serve instead of filling them from
 * another source. The source decides what it can honor for the viewer: the Sanity path
 * computes the configured sole operator, and the native path reports false because the
 * native lifecycle has no sole-operator override yet.
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const caller = await guardWebRoute(request, 'decisions/detail')
  if (!caller.ok) return publicationRefusal(caller)

  const { id } = await params
  if (!ID.test(id)) return NextResponse.json({ error: 'That is not a decision id.', code: 'invalid-request' }, { status: 400 })

  const source = companyModelReads({
    principalId: caller.principalId,
    tenantId: caller.tenantId,
    ...(caller.principalKind === undefined ? {} : { principalKind: caller.principalKind }),
  })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    const detail = await source.reads.getDecision(id, { id: caller.principalId })
    if (detail === null) return NextResponse.json({ error: 'Decision not found.', code: 'not-found' }, { status: 404, headers: { 'cache-control': 'no-store' } })
    return NextResponse.json(detail, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[decisions] detail failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = readRefusal(source.reads.source, error, { notFound: 'Decision not found.' })
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
