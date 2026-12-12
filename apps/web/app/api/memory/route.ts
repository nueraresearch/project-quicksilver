import { NextResponse } from 'next/server'

import { guardWebRoute } from '@/lib/route-guard'
import { apiErrorBody } from '@/lib/api-errors'
import { companyModelReads } from '@/lib/company-reads'
import { productMemoryFor, publicMemory, validateMemoryInput } from '@/lib/product-memory'
import { resolveCallerTenant } from '@/lib/native-tenant'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  const caller = await guardWebRoute(request, 'memory/read')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })
  try {
    const book = productMemoryFor(resolveCallerTenant(caller, process.env), caller.principalId)
    const entries = (await book.all()).filter((entry) => entry.status !== 'deleted').map(publicMemory)
    return NextResponse.json({ entries, persistence: 'durable-configured' }, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[/api/memory GET]', error instanceof Error ? error.name : 'UnknownError')
    return NextResponse.json(apiErrorBody('Product memory is unavailable.', 503), { status: 503, headers: { 'cache-control': 'no-store' } })
  }
}

export async function POST(request: Request): Promise<Response> {
  const caller = await guardWebRoute(request, 'memory/write')
  if (!caller.ok) return NextResponse.json(caller.body, { status: caller.status, headers: caller.headers })
  let body: unknown
  try { body = await request.json() } catch { return NextResponse.json(apiErrorBody('Request body must be valid JSON.', 400), { status: 400 }) }
  const input = validateMemoryInput(body)
  if (!input.ok) return NextResponse.json(apiErrorBody(input.error, 400), { status: 400 })
  try {
    const tenantId = resolveCallerTenant(caller, process.env)
    if (input.decisionId) {
      // The decision check goes through the same read seam as every other
      // decision view, so it follows the configured native host or the explicit
      // Sanity adapter instead of always reading Sanity.
      const reads = companyModelReads(caller, process.env)
      if (!reads.ok) return NextResponse.json(reads.body, { status: reads.status })
      if ((await reads.reads.getDecision(input.decisionId, { id: caller.principalId })) === null) {
        return NextResponse.json(apiErrorBody('The source decision does not exist in this tenant.', 404), { status: 404 })
      }
    }
    const book = productMemoryFor(tenantId, caller.principalId)
    const entry = await book.addStated(input.scope, input.text, caller.principalId, input.retentionDays, input.sensitivity, input.decisionId ? { decisionId: input.decisionId } : {})
    return NextResponse.json({ entry: publicMemory(entry) }, { status: 201 })
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Product memory is unavailable.'
    const status = /not configured|unavailable/i.test(message) ? 503 : 400
    return NextResponse.json(apiErrorBody(status === 503 ? 'Product memory is unavailable.' : message, status), { status })
  }
}
