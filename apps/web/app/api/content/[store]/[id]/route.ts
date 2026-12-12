import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { contentAdminGet, contentAdminUpdate } from '@/lib/native-content-admin'
import { asObject, contentAdminFailure, invalidContentBody, positiveInteger } from '@/lib/content-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ store: string; id: string }> }

export async function GET(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'content')
  if (!caller.ok) return publicationRefusal(caller)
  const { store, id } = await ctx.params
  try {
    const record = await contentAdminGet(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      store,
      id,
    )
    return NextResponse.json({ record }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}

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
  const fields = input === null ? null : asObject(input.fields)
  const expectedRevision = input === null ? null : positiveInteger(input.expectedRevision)
  if (input === null || fields === null) return invalidContentBody('An update body is required: { fields, expectedRevision }.')
  if (expectedRevision === null) return invalidContentBody('expectedRevision must be a positive integer.')

  try {
    const record = await contentAdminUpdate(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      store,
      id,
      fields,
      expectedRevision,
    )
    return NextResponse.json({ record }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
