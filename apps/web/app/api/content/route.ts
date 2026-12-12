import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { contentAdminOverview } from '@/lib/native-content-admin'
import { contentAdminFailure } from '@/lib/content-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/content — the sections and stores the native editor can administer. */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'content')
  if (!caller.ok) return publicationRefusal(caller)

  try {
    const overview = await contentAdminOverview({
      principalId: caller.principalId,
      tenantId: caller.tenantId,
      principalKind: caller.principalKind,
    })
    return NextResponse.json(overview, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
