import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { contentAdminRevisions } from '@/lib/native-content-admin'
import { contentAdminFailure } from '@/lib/content-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ store: string; id: string }> }

export async function GET(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'content')
  if (!caller.ok) return publicationRefusal(caller)
  const { store, id } = await ctx.params
  try {
    const revisions = await contentAdminRevisions(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      store,
      id,
    )
    return NextResponse.json({ revisions }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
