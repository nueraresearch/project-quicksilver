import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { contentAdminFailure } from '@/lib/content-admin-http'
import { rehearsalOverview } from '@/lib/native-rehearsal-admin'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** The passing rehearsals this tenant may read. Read-only: running a rehearsal writes the corpus. */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'rehearsal')
  if (!caller.ok) return publicationRefusal(caller)
  try {
    return NextResponse.json(rehearsalOverview({ tenantId: caller.tenantId }), { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
