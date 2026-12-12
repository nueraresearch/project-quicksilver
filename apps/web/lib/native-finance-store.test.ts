/**
 * The finance rollup reads the native money ledger.
 *
 * These cases prove:
 * - each kind is summed, with the recorded entry count;
 * - an empty tenant is zeros, never an invented total;
 * - another tenant sees none of this tenant's entries;
 * - a blank principal is refused.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

import { nativeLedgerTotals } from './native-finance-store.ts'
import { openNativeOperatorStore } from './native-operator-store.ts'

const root = mkdtempSync(join(tmpdir(), 'qs-native-finance-'))
after(() => rmSync(root, { recursive: true, force: true }))

const caller = { principalId: 'entity-finance' }

function envFor(tenantId = 'acme'): Record<string, string | undefined> {
  return { NODE_TEST_CONTEXT: '1', QUICKSILVER_TENANT_ID: tenantId, QUICKSILVER_NATIVE_DATA_DIR: root }
}

async function record(tenantId: string, kind: string, amountUsd: number): Promise<void> {
  const opened = openNativeOperatorStore(caller, envFor(tenantId))
  await opened.repositories.MoneyLedgerRepository.create(
    opened.tenantId,
    { runId: 'run-1', seq: amountUsd, kind, amountUsd, description: `${kind} entry` },
    { actorId: caller.principalId },
  )
}

test('every recorded kind is summed into the ledger totals', async () => {
  await record('acme', 'spend', 12.5)
  await record('acme', 'spend', 7.5)
  await record('acme', 'compute', 3.25)
  await record('acme', 'revenue', 100)
  await record('acme', 'refund', 2.5)

  assert.deepEqual(await nativeLedgerTotals(caller, envFor()), {
    entryCount: 5,
    spendUsd: 20,
    computeUsd: 3.25,
    revenueUsd: 100,
    refundsUsd: 2.5,
  })
})

test('a tenant with no entries is zeros, not an invented total', async () => {
  assert.deepEqual(await nativeLedgerTotals(caller, envFor('empty-tenant')), {
    entryCount: 0,
    spendUsd: 0,
    computeUsd: 0,
    revenueUsd: 0,
    refundsUsd: 0,
  })
})

test('the rollup reads only the caller tenant', async () => {
  await record('acme-private', 'revenue', 500)
  assert.equal((await nativeLedgerTotals(caller, envFor('acme-private'))).revenueUsd, 500)
  assert.equal((await nativeLedgerTotals(caller, envFor('acme-other'))).entryCount, 0)
})

test('a blank principal is refused instead of reading a default tenant', async () => {
  await assert.rejects(
    nativeLedgerTotals({ principalId: '' }, envFor()),
    (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'unauthorized',
  )
})
