import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { contentAdminFailure } from '@/lib/content-admin-http'
import { rehearsalReport } from '@/lib/native-rehearsal-admin'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ id: string }> }

/** One rehearsal report with its per-domain counts and digests. */
export async function GET(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'rehearsal')
  if (!caller.ok) return publicationRefusal(caller)
  const { id } = await ctx.params
  try {
    return NextResponse.json({ report: rehearsalReport({ tenantId: caller.tenantId }, id) }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
