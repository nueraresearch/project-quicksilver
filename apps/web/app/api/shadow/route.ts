import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { shadowCreate, shadowOverview } from '@/lib/native-shadow'
import { asObject, invalidShadowBody, shadowAdminFailure } from '@/lib/shadow-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/** GET /api/shadow — native shadow records for the caller's tenant. */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'shadow')
  if (!caller.ok) return publicationRefusal(caller)
  try {
    const overview = await shadowOverview({
      principalId: caller.principalId,
      tenantId: caller.tenantId,
      principalKind: caller.principalKind,
    })
    return NextResponse.json(overview, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return shadowAdminFailure(error)
  }
}

/** POST /api/shadow — record one human-entered source recommendation. */
export async function POST(request: Request) {
  const caller = await guardWebRoute(request, 'shadow')
  if (!caller.ok) return publicationRefusal(caller)
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return invalidShadowBody('Invalid JSON body.')
  }
  const input = asObject(body)
  const fields = input === null ? null : asObject(input.fields)
  if (input === null || fields === null) return invalidShadowBody('A shadow body is required: { fields, id? }.')
  if (input.id !== undefined && typeof input.id !== 'string') return invalidShadowBody('id must be a string when given.')
  try {
    const record = await shadowCreate(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      fields,
      typeof input.id === 'string' ? input.id : undefined,
    )
    return NextResponse.json({ record }, { status: 201, headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return shadowAdminFailure(error)
  }
}
