import { test } from 'node:test'
import assert from 'node:assert/strict'

import { companyModelReads } from './company-reads.ts'
import { NativeHostError } from './native-host.ts'
import { nativeCompanyReads } from './native-company-reads.ts'
import { nativeHostFor, readSource } from './native-host.ts'

/**
 * The company-model read seam has one entity source now: the native store.
 * These cases prove the native adapter's row shapes, the 404 refusal, the
 * half-configured-host refusal and the retired Sanity refusal.
 */

const VIEWER = { id: 'entity-quality-lead' }
const KEY = `conformance-assertion-key-${'k'.repeat(32)}`
const TENANT = 'tenant-northforge'
const AT = '2026-09-01T00:00:00.000Z'

const counts = {
  proposed: 1,
  'awaiting-approval': 0,
  approved: 0,
  executed: 0,
  failed: 0,
  rejected: 0,
  'rollback-proposed': 0,
  'rolled-back': 0,
}

const nativeRecord = {
  id: 'decision-a',
  type: 'decision',
  tenantId: TENANT,
  createdAt: AT,
  fields: {
    title: 'Raise line pressure',
    description: 'Adjust the CNC parameter',
    status: 'proposed',
    kind: 'plan',
    proposedBy: 'entity-engineering-agent',
    proposal: {
      actorId: 'entity-engineering-agent',
      capabilityId: 'cap-parameter-change',
      description: 'Raise line pressure to 14 bar',
    },
    authorization: null,
  },
}

function scriptedNative(): typeof fetch {
  const routes: Record<string, unknown> = {
    '/api/decisions/recent': { observedAt: AT, hasMore: false, counts, decisions: [nativeRecord] },
    '/api/decisions/decision-a': { record: nativeRecord },
    '/api/entity': {
      type: 'entity',
      records: [{
        id: 'entity-engineering-agent',
        type: 'entity',
        fields: {
          name: 'Engineering Agent',
          kind: 'agent',
          departments: ['department-engineering'],
          capabilities: ['cap-parameter-change'],
        },
      }],
    },
    '/api/capability': {
      type: 'capability',
      records: [{
        id: 'cap-parameter-change',
        type: 'capability',
        fields: { name: 'Process parameter change', baseRiskLevel: 3, entities: ['entity-engineering-agent'] },
      }],
    },
    '/api/department': {
      type: 'department',
      records: [{ id: 'department-engineering', type: 'department', fields: { name: 'Engineering' } }],
    },
  }
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    const body = routes[url.pathname]
    if (body === undefined) throw new Error(`unexpected native read: ${url.pathname}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

const reads = nativeCompanyReads({ url: 'http://127.0.0.1:8788', token: 'service-token-0123456789' }, scriptedNative())

test('the native source produces the decision list row', async () => {
  const list = await reads.listDecisions({ statuses: ['proposed'], limit: 25 })
  assert.equal(list.source, 'native')
  assert.equal(list.hasMore, false)
  assert.deepEqual(list.counts, counts)
  assert.deepEqual(list.decisions, [{
    id: 'decision-a',
    title: 'Raise line pressure',
    action: 'Raise line pressure to 14 bar',
    status: 'proposed',
    riskLevel: null,
    requiredApproval: true,
    safetyDecision: null,
    requestedBy: 'entity-engineering-agent',
    createdAt: AT,
    kind: 'plan',
  }])
})

test('the native source produces the decision detail core and its documented gaps', async () => {
  const detail = await reads.getDecision('decision-a', VIEWER)
  assert.ok(detail)
  assert.equal(detail.id, 'decision-a')
  assert.equal(detail.question, 'Raise line pressure')
  assert.equal(detail.selectedAction, 'Raise line pressure to 14 bar')
  assert.equal(detail.status, 'proposed')
  assert.equal(detail.requiredApproval, true)
  assert.equal(detail.viewer.id, VIEWER.id)
  assert.equal(detail.viewer.soleOperator, false)
  assert.equal(detail.source, 'native')
  // The host serves evidence ids, not titles, and has no kernel arithmetic yet.
  assert.equal(detail.evidenceTitles, null)
  assert.equal(detail.policyChecks, null)
  assert.equal(detail.approvalFingerprint, null)
})

test('the native source produces the entity row and the capability catalog', async () => {
  const company = await reads.listCompany()
  assert.equal(company.source, 'native')
  assert.equal(company.total, 1)
  assert.equal(company.truncated, false)
  assert.equal(company.entities[0]?.id, 'entity-engineering-agent')
  assert.equal(company.entities[0]?.name, 'Engineering Agent')
  assert.equal(company.entities[0]?.entityType, 'agent')
  assert.equal(company.entities[0]?.department, 'Engineering')
  assert.deepEqual(company.entities[0]?.capabilities, [{ id: 'cap-parameter-change', name: 'Process parameter change' }])
  assert.deepEqual(company.capabilities.map((row) => row.id), ['cap-parameter-change'])
})

test('a missing decision is a 404 from the host, never fabricated', async () => {
  const notFound = nativeCompanyReads(
    { url: 'http://127.0.0.1:8788', token: 'service-token-0123456789' },
    (async () => new Response(JSON.stringify({ error: 'No decision', code: 'not-found' }), { status: 404 })) as unknown as typeof fetch,
  )
  await assert.rejects(
    () => notFound.getDecision('decision-zzz', VIEWER),
    (error: unknown) => error instanceof NativeHostError && error.status === 404,
  )
})

test('the seam refuses a half-configured host and never falls back to a shared identity', () => {
  const refused = companyModelReads({ principalId: 'entity-founder' }, { QUICKSILVER_NATIVE_API_URL: 'http://127.0.0.1:8788' })
  assert.equal(refused.ok, false)
  assert.equal(refused.ok ? 0 : refused.status, 503)
  assert.equal(refused.ok ? '' : refused.body.code, 'misconfigured')

  const source = readSource({
    QUICKSILVER_NATIVE_API_URL: 'http://127.0.0.1:8788',
    QUICKSILVER_NATIVE_ASSERTION_KEY: KEY,
    QUICKSILVER_TENANT_ID: TENANT,
  })
  assert.equal(source.kind, 'native')
  if (source.kind !== 'native') return

  const human = nativeHostFor(source, { principalId: 'entity-founder', principalKind: 'human' })
  const service = nativeHostFor(source, { principalId: 'entity-service', principalKind: 'service' })
  assert.equal(human.assertion?.principalId, 'entity-founder')
  assert.equal(human.assertion?.human, true)
  assert.equal(service.assertion?.principalId, 'entity-service')
  assert.equal(service.assertion?.human, false, 'only a verified human is marked human')
})

test('the retired Sanity read source is refused rather than served from a second store', () => {
  for (const selector of ['QUICKSILVER_READ_SOURCE', 'QUICKSILVER_DECISION_SOURCE', 'QUICKSILVER_ENTITY_SOURCE', 'QUICKSILVER_ENTITY_STORE', 'QUICKSILVER_OPERATOR_SOURCE', 'QUICKSILVER_OPERATOR_STORE']) {
    const retired = companyModelReads({ principalId: 'entity-founder' }, { [selector]: 'sanity' })
    assert.equal(retired.ok, false, selector)
    assert.equal(retired.ok ? 0 : retired.status, 503, selector)
    assert.equal(retired.ok ? '' : retired.body.code, 'sanity-read-retired', selector)
    assert.match(retired.ok ? '' : retired.body.error, /sanity is retired|adapter has been retired/i, selector)
  }
})
