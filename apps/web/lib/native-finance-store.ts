/**
 * The native finance rollup.
 *
 * Ledger entries are the genesis money ledger, the `qs_money_entries` store in
 * the C1 catalog the host and the seed already write per tenant. The console
 * sums that tenant's rows per kind; it never asks Sanity for a ledger document,
 * and a tenant with no entries is zeros rather than an invented total.
 *
 * The store is opened per request, never handed to a client, and the tenant
 * comes from the environment the caller is served under, never from a body.
 */
import { refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

import type { LedgerTotals } from './business-dashboard.ts'
import { openNativeOperatorStore } from './native-operator-store.ts'
import type { NativeCaller } from './native-host.ts'

type Env = Readonly<Record<string, string | undefined>>
type Row = Record<string, unknown>

/** The store's own page bound. */
const LEDGER_PAGE_LIMIT = 100
/** The page walk is bounded too: a total that would need more is refused, never truncated. */
const MAX_LEDGER_PAGES = 100

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().toLowerCase() : null
}

function amount(row: Row): number | null {
  for (const key of ['amountUsd', 'amount_usd']) {
    const value = row[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function roundUsd(value: number): number {
  return Math.round(value * 100) / 100
}

/** The recorded ledger totals for one tenant, read from the native store. */
export async function nativeLedgerTotals(caller: NativeCaller, env: Env = process.env): Promise<LedgerTotals> {
  const opened = openNativeOperatorStore(caller, env)
  const repository = opened.repositories.MoneyLedgerRepository
  if (repository === undefined) refuse('store-failure', 'The native catalog has no MoneyLedgerRepository.')

  const totals: LedgerTotals = { entryCount: 0, spendUsd: 0, computeUsd: 0, revenueUsd: 0, refundsUsd: 0 }
  let cursor: string | undefined
  for (let page = 0; page < MAX_LEDGER_PAGES; page++) {
    const listed = await repository.list(opened.tenantId, {
      limit: LEDGER_PAGE_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    })
    for (const row of listed.items as Row[]) {
      const value = amount(row)
      // A row without a recorded amount is counted but adds nothing; nothing is guessed.
      totals.entryCount += 1
      if (value === null) continue
      const kind = text(row.kind) ?? text(row.type)
      if (kind === 'spend') totals.spendUsd += value
      else if (kind === 'compute') totals.computeUsd += value
      else if (kind === 'revenue') totals.revenueUsd += value
      else if (kind === 'refund') totals.refundsUsd += value
    }
    if (listed.nextCursor === null) {
      return {
        entryCount: totals.entryCount,
        spendUsd: roundUsd(totals.spendUsd),
        computeUsd: roundUsd(totals.computeUsd),
        revenueUsd: roundUsd(totals.revenueUsd),
        refundsUsd: roundUsd(totals.refundsUsd),
      }
    }
    cursor = listed.nextCursor
  }
  refuse('store-failure', `The native ledger holds more than ${MAX_LEDGER_PAGES * LEDGER_PAGE_LIMIT} entries, so a total would be incomplete.`)
}
