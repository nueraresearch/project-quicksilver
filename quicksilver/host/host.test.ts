import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNativeHost } from './server.ts'
import { digestToken, parseNativeHostConfig } from './config.ts'
import { registerPluginContentTypes } from './plugin.ts'
import { FileStore, MemoryStore, TenantRepository, type OntologyRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import type { AuthorizeFn } from '../engine/decisionLifecycle.ts'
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

test('rollback is proposed through the host by a different human after a deviation', async () => {
  const authorize: AuthorizeFn = () => ({ authorized: true, recommendation: 'request-approval' })
  const { host, url, repository } = await makeHost({ authorize })
  try {
    await proposedDecision(repository)
    await fetch(`${url}/api/decisions/decision-host/approve`, { method: 'POST', headers: bearer(TOKENS.quality) })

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
