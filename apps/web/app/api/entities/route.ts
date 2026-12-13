import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { companyModelReads, readRefusal } from '@/lib/company-reads'

export const dynamic = 'force-dynamic'

/**
 * Authenticated read-only directory.
 *
 * The directory and its capabilities come from the native entity store, read
 * directly when `QUICKSILVER_READ_SOURCE=native-local` or through the host's
 * `GET /entity` and `GET /capability` when it is `native`. There is no Sanity
 * adapter: naming `sanity` refuses. Entity writes go to the same native store
 * (the host's `POST /entity` and `PUT /entity/:id`, and
 * `lib/native-entity-store.ts`); this route never writes and never reaches
 * Sanity.
 */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'entities')
  if (!caller.ok) return publicationRefusal(caller)

  const source = companyModelReads({ principalId: caller.principalId, tenantId: caller.tenantId, principalKind: caller.principalKind })
  if (!source.ok) {
    return NextResponse.json(source.body, { status: source.status, headers: { 'cache-control': 'no-store' } })
  }

  try {
    return NextResponse.json(await source.reads.listCompany(), { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[entities] directory load failed', error instanceof Error ? error.name : 'UnknownError')
    const refusal = readRefusal(source.reads.source, error)
    return NextResponse.json(refusal.body, { status: refusal.status, headers: { 'cache-control': 'no-store' } })
  }
}
