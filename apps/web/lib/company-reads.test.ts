import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { SanityClient } from '@sanity/client'

import type { CompanyModelReads } from './company-model.ts'
import { companyModelReads } from './company-reads.ts'
import { NativeHostError } from './native-host.ts'
import { nativeCompanyReads } from './native-company-reads.ts'
import { nativeHostFor, readSource } from './native-host.ts'
import { sanityCompanyReads } from './sanity-company-reads.ts'

/**
 * One suite, two sources. Every assertion below runs against the Sanity adapter
 * and the native adapter with the same logical record, so the two cannot drift
 * silently while pages move across. Source-specific fields are asserted
 * separately rather than normalized away.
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

function scriptedSanity(): { client: Pick<SanityClient, 'fetch'>; calls: string[] } {
  const calls: string[] = []
  const fetch = async (query: string): Promise<unknown> => {
    calls.push(query)
    if (query.includes('"total": count(*[_type == "entity"])')) {
      return {
        total: 1,
        entities: [{
          id: 'entity-engineering-agent',
          name: 'Engineering Agent',
          entityType: 'agent',
          department: 'Engineering',
          reportsTo: null,
          capabilities: [{ id: 'cap-parameter-change', name: 'Process parameter change' }],
        }],
      }
    }
    if (query.includes('_id == $id')) {
      return {
        _id: 'decision-a',
        question: 'Raise line pressure',
        selectedAction: 'Raise line pressure to 14 bar',
        status: 'proposed',
        riskLevel: null,
        requiredApproval: true,
        safetyDecision: null,
        requestedBy: 'entity-engineering-agent',
        createdAt: AT,
        kind: 'plan',
        policyIds: [],
        evidenceTitles: ['Line measurement'],
      }
    }
    if (query.includes('count($statuses)')) {
      return [{
        _id: 'decision-a',
        question: 'Raise line pressure',
        selectedAction: 'Raise line pressure to 14 bar',
        status: 'proposed',
        riskLevel: null,
        requiredApproval: true,
        safetyDecision: null,
        requestedBy: 'entity-engineering-agent',
        createdAt: AT,
        kind: 'plan',
      }]
    }
    if (query.includes('"proposed": count(')) return counts
    return []
  }
  return { client: { fetch } as unknown as Pick<SanityClient, 'fetch'>, calls }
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

function scriptedNative(): { fetch: typeof fetch; calls: string[] } {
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
  const calls: string[] = []
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    calls.push(url.pathname)
    const body = routes[url.pathname]
    if (body === undefined) throw new Error(`unexpected native read: ${url.pathname}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetch: fetcher, calls }
}

function sources(): Array<{ name: string; reads: CompanyModelReads }> {
  const sanity = scriptedSanity()
  const native = scriptedNative()
  return [
    { name: 'sanity', reads: sanityCompanyReads(sanity.client) },
    { name: 'native', reads: nativeCompanyReads({ url: 'http://127.0.0.1:8788', token: 'service-token-0123456789' }, native.fetch) },
  ]
}

test('conformance: both sources produce the same decision list row', async () => {
  for (const { name, reads } of sources()) {
    const list = await reads.listDecisions({ statuses: ['proposed'], limit: 25 })
    assert.equal(list.source, name)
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
    }], `${name} row shape`)
  }
})

test('conformance: both sources agree on the decision detail core, and differ only where documented', async () => {
  for (const { name, reads } of sources()) {
    const detail = await reads.getDecision('decision-a', VIEWER)
    assert.ok(detail)
    assert.equal(detail.id, 'decision-a')
    assert.equal(detail.question, 'Raise line pressure')
    assert.equal(detail.selectedAction, 'Raise line pressure to 14 bar')
    assert.equal(detail.status, 'proposed')
    assert.equal(detail.requiredApproval, true)
    assert.equal(detail.viewer.id, VIEWER.id)
    // Neither source names a sole operator in this fixture; the native lifecycle
    // has no sole-operator override, so it reports false rather than claiming one.
    assert.equal(detail.viewer.soleOperator, false)
    assert.equal(detail.source, name)

    if (name === 'native') {
      // The host serves evidence ids, not titles, and has no kernel arithmetic yet.
      assert.equal(detail.evidenceTitles, null)
      assert.equal(detail.policyChecks, null)
      assert.equal(detail.approvalFingerprint, null)
    } else {
      assert.deepEqual(detail.evidenceTitles, ['Line measurement'])
      assert.equal(typeof detail.approvalFingerprint === 'string' || detail.approvalFingerprint === null, true)
    }
  }
})

test('conformance: both sources produce the same entity row, and only native serves capabilities', async () => {
  for (const { name, reads } of sources()) {
    const company = await reads.listCompany()
    assert.equal(company.source, name)
    assert.equal(company.total, 1)
    assert.equal(company.truncated, false)
    assert.equal(company.entities[0]?.id, 'entity-engineering-agent')
    assert.equal(company.entities[0]?.name, 'Engineering Agent')
    assert.equal(company.entities[0]?.entityType, 'agent')
    assert.equal(company.entities[0]?.department, 'Engineering')
    assert.deepEqual(company.entities[0]?.capabilities, [{ id: 'cap-parameter-change', name: 'Process parameter change' }])
    assert.equal(Array.isArray(company.capabilities), true)
    if (name === 'native') assert.equal(company.capabilities.length, 1)
    else assert.equal(company.capabilities.length, 0, 'the Sanity directory has no capability catalog')
  }
})

test('a missing decision is null from Sanity and a 404 from the host, never fabricated', async () => {
  const empty = sanityCompanyReads({ fetch: async () => null } as unknown as Pick<SanityClient, 'fetch'>)
  assert.equal(await empty.getDecision('decision-zzz', VIEWER), null)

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
