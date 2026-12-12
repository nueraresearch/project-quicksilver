import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { contentAdminAction } from '@/lib/native-content-admin'
import { asObject, contentAdminFailure, invalidContentBody, positiveInteger } from '@/lib/content-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ store: string; id: string }> }

export async function POST(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'content')
  if (!caller.ok) return publicationRefusal(caller)
  const { store, id } = await ctx.params
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return invalidContentBody('Invalid JSON body.')
  }
  const input = asObject(body)
  const revision = input === null ? null : positiveInteger(input.revision)
  const expectedRevision = input === null ? null : positiveInteger(input.expectedRevision)
  if (revision === null || expectedRevision === null) {
    return invalidContentBody('A publish body is required: { revision, expectedRevision }.')
  }
  try {
    const record = await contentAdminAction(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      store,
      id,
      'publish',
      { revision, expectedRevision },
    )
    return NextResponse.json({ record }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
