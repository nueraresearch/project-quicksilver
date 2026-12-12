import { NextResponse } from 'next/server'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { guardWebRoute } from '@/lib/route-guard'
import { shadowGet, shadowUpdateOverlay } from '@/lib/native-shadow'
import { asObject, invalidShadowBody, shadowAdminFailure } from '@/lib/shadow-admin-http'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Context = { params: Promise<{ id: string }> }

export async function GET(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'shadow')
  if (!caller.ok) return publicationRefusal(caller)
  const { id } = await ctx.params
  try {
    const record = await shadowGet(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      id,
    )
    return NextResponse.json({ record }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return shadowAdminFailure(error)
  }
}

/** POST /api/shadow/{id} — update only the human-owned overlay fields. */
export async function POST(request: Request, ctx: Context) {
  const caller = await guardWebRoute(request, 'shadow')
  if (!caller.ok) return publicationRefusal(caller)
  const { id } = await ctx.params
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return invalidShadowBody('Invalid JSON body.')
  }
  const input = asObject(body)
  if (input === null) return invalidShadowBody('An overlay body must be an object.')
  const expectedRevision = input.expectedRevision
  if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    return invalidShadowBody('expectedRevision must be a whole number of zero or more.')
  }
  const overlay: Record<string, unknown> = {}
  for (const key of ['verdict', 'outcome', 'note'] as const) {
    if (Object.hasOwn(input, key)) overlay[key] = input[key]
  }
  if (Object.keys(overlay).length === 0) return invalidShadowBody('An overlay change needs verdict, outcome or note.')
  try {
    const record = await shadowUpdateOverlay(
      { principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind },
      id,
      overlay,
      expectedRevision,
    )
    return NextResponse.json({ record }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    return shadowAdminFailure(error)
  }
}
