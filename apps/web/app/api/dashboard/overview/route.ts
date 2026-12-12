import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { operatorReads, operatorRefusal } from '@/lib/operator-reads'

export const dynamic = 'force-dynamic'

/** Authenticated, read-only operating snapshot from currently available native records. */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'dashboard/overview')
  if (!caller.ok) return publicationRefusal(caller)

  const source = operatorReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    return NextResponse.json(await source.reads.overview(), { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[dashboard-overview] data load failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = operatorRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
