import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { contentAdminCreate, contentAdminList } from '@/lib/native-content-admin'
import { asObject, contentAdminFailure, invalidContentBody } from '@/lib/content-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ store: string }> }

export async function GET(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'content')
  if (!caller.ok) return publicationRefusal(caller)

  const { store } = await ctx.params
  const url = new URL(request.url)
  const rawLimit = url.searchParams.get('limit')
  const limit = rawLimit === null ? 50 : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return invalidContentBody('limit must be 1 to 100.')
  try {
    const page = await contentAdminList(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      store,
      {
        limit,
        includeDeleted: url.searchParams.get('includeDeleted') === '1',
        ...(url.searchParams.get('cursor') === null ? {} : { cursor: url.searchParams.get('cursor')! }),
      },
    )
    return NextResponse.json(page, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}

export async function POST(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'content')
  if (!caller.ok) return publicationRefusal(caller)

  const { store } = await ctx.params
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return invalidContentBody('Invalid JSON body.')
  }
  const input = asObject(body)
  const fields = input === null ? null : asObject(input.fields)
  if (input === null || fields === null) return invalidContentBody('A create body is required: { fields, id? }.')
  if (input.id !== undefined && typeof input.id !== 'string') return invalidContentBody('id must be a string when given.')

  try {
    const record = await contentAdminCreate(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      store,
      fields,
      typeof input.id === 'string' ? input.id : undefined,
    )
    return NextResponse.json({ record }, { status: 201, headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return contentAdminFailure(error)
  }
}
