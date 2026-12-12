/**
 * Two tenants, one native data root, no external provider.
 *
 * The environment holds only PATH, HOME, NODE_ENV and the data directory. Into
 * that root the suite seeds decisions, entities, operator records, shadow
 * records and memory for two tenants, then reads every native read path for
 * each tenant and asserts:
 * - a tenant sees only its own rows, through the same read models the routes use;
 * - a record id owned by the other tenant is refused with `tenant-mismatch`,
 *   not returned as null and not answered with an empty list;
 * - a caller tenant that contradicts `QUICKSILVER_TENANT_ID` is refused before
 *   a store is opened;
 * - the separation is real: reading with the other tenant's caller does return
 *   the other tenant's rows, so a removed tenant filter fails this suite.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { createHostShadowStore } from '@quicksilver/strapi-plugin-quicksilver/host/shadow-store.ts'
import type { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

import { companyModelReads } from './company-reads.ts'
import { getNativeEntity, openNativeEntityDomain } from './native-entity-store.ts'
import { openNativeDecisionDomain } from './native-decision-store.ts'
import { openNativeOperatorStore } from './native-operator-store.ts'
import { resolveCallerTenant } from './native-tenant.ts'
import { operatorReads } from './operator-reads.ts'
import { shadowCreate, shadowGet, shadowOverview } from './native-shadow.ts'
import { productMemoryFor } from './product-memory.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

const ALPHA = 'tenant-alpha'
const BETA = 'tenant-beta'
const OWNER = 'entity-owner'

/** Only these variables exist: no Sanity, OIDC, SMTP or model configuration. */
function freshEnv(root: string) {
  return {
    PATH: process.env.PATH ?? '/usr/bin',
    HOME: process.env.HOME ?? tmpdir(),
    NODE_ENV: 'test',
    QUICKSILVER_NATIVE_DATA_DIR: root,
  }
}

const alphaCaller = { principalId: OWNER, principalKind: 'human' as const, tenantId: ALPHA }
const betaCaller = { principalId: OWNER, principalKind: 'human' as const, tenantId: BETA }

async function refuseCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error) {
    return String((error as QuicksilverRefusal).code ?? (error as { code?: unknown }).code ?? '')
  }
  assert.fail('the read should have refused')
}

test('two tenants share one root and each read path serves only its own records', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qs-tenant-isolation-'))
  roots.push(root)
  const env = freshEnv(root)
  assert.deepEqual(
    Object.keys(env).filter((key) => /SANITY|OIDC|SMTP|MODEL|OPENAI|ANTHROPIC|RESEND/.test(key)),
    [],
    'the suite must run with no provider or model variable',
  )

  // Decisions and entities, written through the same stores the routes use.
  for (const tenant of [ALPHA, BETA]) {
    const domain = openNativeDecisionDomain({ principalId: OWNER, tenantId: tenant }, env)
    await domain.repository.put(domain.scope, {
      id: `decision-${tenant}`,
      type: 'decision',
      fields: { title: `${tenant} decision`, status: 'proposed', selectedAction: `act for ${tenant}`, riskLevel: 2 },
    })
    const entities = openNativeEntityDomain({ principalId: OWNER, tenantId: tenant }, env)
    await entities.repository.put(entities.scope, {
      id: `entity-${tenant}`,
      type: 'entity',
      fields: { kind: 'human', name: `${tenant} person` },
    })
  }

  // Operator records: one commitment, one scheduled item, one review, one metric each.
  for (const tenant of [ALPHA, BETA]) {
    const opened = openNativeOperatorStore({ principalId: OWNER, tenantId: tenant }, env)
    const actor = { actorId: OWNER }
    await opened.repositories.CommitmentRepository.create(tenant, {
      title: `${tenant} commitment`, direction: 'i-owe', status: 'open', dueAt: '2026-06-02T00:00:00.000Z',
    }, { ...actor, id: `commitment-${tenant}` })
    await opened.repositories.ScheduledItemRepository.create(tenant, {
      title: `${tenant} calendar item`, kind: 'meeting', startsAt: '2026-06-03T09:00:00.000Z', status: 'upcoming',
    }, { ...actor, id: `scheduled-${tenant}` })
    await opened.repositories.OperatorReviewRepository.create(tenant, {
      title: `${tenant} review`, cadence: 'daily', periodStart: '2026-06-01T00:00:00.000Z',
      periodEnd: '2026-06-01T23:59:59.999Z', summary: `${tenant} summary`, highlights: [], metrics: {},
      decisions: [], commitments: [], generatedAt: '2026-06-02T00:00:00.000Z', generatedBy: OWNER,
    }, { ...actor, id: `review-${tenant}` })
    await opened.repositories.MetricRepository.create(tenant, {
      name: `${tenant} metric`, value: 10, unit: 'count',
    }, { ...actor, id: `metric-${tenant}` })
  }

  // Shadow records and memory, one per tenant.
  for (const tenant of [ALPHA, BETA]) {
    const caller = { principalId: OWNER, principalKind: 'human' as const, tenantId: tenant }
    await shadowCreate(caller, {
      department: 'operations',
      description: `${tenant} shadow recommendation`,
      kernel: { recommendation: 'request-approval', riskLevel: 2 },
    }, `shadow-${tenant}`, env)
  }
  const memoryRoot = join(root, 'memory')
  const previousMemoryDir = process.env.QUICKSILVER_MEMORY_DIR
  process.env.QUICKSILVER_MEMORY_DIR = memoryRoot
  try {
    await productMemoryFor(ALPHA, OWNER).addStated('notes', 'alpha-only memory', OWNER)
    await productMemoryFor(BETA, OWNER).addStated('notes', 'beta-only memory', OWNER)
  } finally {
    if (previousMemoryDir === undefined) delete process.env.QUICKSILVER_MEMORY_DIR
    else process.env.QUICKSILVER_MEMORY_DIR = previousMemoryDir
  }

  // ── Decisions and entities ────────────────────────────────────────────────
  const alphaReads = companyModelReads(alphaCaller, env)
  assert.equal(alphaReads.ok, true)
  if (!alphaReads.ok) return
  const list = await alphaReads.reads.listDecisions({ statuses: [], limit: 20 })
  assert.deepEqual(list.decisions.map((row) => row.id), [`decision-${ALPHA}`])
  const company = await alphaReads.reads.listCompany()
  assert.deepEqual(company.entities.map((row) => row.id), [`entity-${ALPHA}`])
  assert.equal(await refuseCode(alphaReads.reads.getDecision(`decision-${BETA}`, { id: OWNER })), 'tenant-mismatch')
  assert.equal(await alphaReads.reads.getDecision(`decision-${ALPHA}`, { id: OWNER }).then((row) => row?.id), `decision-${ALPHA}`)
  assert.equal(
    await refuseCode(getNativeEntity(openNativeEntityDomain(alphaCaller, env), `entity-${BETA}`)),
    'tenant-mismatch',
  )

  // ── Operator queue, calendar, reviews, dashboard ──────────────────────────
  const operator = operatorReads(alphaCaller, env)
  assert.equal(operator.ok, true)
  if (!operator.ok) return
  const queue = await operator.reads.queue(Date.parse('2026-06-02T12:00:00.000Z'))
  assert.deepEqual(queue.buckets.needsDecision.map((row) => row.id), [`decision-${ALPHA}`])
  assert.deepEqual(queue.buckets.needsAction.map((row) => row.id), [`commitment-${ALPHA}`])
  const calendar = await operator.reads.calendar({ from: '2026-06-01T00:00:00.000Z', to: '2026-06-30T00:00:00.000Z' })
  assert.deepEqual(calendar.items.map((row) => row.id), [`scheduled-${ALPHA}`])
  const reviews = await operator.reads.reviews()
  assert.deepEqual(reviews.map((row) => row.id), [`review-${ALPHA}`])
  const overview = await operator.reads.overview()
  assert.deepEqual(overview.decisionCounts, { total: 1, awaitingApproval: 1, approved: 0, executed: 0, blocked: 0, failed: 0 })
  assert.deepEqual(overview.metrics.map((row) => row.id), [`metric-${ALPHA}`])

  // ── Shadow and memory ─────────────────────────────────────────────────────
  const shadow = await shadowOverview(alphaCaller, env)
  assert.deepEqual(shadow.records.map((row) => row.id), [`shadow-${ALPHA}`])
  const shadowRefusal = await shadowGet(alphaCaller, `shadow-${BETA}`, env).then(
    () => null,
    (error: { code?: string }) => error,
  )
  assert.equal(shadowRefusal?.code, 'tenant-mismatch')
  process.env.QUICKSILVER_MEMORY_DIR = memoryRoot
  try {
    const alphaMemory = (await productMemoryFor(ALPHA, OWNER).all()).map((entry) => entry.text)
    assert.deepEqual(alphaMemory, ['alpha-only memory'])
    const betaMemory = (await productMemoryFor(BETA, OWNER).all()).map((entry) => entry.text)
    assert.deepEqual(betaMemory, ['beta-only memory'])
  } finally {
    if (previousMemoryDir === undefined) delete process.env.QUICKSILVER_MEMORY_DIR
    else process.env.QUICKSILVER_MEMORY_DIR = previousMemoryDir
  }

  // ── The control: the other tenant sees the other rows ─────────────────────
  const betaReads = companyModelReads(betaCaller, env)
  assert.equal(betaReads.ok, true)
  if (!betaReads.ok) return
  const betaList = await betaReads.reads.listDecisions({ statuses: [], limit: 20 })
  assert.deepEqual(betaList.decisions.map((row) => row.id), [`decision-${BETA}`], 'a removed tenant filter would show both rows here')
  const betaOperator = operatorReads(betaCaller, env)
  assert.equal(betaOperator.ok, true)
  if (!betaOperator.ok) return
  const betaQueue = await betaOperator.reads.queue(Date.parse('2026-06-02T12:00:00.000Z'))
  assert.deepEqual(betaQueue.buckets.needsDecision.map((row) => row.id), [`decision-${BETA}`])
  const betaShadow = await shadowOverview(betaCaller, env)
  assert.deepEqual(betaShadow.records.map((row) => row.id), [`shadow-${BETA}`])
})

test('a caller tenant that contradicts the deployment tenant is refused before a store opens', () => {
  const env = { QUICKSILVER_TENANT_ID: ALPHA }
  assert.equal(resolveCallerTenant(alphaCaller, env), ALPHA)
  try {
    resolveCallerTenant(betaCaller, env)
  } catch (error) {
    assert.equal((error as QuicksilverRefusal).code, 'tenant-mismatch')
    assert.match((error as Error).message, /belongs to tenant tenant-beta/)
    return
  }
  assert.fail('a caller from another tenant must be refused')
})

test('an unscoped caller is refused, and an absent record is still absent', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qs-tenant-isolation-'))
  roots.push(root)
  const env = freshEnv(root)
  try {
    resolveCallerTenant({}, env)
    assert.fail('a missing principal must be refused')
  } catch (error) {
    assert.equal((error as QuicksilverRefusal).code, 'unauthorized')
  }
  const domain = openNativeDecisionDomain({ principalId: OWNER, tenantId: ALPHA }, env)
  assert.equal(await domain.repository.getOwned(domain.scope, 'decision', 'decision-absent'), undefined)
  // A tenant id that would escape the root is refused, not normalised.
  const escaped = { principalId: OWNER, tenantId: '../beta' }
  try {
    resolveCallerTenant(escaped, env)
    assert.fail('a path-like tenant must be refused')
  } catch (error) {
    assert.equal((error as QuicksilverRefusal).code, 'invalid-input')
  }
  assert.ok(createHostShadowStore(root))
})
