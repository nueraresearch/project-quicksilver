import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { ENTITY_DIRECTORY_LIMIT } from './company-model.ts'
import { loadNativeCompany, loadNativeDecision, loadNativeDecisionList, toDecisionRow } from './native-reads.ts'

const HOST = { url: 'http://127.0.0.1:8788', token: 'native-console-token-1234567890' }

interface Routed {
  /** Path prefix (no query) → JSON body. */
  routes: Record<string, unknown>
  calls: string[]
}

function fetching(routes: Record<string, unknown>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = []
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    calls.push(url.pathname + url.search)
    const match = Object.keys(routes).find((prefix) => url.pathname === prefix)
    if (match === undefined) throw new Error(`unexpected native host read: ${url.pathname}`)
    return new Response(JSON.stringify(routes[match]), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { fetch: fetcher, calls }
}

const decisionRecord = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  type: 'decision',
  tenantId: 'tenant-northforge',
  createdAt: '2026-09-01T00:00:00.000Z',
  fields: {
    title: `Decision ${id}`,
    description: 'Adjust the CNC parameter',
    status,
    kind: 'plan',
    proposedBy: 'entity-engineering-agent',
    proposal: {
      actorId: 'entity-engineering-agent',
      capabilityId: 'cap-parameter-change',
      policyIds: ['policy-operations-17'],
      evidenceIds: ['evidence-line-measurement'],
      description: 'Adjust the CNC parameter from 12 to 14',
    },
    authorization: null,
    approval: null,
    ...extra,
  },
})

test('the decision list reads the host page route and maps records to console rows', async () => {
  const fake = fetching({
    '/api/decisions/recent': {
      observedAt: '2026-09-01T00:00:01.000Z',
      hasMore: true,
      counts: { proposed: 1, approved: 2 },
      decisions: [decisionRecord('decision-a', 'proposed'), decisionRecord('decision-b', 'approved', { authorization: { recommendation: 'execute-autonomously' } })],
    },
  })

  const list = await loadNativeDecisionList(HOST, { statuses: ['proposed', 'approved'], limit: 2, before: '2026-09-02T00:00:00.000Z' }, fake.fetch)

  assert.equal(fake.calls.length, 1)
  const requested = new URL(`http://host${fake.calls[0]}`)
  assert.equal(requested.pathname, '/api/decisions/recent')
  assert.equal(requested.searchParams.get('status'), 'proposed,approved')
  assert.equal(requested.searchParams.get('limit'), '2')
  assert.equal(requested.searchParams.get('before'), '2026-09-02T00:00:00.000Z')

  assert.equal(list.source, 'native')
  assert.equal(list.hasMore, true)
  assert.deepEqual(list.counts, { proposed: 1, approved: 2 })
  assert.equal(list.decisions[0]!.title, 'Decision decision-a')
  assert.equal(list.decisions[0]!.action, 'Adjust the CNC parameter from 12 to 14')
  assert.equal(list.decisions[0]!.requiredApproval, true)
  assert.equal(list.decisions[0]!.riskLevel, null, 'native records do not store kernel risk')
  assert.equal(list.decisions[1]!.requiredApproval, false, 'an autonomous kernel recommendation means no human approval')
})

test('a decision record with no approval evidence still reads as requiring a human', () => {
  const row = toDecisionRow(decisionRecord('decision-c', 'proposed'))
  assert.equal(row.requiredApproval, true)
  assert.equal(row.safetyDecision, null)
  assert.equal(row.createdAt, '2026-09-01T00:00:00.000Z')
})

test('decision detail comes from the host and names the fields it cannot serve', async () => {
  const fake = fetching({
    '/api/decisions/decision-a': {
      record: decisionRecord('decision-a', 'approved', {
        authorization: { authorized: true, recommendation: 'request-approval', reasons: ['Quality review requires a human.'] },
        approval: { approvedBy: 'entity-quality-lead', human: true },
      }),
    },
  })

  const detail = await loadNativeDecision(HOST, 'decision-a', 'entity-quality-lead', fake.fetch)

  assert.deepEqual(fake.calls, ['/api/decisions/decision-a'])
  assert.equal(detail.source, 'native')
  assert.equal(detail.status, 'approved')
  assert.equal(detail.requiredApproval, true)
  assert.equal(detail.safetyDecision, 'request-approval')
  assert.equal(detail.approvedByName, 'entity-quality-lead')
  assert.deepEqual(detail.viewer, { id: 'entity-quality-lead', soleOperator: false })
  assert.equal(detail.evidenceTitles, null, 'the host serves evidence ids, not titles, so no title is invented')
  // Sanity-only fields are explicitly absent, not invented.
  assert.equal(detail.riskLevel, null)
  assert.equal(detail.why, null)
  assert.equal(detail.policyChecks, null)
  assert.equal(detail.approvalFingerprint, null)
})

test('the company directory joins entities and capabilities from the host', async () => {
  const fake = fetching({
    '/api/entity': {
      type: 'entity',
      records: [
        {
          id: 'entity-engineering-agent',
          type: 'entity',
          fields: {
            name: 'Engineering Agent',
            kind: 'agent',
            departments: ['department-engineering'],
            capabilities: ['cap-parameter-change', 'cap-read-only-diagnostics'],
            reportsTo: 'entity-founder',
          },
        },
        { id: 'entity-founder', type: 'entity', fields: { name: 'Founder', kind: 'human', departments: ['department-engineering'] } },
      ],
    },
    '/api/capability': {
      type: 'capability',
      records: [
        { id: 'cap-parameter-change', type: 'capability', fields: { name: 'Process parameter change', resource: 'process', action: 'parameter-change', baseRiskLevel: 3, entities: ['entity-engineering-agent', 'entity-founder'] } },
        { id: 'cap-read-only-diagnostics', type: 'capability', fields: { name: 'Read-only diagnostics', resource: 'process', action: 'read', baseRiskLevel: 0, entities: ['entity-engineering-agent'] } },
      ],
    },
    '/api/department': {
      type: 'department',
      records: [{ id: 'department-engineering', type: 'department', fields: { name: 'Engineering' } }],
    },
  })

  const company = await loadNativeCompany(HOST, fake.fetch)

  assert.deepEqual([...fake.calls].sort(), ['/api/capability', '/api/department', '/api/entity'])
  assert.equal(company.source, 'native')
  assert.equal(company.total, 2)
  assert.equal(company.truncated, ENTITY_DIRECTORY_LIMIT < 2)
  const agent = company.entities.find((entity) => entity.id === 'entity-engineering-agent')
  assert.equal(agent?.entityType, 'agent')
  assert.equal(agent?.department, 'Engineering')
  assert.deepEqual(agent?.reportsTo, { id: 'entity-founder', name: 'Founder' })
  assert.deepEqual(agent?.capabilities, [
    { id: 'cap-parameter-change', name: 'Process parameter change' },
    { id: 'cap-read-only-diagnostics', name: 'Read-only diagnostics' },
  ])
  assert.deepEqual(company.capabilities.map((capability) => capability.name), ['Process parameter change', 'Read-only diagnostics'])
  assert.deepEqual(company.entities.map((entity) => entity.name), ['Engineering Agent', 'Founder'])
  assert.equal(company.capabilities[0]!.riskLevel, 3)
  assert.equal(company.capabilities[0]!.authorizedEntities, 2)
})

test('the host entity directory sorts by name then id before applying the cap', async () => {
  const records = Array.from({ length: ENTITY_DIRECTORY_LIMIT + 1 }, (_, index) => ({
    id: `entity-${String(index).padStart(4, '0')}`,
    type: 'entity',
    fields: {
      name: index === ENTITY_DIRECTORY_LIMIT ? 'Zeta' : `Entity ${String(index).padStart(4, '0')}`,
      kind: 'human',
    },
  }))
  const fake = fetching({
    '/api/entity': { type: 'entity', records },
    '/api/capability': { type: 'capability', records: [] },
    '/api/department': { type: 'department', records: [] },
  })

  const company = await loadNativeCompany(HOST, fake.fetch)
  assert.equal(company.total, ENTITY_DIRECTORY_LIMIT + 1)
  assert.equal(company.entities.length, ENTITY_DIRECTORY_LIMIT)
  assert.equal(company.truncated, true)
  assert.equal(company.entities[0]?.name, 'Entity 0000')
  assert.equal(company.entities.at(-1)?.name, `Entity ${String(ENTITY_DIRECTORY_LIMIT - 1).padStart(4, '0')}`)
})

test('the console read routes go through one seam and never name a backend', () => {
  for (const file of ['../app/api/decisions/route.ts', '../app/api/decisions/[id]/route.ts', '../app/api/entities/route.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    assert.match(source, /companyModelReads/, `${file} reads through the seam`)
    assert.equal(source.includes('sanity-client'), false, `${file} does not reach for Sanity directly`)
    assert.equal(source.includes("source: 'sanity'"), false, `${file} does not label a backend itself`)
  }

  const seam = readFileSync(new URL('./company-reads.ts', import.meta.url), 'utf8')
  assert.match(seam, /nativeCompanyReads/)
  assert.doesNotMatch(seam, /createSanityCompanyReads|sanity-company-reads/)
  assert.match(seam, /sanity-read-retired/)
})
