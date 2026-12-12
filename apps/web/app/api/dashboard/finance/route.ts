import { NextResponse } from 'next/server'
import { guardWebRoute } from '@/lib/route-guard'
import { publicationRefusal } from '@/lib/workflow-publication-http'
import { apiErrorBody } from '@/lib/api-errors'
import { nativeLedgerTotals } from '@/lib/native-finance-store'
import type { FinanceOverview } from '@/lib/business-dashboard'

export const dynamic = 'force-dynamic'

/**
 * Finance-only, read-only rollup of the append-only recorded ledger.
 *
 * The ledger is the native `qs_money_entries` store for the caller's tenant.
 * The response shape is unchanged: `{ observedAt, ledger }`.
 */
export async function GET(request: Request) {
  const caller = await guardWebRoute(request, 'dashboard/finance')
  if (!caller.ok) return publicationRefusal(caller)

  try {
    const ledger = await nativeLedgerTotals({ principalId: caller.principalId, tenantId: caller.tenantId })
    const body: FinanceOverview = { observedAt: new Date().toISOString(), ledger }
    return NextResponse.json(body, { headers: { 'cache-control': 'no-store' } })
  } catch (error) {
    console.error('[dashboard-finance] ledger read failed', error instanceof Error ? error.name : 'UnknownError')
    return NextResponse.json(apiErrorBody('Could not load recorded ledger totals.', 503), { status: 503, headers: { 'cache-control': 'no-store' } })
  }
}
