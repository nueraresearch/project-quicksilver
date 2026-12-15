import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNativeHost } from './server.ts'
import { digestToken, parseNativeHostConfig } from './config.ts'
import { mintAssertion } from './assertion.ts'
import { registerPluginContentTypes } from './plugin.ts'
import { FileStore, MemoryStore, TenantRepository, type OntologyRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import type { AuthorizeFn } from '../engine/decisionLifecycle.ts'
import { createKernelAuthorizer } from './kernel-authorize.ts'
import { IDS, OTHER_TENANT_ID, TENANT_ID, seedOntology, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

const TOKENS = {
  founder: `founder-native-${'f'.repeat(20)}`,
  operations: `operations-native-${'o'.repeat(20)}`,
  quality: `quality-native-${'q'.repeat(20)}`,
  agent: `agent-native-${'a'.repeat(20)}`,
  other: `other-native-${'b'.repeat(20)}`,
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

interface HostOptions {
  authorize?: AuthorizeFn
  maxBodyBytes?: number
  repository?: OntologyRepository
  seed?: boolean
  assertionKey?: string
  soleOperatorId?: string
}

async function makeHost(options: HostOptions = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'qs-native-host-'))
  const repository = options.repository ?? new TenantRepository(new MemoryStore(), { now: () => at })
  if (options.seed !== false) {
    await seedOntology(repository)
    await repository.put(seedScope({ tenantId: OTHER_TENANT_ID, principalId: 'entity-other' }), {
      id: 'policy-elsewhere',
      type: 'policy',
      fields: { name: 'Elsewhere policy', effect: 'allow', priority: 1, rules: { scope: 'elsewhere' } },
    })
  }
  const host = createNativeHost({
    config: {
      dataDir,
      tokens: [
        { digest: digestToken(TOKENS.founder), tenantId: TENANT_ID, principalId: IDS.founder, human: true },
        { digest: digestToken(TOKENS.operations), tenantId: TENANT_ID, principalId: IDS.operationsLead, human: true },
        { digest: digestToken(TOKENS.quality), tenantId: TENANT_ID, principalId: IDS.qualityLead, human: true },
        { digest: digestToken(TOKENS.agent), tenantId: TENANT_ID, principalId: IDS.engineeringAgent },
        { digest: digestToken(TOKENS.other), tenantId: OTHER_TENANT_ID, principalId: 'entity-other', human: true },
      ],
      ...(options.maxBodyBytes === undefined ? {} : { maxBodyBytes: options.maxBodyBytes }),
      ...(options.assertionKey === undefined ? {} : { assertionKey: options.assertionKey }),
      ...(options.soleOperatorId === undefined ? {} : { soleOperatorId: options.soleOperatorId }),
    },
    repository,
    ...(options.authorize === undefined ? {} : { authorize: options.authorize }),
  })
  const { url } = await host.listen(0)
  return { host, url, repository, dataDir }
}

async function proposedDecision(repository: OntologyRepository, id = 'decision-host'): Promise<void> {
  await repository.put(seedScope(), {
    id,
    type: 'decision',
    fields: {
      title: 'Host decision',
      description: 'Drift on the line',
      status: 'proposed',
      kind: 'plan',
      proposedBy: IDS.engineeringAgent,
      submittedBy: IDS.founder,
      proposal: {
        actorId: IDS.engineeringAgent,
        capabilityId: IDS.capability,
        policyIds: [IDS.denyPolicy],
        evidenceIds: [IDS.measurement],
      },
      policyIds: [IDS.denyPolicy],
      evidenceIds: [IDS.measurement],
      authorization: null,
      audit: [],
    },
  })
}

test('health is open, the API is not, and the plugin registered its content types', async () => {
  const { host, url } = await makeHost()
  try {
    const health = await fetch(`${url}/healthz`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { status: 'ok' })

    const ready = await fetch(`${url}/readyz`)
    assert.equal(ready.status, 200)
    assert.equal(((await ready.json()) as { status: string }).status, 'ready')

    const anonymous = await fetch(`${url}/api/content-types`)
    assert.equal(anonymous.status, 401)
    assert.equal(((await anonymous.json()) as { code: string }).code, 'unauthenticated')

    const wrong = await fetch(`${url}/api/content-types`, { headers: bearer('not-a-configured-token') })
    assert.equal(wrong.status, 401)

    const allowed = await fetch(`${url}/api/content-types`, { headers: bearer(TOKENS.founder) })
    const body = (await allowed.json()) as { contentTypes: Array<{ uid: string }> }
    assert.equal(allowed.status, 200)
    assert.equal(body.contentTypes.length, 10)
    assert.ok(body.contentTypes.some((entry) => entry.uid === 'plugin::quicksilver.decision'))
    assert.equal(JSON.stringify(body).includes(TOKENS.founder), false)
    assert.equal(JSON.stringify(body).includes('digest'), false)
  } finally {
    await host.close()
  }
})

test('repository routes serve the token tenant and cannot reach another tenant', async () => {
  const { host, url } = await makeHost()
  try {
    const list = await fetch(`${url}/api/policy`, { headers: bearer(TOKENS.founder) })
    assert.equal(((await list.json()) as { records: unknown[] }).records.length, 3)

    const one = await fetch(`${url}/api/policy/policy-ops-17`, { headers: bearer(TOKENS.founder) })
    assert.equal(((await one.json()) as { record: { id: string } }).record.id, IDS.denyPolicy)

    const missing = await fetch(`${url}/api/policy/policy-missing`, { headers: bearer(TOKENS.founder) })
    assert.equal(missing.status, 404)
    assert.equal(((await missing.json()) as { code: string }).code, 'not-found')

    const written = await fetch(`${url}/api/policy/policy-local`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { name: 'Local policy', effect: 'allow', priority: 2, rules: { scope: 'local' } } }),
    })
    const writtenBody = (await written.json()) as { record: { tenantId: string } }
    assert.equal(written.status, 200)
    assert.equal(writtenBody.record.tenantId, TENANT_ID)

    const foreignRead = await fetch(`${url}/api/policy/policy-local`, { headers: bearer(TOKENS.other) })
    assert.equal(foreignRead.status, 404)

    const foreignWrite = await fetch(`${url}/api/policy/policy-local`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.other), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { name: 'Elsewhere copy', effect: 'deny', priority: 1, rules: { scope: 'local' } } }),
    })
    assert.equal(((await foreignWrite.json()) as { record: { tenantId: string } }).record.tenantId, OTHER_TENANT_ID)

    const stillOwn = await fetch(`${url}/api/policy/policy-local`, { headers: bearer(TOKENS.founder) })
    assert.equal(((await stillOwn.json()) as { record: { fields: { name: string } } }).record.fields.name, 'Local policy')
  } finally {
    await host.close()
  }
})

test('queries and context are served from the same tenant-scoped repository', async () => {
  const { host, url } = await makeHost()
  try {
    const graph = (await (await fetch(`${url}/api/queries/capability-graph`, { headers: bearer(TOKENS.founder) })).json()) as {
      capabilities: unknown[]
      edges: unknown[]
    }
    assert.equal(graph.capabilities.length, 2)
    assert.equal(graph.edges.length, 3)

    const objectives = (await (await fetch(`${url}/api/queries/objective-tree`, { headers: bearer(TOKENS.founder) })).json()) as {
      objectives: unknown[]
    }
    assert.equal(objectives.objectives.length, 1)

    // The contradictions contract: the fixture's deny and allow policies share
    // one rule scope, and the higher priority wins rather than blocking.
    const conflicts = (await (await fetch(`${url}/api/queries/contradictions`, { headers: bearer(TOKENS.founder) })).json()) as {
      conflicts: Array<{ scope: string; blocking: boolean; resolution: string }>
    }
    assert.equal(conflicts.conflicts.length, 1)
    assert.equal(conflicts.conflicts[0]?.blocking, false)
    assert.equal(conflicts.conflicts[0]?.resolution, 'higher-priority-wins')

    // All six query routes stay inside the credential's tenant: the other
    // tenant holds one policy and no capability, objective or conflict.
    for (const path of ['capability-graph', 'contradictions', 'objective-tree']) {
      const foreign = (await (await fetch(`${url}/api/queries/${path}`, { headers: bearer(TOKENS.other) })).json()) as Record<
        string,
        unknown[]
      >
      for (const [key, value] of Object.entries(foreign)) {
        assert.deepEqual(value, [], `the other tenant sees no ${path}.${key} rows`)
      }
    }

    const dag = (await (
      await fetch(`${url}/api/queries/workflows/${IDS.workflow}/dag`, { headers: bearer(TOKENS.founder) })
    ).json()) as { initialState: string; terminal: string[] }
    assert.equal(dag.initialState, 'diagnose')
    assert.deepEqual(dag.terminal, ['monitor'])

    const evidence = (await (
      await fetch(`${url}/api/queries/metrics/${IDS.metric}/evidence`, { headers: bearer(TOKENS.founder) })
    ).json()) as { evidence: unknown[] }
    assert.equal(evidence.evidence.length, 2)

    const decisions = (await (await fetch(`${url}/api/decisions`, { headers: bearer(TOKENS.founder) })).json()) as {
      decisions: unknown[]
    }
    assert.deepEqual(decisions.decisions, [])

    const context = (await (
      await fetch(`${url}/api/context?policy=2&capability=1`, { headers: bearer(TOKENS.founder) })
    ).json()) as { sections: Array<{ type: string; total: number; truncated: boolean }>; provenance: unknown[] }
    const policy = context.sections.find((section) => section.type === 'policy')
    assert.equal(policy?.total, 3)
    assert.equal(policy?.truncated, true)
    assert.equal(context.sections.find((section) => section.type === 'capability')?.truncated, true)
    assert.ok(context.provenance.length > 0)
  } finally {
    await host.close()
  }
})

test('bad paths, bad bodies and bad methods refuse with a status and a code', async () => {
  const { host, url } = await makeHost({ maxBodyBytes: 64 })
  try {
    const type = await fetch(`${url}/api/not-a-type`, { headers: bearer(TOKENS.founder) })
    assert.equal(type.status, 400)
    assert.equal(((await type.json()) as { code: string }).code, 'invalid-input')

    const malformed = await fetch(`${url}/api/policy/policy-x`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: '{',
    })
    assert.equal(malformed.status, 400)

    const noFields = await fetch(`${url}/api/policy/policy-x`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'no fields' }),
    })
    assert.equal(noFields.status, 400)

    const limit = await fetch(`${url}/api/context?policy=-1`, { headers: bearer(TOKENS.founder) })
    assert.equal(limit.status, 400)

    const oversized = await fetch(`${url}/api/policy/policy-x`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { note: 'x'.repeat(200) } }),
    })
    assert.equal(oversized.status, 413)
    assert.equal(((await oversized.json()) as { code: string }).code, 'payload-too-large')

    const wrongMethod = await fetch(`${url}/api/policy/policy-ops-17`, { method: 'DELETE', headers: bearer(TOKENS.founder) })
    assert.equal(wrongMethod.status, 405)
    assert.equal(wrongMethod.headers.get('allow'), 'GET, PUT')

    const unknown = await fetch(`${url}/api/not/a/route`, { headers: bearer(TOKENS.founder) })
    assert.equal(unknown.status, 404)
  } finally {
    await host.close()
  }
})

test('approval is refused without a kernel adapter, without a human, or by the submitter', async () => {
  const withoutAdapter = await makeHost()
  try {
    await proposedDecision(withoutAdapter.repository)
    const refused = await fetch(`${withoutAdapter.url}/api/decisions/decision-host/approve`, {
      method: 'POST',
      headers: bearer(TOKENS.quality),
    })
    assert.equal(refused.status, 501)
    assert.equal(((await refused.json()) as { code: string }).code, 'not-configured')
  } finally {
    await withoutAdapter.host.close()
  }

  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval', reasons: ['policy requires a human'] })
  const { host, url, repository } = await makeHost({ authorize })
  try {
    await proposedDecision(repository)

    const agent = await fetch(`${url}/api/decisions/decision-host/approve`, { method: 'POST', headers: bearer(TOKENS.agent) })
    assert.equal(agent.status, 403)

    const submitter = await fetch(`${url}/api/decisions/decision-host/approve`, { method: 'POST', headers: bearer(TOKENS.founder) })
    assert.equal(submitter.status, 403)
    assert.equal(((await submitter.json()) as { code: string }).code, 'separation-of-duties')

    const approved = await fetch(`${url}/api/decisions/decision-host/approve`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.quality), 'content-type': 'application/json' },
      body: JSON.stringify({ justification: 'Reviewed the drift' }),
    })
    const approvedBody = (await approved.json()) as { decision: { fields: { status: string; approvedBy: string } } }
    assert.equal(approved.status, 200)
    assert.equal(approvedBody.decision.fields.status, 'approved')
    assert.equal(approvedBody.decision.fields.approvedBy, IDS.qualityLead)
  } finally {
    await host.close()
  }
})

test('a per-person assertion is the principal: separation of duties holds without a shared token', async () => {
  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })
  const assertionKey = `host-assertion-key-${'k'.repeat(32)}`
  const { host, url, repository } = await makeHost({ authorize, assertionKey })
  try {
    await proposedDecision(repository)
    await proposedDecision(repository, 'decision-sod')

    const APPROVE = '/api/decisions/decision-host/approve'
    const tokenFor = (principalId: string, human: boolean, overrides: Record<string, unknown> = {}): string =>
      mintAssertion({
        key: assertionKey,
        tenantId: TENANT_ID,
        principalId,
        human,
        method: 'POST',
        path: APPROVE,
        ...overrides,
      })

    const approve = (token: string, id = 'decision-host') =>
      fetch(`${url}/api/decisions/${id}/approve`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      })

    const approved = await approve(tokenFor(IDS.qualityLead, true))
    assert.equal(approved.status, 200)
    assert.equal(
      ((await approved.json()) as { decision: { fields: { approvedBy: string } } }).decision.fields.approvedBy,
      IDS.qualityLead,
    )

    // The submitter is refused when the identity comes from an assertion too.
    const self = await approve(
      tokenFor(IDS.founder, true, { path: '/api/decisions/decision-sod/approve' }),
      'decision-sod',
    )
    assert.equal(self.status, 403)
    assert.equal(((await self.json()) as { code: string }).code, 'separation-of-duties')

    // A principal the console did not verify as human cannot approve.
    assert.equal((await approve(tokenFor(IDS.engineeringAgent, false))).status, 403)

    // The claim is bound to one method and one path, so a read cannot become an approval.
    assert.equal((await approve(tokenFor(IDS.qualityLead, true, { method: 'GET', path: '/api/decisions/decision-host' }))).status, 401)
    assert.equal((await approve(tokenFor(IDS.qualityLead, true, { path: '/api/decisions/decision-sod/approve' }))).status, 401)
    assert.equal((await approve(tokenFor(IDS.qualityLead, true, { now: new Date(Date.now() - 10 * 60_000) }))).status, 401)
    assert.equal((await approve(tokenFor(IDS.qualityLead, true, { tenantId: 'tenant-unknown' }))).status, 401)
    const tampered = tokenFor(IDS.qualityLead, true)
    assert.equal((await approve(`${tampered.slice(0, -2)}xx`)).status, 401)

    // Reads work with the same per-person credential.
    const read = await fetch(`${url}/api/decisions/decision-host`, {
      headers: {
        authorization: `Bearer ${tokenFor(IDS.qualityLead, true, { method: 'GET', path: '/api/decisions/decision-host' })}`,
      },
    })
    assert.equal(read.status, 200)
  } finally {
    await host.close()
  }
})

test('rollback is proposed through the host by a different human after a deviation', async () => {
  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })
  const { host, url, repository } = await makeHost({ authorize })
  try {
    await proposedDecision(repository)
    await fetch(`${url}/api/decisions/decision-host/approve`, { method: 'POST', headers: bearer(TOKENS.quality) })
    const observed = await fetch(`${url}/api/decisions/decision-host/observe`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.operations), 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'Downtime rose after the change.', deviation: true }),
    })
    assert.equal(observed.status, 200)

    const rollback = await fetch(`${url}/api/decisions/decision-host/rollback`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.operations), 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Downtime rose after the change', evidenceId: IDS.otherMeasurement }),
    })
    const rollbackBody = (await rollback.json()) as {
      decision: { id: string; fields: { status: string; kind: string; rollbackOf: string } }
    }
    assert.equal(rollback.status, 200)
    assert.equal(rollbackBody.decision.id, 'rollback-decision-host')
    assert.equal(rollbackBody.decision.fields.kind, 'rollback')
    assert.equal(rollbackBody.decision.fields.rollbackOf, 'decision-host')

    const parent = (await (await fetch(`${url}/api/decisions/decision-host`, { headers: bearer(TOKENS.founder) })).json()) as {
      record: { fields: { status: string } }
    }
    assert.equal(parent.record.fields.status, 'rollback-proposed')

    const again = await fetch(`${url}/api/decisions/decision-host/rollback`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.operations), 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'Second opinion' }),
    })
    assert.equal(again.status, 409)

    await proposedDecision(repository, 'decision-host-2')
    await fetch(`${url}/api/decisions/decision-host-2/approve`, { method: 'POST', headers: bearer(TOKENS.quality) })
    await fetch(`${url}/api/decisions/decision-host-2/observe`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.operations), 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'Downtime rose after the change.', deviation: true }),
    })
    const approver = await fetch(`${url}/api/decisions/decision-host-2/rollback`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.quality), 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'The approver asking' }),
    })
    assert.equal(approver.status, 403)
    assert.equal(((await approver.json()) as { code: string }).code, 'separation-of-duties')
  } finally {
    await host.close()
  }
})

test('an entity is written and read natively, and a malformed entity is refused', async () => {
  const { host, url } = await makeHost()
  try {
    const created = await fetch(`${url}/api/entity`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'entity-native-write', fields: { name: 'Native Writer', entityType: 'agent' } }),
    })
    assert.equal(created.status, 201)

    const read = await fetch(`${url}/api/entity/entity-native-write`, { headers: bearer(TOKENS.founder) })
    assert.equal(read.status, 200)
    assert.equal(((await read.json()) as { record: { fields: { kind: string } } }).record.fields.kind, 'agent')

    const bad = await fetch(`${url}/api/entity`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'entity-bad', fields: { name: 'Bad', entityType: 'wizard' } }),
    })
    assert.equal(bad.status, 400)
    assert.equal((await fetch(`${url}/api/entity/entity-bad`, { headers: bearer(TOKENS.founder) })).status, 404)

    const updated = await fetch(`${url}/api/entity/entity-native-write`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { name: 'Native Writer 2', entityType: 'service' } }),
    })
    assert.equal(updated.status, 200)
    assert.equal(((await updated.json()) as { record: { fields: { kind: string } } }).record.fields.kind, 'service')

    const generated = await fetch(`${url}/api/entity`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { name: 'Generated Entity', entityType: 'service' } }),
    })
    assert.equal(generated.status, 201)
    const generatedId = ((await generated.json()) as { record: { id: string } }).record.id
    assert.match(generatedId, /^entity-[0-9a-f-]{36}$/)
    assert.equal((await fetch(`${url}/api/entity/${generatedId}`, { headers: bearer(TOKENS.founder) })).status, 200)

    const list = await fetch(`${url}/api/entity`, { headers: bearer(TOKENS.founder) })
    assert.equal(list.status, 200)
    const names = ((await list.json()) as { records: Array<{ fields: { name?: string } }> }).records.map((record) => record.fields.name)
    assert.deepEqual(names, [...names].sort((left, right) => String(left).localeCompare(String(right))))
    assert.deepEqual(names.filter((name) => name === 'Generated Entity' || name === 'Native Writer 2'), ['Generated Entity', 'Native Writer 2'])

    const badId = await fetch(`${url}/api/entity`, {
      method: 'POST',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ id: 7, fields: { name: 'Bad id', entityType: 'service' } }),
    })
    assert.equal(badId.status, 400)

    // The same id in another tenant is absent, never shared.
    assert.equal((await fetch(`${url}/api/entity/entity-native-write`, { headers: bearer(TOKENS.other) })).status, 404)
  } finally {
    await host.close()
  }
})

test('config and plugin registration refuse an unsafe host', async () => {
  const token = { digest: digestToken(TOKENS.founder), tenantId: TENANT_ID, principalId: IDS.founder }
  const refuseCode = (code: string) => (error: unknown) => error instanceof QuicksilverRefusal && error.code === code

  assert.throws(() => parseNativeHostConfig({ dataDir: 'data', tokens: [] }), refuseCode('invalid-input'))
  assert.throws(() => parseNativeHostConfig({ dataDir: 'data', tokens: [{ ...token, digest: 'plaintext' }] }), refuseCode('invalid-input'))
  assert.throws(() => parseNativeHostConfig({ dataDir: 'data', tokens: [{ ...token, tenantId: '../escape' }] }), refuseCode('invalid-input'))
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token, token] }),
    refuseCode('invalid-input'),
  )
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token], assertionKey: 'too-short' }),
    refuseCode('invalid-input'),
    'a short assertion key would let a console collapse everyone into one identity',
  )

  assert.throws(() => createNativeHost({ config: { dataDir: 'data', tokens: [] } }), refuseCode('invalid-input'))
  assert.equal(registerPluginContentTypes().length, 10)
})

test('the default file store persists what the host writes', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'qs-native-disk-'))
  const host = createNativeHost({
    config: {
      dataDir,
      tokens: [{ digest: digestToken(TOKENS.founder), tenantId: TENANT_ID, principalId: IDS.founder, human: true }],
    },
  })
  const { url } = await host.listen(0)
  try {
    const written = await fetch(`${url}/api/policy/policy-disk`, {
      method: 'PUT',
      headers: { ...bearer(TOKENS.founder), 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { name: 'Disk policy', effect: 'allow', priority: 1, rules: { scope: 'disk' } } }),
    })
    assert.equal(written.status, 200)

    const reloaded = await new TenantRepository(new FileStore(dataDir)).get(seedScope(), 'policy', 'policy-disk')
    assert.equal(reloaded?.fields.name, 'Disk policy')
    assert.equal(reloaded?.tenantId, TENANT_ID)
  } finally {
    await host.close()
  }
})

test('the console reads a paged, counted decision list from the host repository', async () => {
  const { host, url, repository } = await makeHost()
  try {
    const decision = (id: string, status: string, title: string) => ({
      id,
      type: 'decision' as const,
      fields: {
        title,
        description: 'Drift on the line',
        status,
        kind: 'plan',
        proposedBy: IDS.engineeringAgent,
        submittedBy: IDS.founder,
        proposal: { actorId: IDS.engineeringAgent, capabilityId: IDS.capability, policyIds: [IDS.denyPolicy], evidenceIds: [IDS.measurement] },
        policyIds: [IDS.denyPolicy],
        evidenceIds: [IDS.measurement],
        authorization: null,
        audit: [],
      },
    })
    await repository.put(seedScope(), decision('decision-a', 'proposed', 'First proposal'))
    await repository.put(seedScope(), decision('decision-b', 'proposed', 'Second proposal'))
    await repository.put(seedScope(), decision('decision-c', 'approved', 'Approved change'))

    const anonymous = await fetch(`${url}/api/decisions/recent`)
    assert.equal(anonymous.status, 401)

    const page = await fetch(`${url}/api/decisions/recent?limit=1`, { headers: bearer(TOKENS.founder) })
    const pageBody = (await page.json()) as { hasMore: boolean; counts: Record<string, number>; decisions: Array<{ id: string }> }
    assert.equal(page.status, 200)
    assert.equal(pageBody.decisions.length, 1)
    assert.equal(pageBody.hasMore, true)
    assert.equal(pageBody.counts.proposed, 2)
    assert.equal(pageBody.counts.approved, 1)
    assert.equal(pageBody.counts['awaiting-approval'], 0)

    const filtered = await fetch(`${url}/api/decisions/recent?status=approved`, { headers: bearer(TOKENS.founder) })
    const filteredBody = (await filtered.json()) as { decisions: Array<{ id: string; fields: { title: string } }>; counts: Record<string, number> }
    assert.deepEqual(filteredBody.decisions.map((record) => record.id), ['decision-c'])
    assert.equal(filteredBody.decisions[0]!.fields.title, 'Approved change')
    assert.equal(filteredBody.counts.proposed, 2, 'counts cover every status, not only the filter')

    const before = await fetch(`${url}/api/decisions/recent?before=2026-08-01T00:00:00.000Z`, { headers: bearer(TOKENS.founder) })
    assert.deepEqual(((await before.json()) as { decisions: unknown[] }).decisions, [])

    for (const search of ['status=bogus', 'status=proposed,approved,executed,failed,rejected', 'limit=0', 'limit=51', 'before=not-a-date']) {
      const refused = await fetch(`${url}/api/decisions/recent?${search}`, { headers: bearer(TOKENS.founder) })
      assert.equal(refused.status, 400, `${search} should be refused`)
    }
  } finally {
    await host.close()
  }
})

test('a real kernel authorization permits an approval and the record keeps the reasoning', async () => {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  const { host, url } = await makeHost({ repository, authorize: createKernelAuthorizer({ repository }) })
  try {
    await repository.put(seedScope(), {
      id: 'decision-kernel',
      type: 'decision',
      fields: {
        title: 'Kernel reviewed change',
        description: 'Drift on the line',
        status: 'proposed',
        kind: 'plan',
        proposedBy: IDS.engineeringAgent,
        submittedBy: IDS.founder,
        proposal: {
          actorId: IDS.engineeringAgent,
          capabilityId: IDS.capability,
          policyIds: [IDS.allowPolicy, IDS.reviewPolicy],
          evidenceIds: [IDS.benchmarkEvidence],
        },
        policyIds: [IDS.allowPolicy, IDS.reviewPolicy],
        evidenceIds: [IDS.benchmarkEvidence],
        authorization: null,
        audit: [],
      },
    })

    const approved = await fetch(`${url}/api/decisions/decision-kernel/approve`, {
      method: 'POST',
      headers: bearer(TOKENS.quality),
    })
    assert.equal(approved.status, 200)
    const body = (await approved.json()) as {
      decision: { fields: { status: string; authorization: { authorized: boolean; recommendation: string } } }
    }
    assert.equal(body.decision.fields.status, 'approved')
    assert.equal(body.decision.fields.authorization.authorized, true)
    assert.equal(body.decision.fields.authorization.recommendation, 'request-approval')
  } finally {
    await host.close()
  }
})

test('only the configured sole operator may approve their own decision, and only in writing', async () => {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })
  const { host, url } = await makeHost({ repository, authorize, soleOperatorId: IDS.founder })
  try {
    await proposedDecision(repository, 'decision-sole')
    const approve = (id: string, body?: unknown) =>
      fetch(`${url}/api/decisions/${id}/approve`, {
        method: 'POST',
        headers: bearer(TOKENS.founder),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })

    // Being the sole operator is not enough: the written justification is required.
    const silent = await approve('decision-sole')
    assert.equal(silent.status, 400)
    assert.equal(((await silent.json()) as { code: string }).code, 'invalid-input')

    const short = await approve('decision-sole', { justification: 'because I said so' })
    assert.equal(short.status, 400)

    const written = await approve('decision-sole', { justification: 'I am the only operator and I accept this risk in writing.' })
    assert.equal(written.status, 200)
    const writtenBody = (await written.json()) as { decision: { fields: { approval: { override?: string } } } }
    assert.equal(writtenBody.decision.fields.approval.override, 'sole-operator')

    // A different approver is still ordinary separation of duties, with no override.
    await proposedDecision(repository, 'decision-sole-2')
    const second = await fetch(`${url}/api/decisions/decision-sole-2/approve`, { method: 'POST', headers: bearer(TOKENS.quality) })
    assert.equal(second.status, 200)
    const secondBody = (await second.json()) as { decision: { fields: { approval: { override?: string } } } }
    assert.equal(secondBody.decision.fields.approval.override, undefined)
  } finally {
    await host.close()
  }
})

test('a transition checks If-Match and replays an Idempotency-Key once', async () => {
  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })
  const { host, url, repository } = await makeHost({ authorize })
  try {
    await proposedDecision(repository, 'decision-rev')
    const detail = await fetch(`${url}/api/decisions/decision-rev`, { headers: bearer(TOKENS.quality) })
    const { rev } = (await detail.json()) as { rev: string }
    assert.match(rev, /^[0-9a-f]{64}$/)
    assert.equal(detail.headers.get('etag'), `"${rev}"`)

    const approveUrl = `${url}/api/decisions/decision-rev/approve`
    const stale = await fetch(approveUrl, {
      method: 'POST',
      headers: { ...bearer(TOKENS.quality), 'if-match': '"stale"', 'idempotency-key': 'approve-key-0001' },
      body: JSON.stringify({ justification: 'Reviewed the evidence.' }),
    })
    assert.equal(stale.status, 412)

    const headers = { ...bearer(TOKENS.quality), 'if-match': `"${rev}"`, 'idempotency-key': 'approve-key-0001' }
    const approved = await fetch(approveUrl, { method: 'POST', headers, body: '{}' })
    assert.equal(approved.status, 200)
    const approvedBody = (await approved.json()) as {
      decision: { fields: { status: string; audit: unknown[] } }
      rev: string
    }
    assert.equal(approvedBody.decision.fields.status, 'approved')
    const auditLength = approvedBody.decision.fields.audit.length

    const replay = await fetch(approveUrl, { method: 'POST', headers, body: '{}' })
    assert.equal(replay.status, 200)
    const replayBody = (await replay.json()) as { replay?: boolean; decision: { fields: { status: string; audit: unknown[] } } }
    assert.equal(replayBody.replay, true)
    assert.equal(replayBody.decision.fields.audit.length, auditLength, 'a replay must not append audit entries')

    const executeUrl = `${url}/api/decisions/decision-rev/execute`
    const staleExecute = await fetch(executeUrl, {
      method: 'POST',
      headers: { ...bearer(TOKENS.quality), 'if-match': `"${rev}"` },
    })
    assert.equal(staleExecute.status, 412)

    const executed = await fetch(executeUrl, {
      method: 'POST',
      headers: { ...bearer(TOKENS.quality), 'if-match': `"${approvedBody.rev}"` },
    })
    assert.equal(executed.status, 200)

    const observed = await fetch(`${url}/api/decisions/decision-rev/observe`, {
      method: 'POST',
      headers: bearer(TOKENS.quality),
      body: JSON.stringify({ note: 'The line held steady for one shift.', deviation: false }),
    })
    assert.equal(observed.status, 200)
    const observedBody = (await observed.json()) as {
      decision: { fields: { observations: unknown[]; audit: Array<{ event: string }> } }
    }
    assert.equal(observedBody.decision.fields.observations.length, 1)
    assert.ok(observedBody.decision.fields.audit.some((entry) => entry.event === 'observed'))

    const again = await fetch(executeUrl, { method: 'POST', headers: bearer(TOKENS.quality) })
    assert.equal(again.status, 409)
  } finally {
    await host.close()
  }
})

test('rejecting a rollback proposal restores the decision, and resume withdraws one', async () => {
  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })
  const { host, url, repository } = await makeHost({ authorize })
  try {
    const statusOf = async (id: string): Promise<string> => {
      const response = await fetch(`${url}/api/decisions/${id}`, { headers: bearer(TOKENS.quality) })
      return ((await response.json()) as { record: { fields: { status: string } } }).record.fields.status
    }
    const rollbackRequest = (id: string) =>
      fetch(`${url}/api/decisions/${id}/rollback`, {
        method: 'POST',
        headers: bearer(TOKENS.operations),
        body: JSON.stringify({ reason: 'A deviation was observed on the line.' }),
      })
    const observeDeviation = (id: string) =>
      fetch(`${url}/api/decisions/${id}/observe`, {
        method: 'POST',
        headers: bearer(TOKENS.operations),
        body: JSON.stringify({ note: 'A deviation was observed on the line.', deviation: true }),
      })

    await proposedDecision(repository, 'decision-rb')
    await fetch(`${url}/api/decisions/decision-rb/approve`, { method: 'POST', headers: bearer(TOKENS.quality) })
    // A rollback without an observed deviation is refused before anything is written.
    assert.equal((await rollbackRequest('decision-rb')).status, 409)
    assert.equal(await statusOf('decision-rb'), 'approved')
    assert.equal((await observeDeviation('decision-rb')).status, 200)
    assert.equal((await rollbackRequest('decision-rb')).status, 200)
    assert.equal(await statusOf('decision-rb'), 'rollback-proposed')

    const rejected = await fetch(`${url}/api/decisions/rollback-decision-rb/reject`, {
      method: 'POST',
      headers: bearer(TOKENS.quality),
      body: JSON.stringify({ reason: 'The measurement is within tolerance.' }),
    })
    assert.equal(rejected.status, 200)
    assert.equal(await statusOf('decision-rb'), 'approved')
    assert.equal(await statusOf('rollback-decision-rb'), 'rejected')

    await proposedDecision(repository, 'decision-rb-2')
    await fetch(`${url}/api/decisions/decision-rb-2/approve`, { method: 'POST', headers: bearer(TOKENS.quality) })
    assert.equal((await observeDeviation('decision-rb-2')).status, 200)
    assert.equal((await rollbackRequest('decision-rb-2')).status, 200)
    const resumed = await fetch(`${url}/api/decisions/decision-rb-2/resume`, { method: 'POST', headers: bearer(TOKENS.quality) })
    assert.equal(resumed.status, 200)
    assert.equal(await statusOf('decision-rb-2'), 'approved')
    assert.equal(await statusOf('rollback-decision-rb-2'), 'rejected')
  } finally {
    await host.close()
  }
})
