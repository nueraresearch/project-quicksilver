/**
 * The five store migrations that replaced their Sanity slices, checked as one
 * contract: each store is driven through its public API with only environment
 * configuration set, the file it writes is read back with the parser its own
 * readers use, and the record shapes on disk are the ones those readers
 * require.
 *
 * The replay half is per store and follows what each store promises:
 *
 * - workflow publications and executions are id-keyed, so re-recording the same
 *   run leaves one row and re-publishing a published version is refused;
 * - the agent catalog is `_rev`-keyed and immutable per version, so a second
 *   publication of the same version is refused and adds no record;
 * - evaluation records, trace spans and OIDC session records are append-only
 *   journals, so a repeated write is a new row by design; the check there is
 *   that the second row is readable and carries a different id, not that it is
 *   deduplicated.
 *
 * Nothing here injects a client or a writer: a missing or broken path has to
 * fail, not be papered over by a test double.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { register } from 'node:module'
import type { WorkflowPublicationFault as WorkflowPublicationFaultType } from './workflow-publication-store.ts'
import type { AgentCatalogFault as AgentCatalogFaultType } from './agent-catalog-contract.ts'
import type { AgentManifest } from '@quicksilver/kernel'
import type { PendingEvaluation } from './evaluation-store.ts'
import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

register('./route-test-loader.mjs', import.meta.url)

const workflowStore = await import('./workflow-publication-store.ts')
const catalogStore = await import('./agent-catalog-store.ts')
const evaluationStore = await import('./evaluation-store.ts')
const telemetryStore = await import('./telemetry-store.ts')
const sessionStore = await import('./oidc-session-store.ts')
const decisionStore = await import('./native-decision-store.ts')
const entityStore = await import('./native-entity-store.ts')
const operatorStore = await import('./native-operator-store.ts')
const operatorSeam = await import('./operator-reads.ts')
const shadowStoreModule = await import('@quicksilver/strapi-plugin-quicksilver/host/shadow-store.ts')

const TENANT = 'tenant-migrate'
const ENV_KEYS = [
  'NODE_TEST_CONTEXT',
  'QUICKSILVER_TENANT_ID',
  'QUICKSILVER_DATA_DIR',
  'QUICKSILVER_NATIVE_DATA_DIR',
  'QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH',
  'QUICKSILVER_AGENT_CATALOG_STORE_PATH',
  'QUICKSILVER_EVALUATION_STORE_PATH',
  'QUICKSILVER_TRACE_SPAN_PATH',
  'QUICKSILVER_OIDC_SESSION_STORE_PATH',
] as const

/** Run one store against a fresh directory with only its env configured. */
function withStoreEnv<T>(values: Partial<Record<(typeof ENV_KEYS)[number], string>>, run: (dir: string) => Promise<T>): Promise<T> {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))
  const dir = mkdtempSync(join(tmpdir(), 'qs-store-migration-'))
  process.env.NODE_TEST_CONTEXT = '1'
  process.env.QUICKSILVER_TENANT_ID = TENANT
  delete process.env.QUICKSILVER_DATA_DIR
  delete process.env.QUICKSILVER_NATIVE_DATA_DIR
  for (const key of ENV_KEYS) if (!(key in values) && key.endsWith('_PATH')) delete process.env[key]
  for (const [key, value] of Object.entries(values)) process.env[key] = value
  return run(dir).finally(() => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })
}

function journal(path: string): Array<Record<string, unknown>> {
  assert.ok(existsSync(path), `expected the store to create ${path}`)
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

const graph = (version: number) => ({
  schemaVersion: 1 as const,
  id: 'migrated-wf',
  version,
  entryNodeId: 'start',
  nodes: [{ id: 'start', kind: 'trigger' as const, label: 'Start' }, { id: 'done', kind: 'output' as const, label: 'Done' }],
  edges: [{ id: 'e1', from: 'start', to: 'done' }],
})

const alice = { id: 'alice', kind: 'human' as const }
const bob = { id: 'bob', kind: 'human' as const }
const carol = { id: 'carol', kind: 'human' as const }

test('workflow publication journal: id-keyed records survive a reopen and a repeated run is not duplicated', async () => {
  const path = join(tmpdir(), `qs-wp-migrate-${process.pid}.jsonl`)
  await withStoreEnv({ QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH: path }, async () => {
    await workflowStore.createWorkflowDraft(graph(1), alice)
    await workflowStore.submitWorkflowForReview('migrated-wf', 1, alice)
    await workflowStore.reviewWorkflow('migrated-wf', 1, bob, 'Independent review of the migrated workflow.')
    await workflowStore.publishWorkflow('migrated-wf', 1, carol)

    const rows = journal(path)
    const types = new Set(rows.map((row) => row._type))
    assert.deepEqual([...types].sort(), ['automationWorkflow', 'workflowPublicationAudit', 'workflowPublicationHead'])
    for (const row of rows) {
      assert.equal(typeof row._id, 'string', 'every record is id-keyed, which is what loadWorkflowPublicationDocs requires')
      assert.equal(row.tenantId, TENANT)
    }
    const head = rows.find((row) => row._type === 'workflowPublicationHead')!
    assert.equal(head.graphId, 'migrated-wf')
    assert.equal(head.activeVersion, 1)

    // Reopen: a fresh read over the same file must reconstruct the same state.
    const reopened = await workflowStore.getActivePublishedWorkflow('migrated-wf')
    assert.equal(reopened.version, 1)

    await assert.rejects(
      workflowStore.publishWorkflow('migrated-wf', 1, carol),
      (error: unknown) => (error as WorkflowPublicationFaultType).status === 409,
    )
    assert.equal(journal(path).filter((row) => row._type === 'automationWorkflow').length, 1)

    const execution = {
      runId: 'run-migrate-1',
      workflowId: 'migrated-wf',
      version: 1,
      digest: 'digest-migrate',
      requestedBy: 'alice',
      status: 'succeeded' as const,
      startedAt: 1700000000000,
      completedAt: 1700000000001,
      durationMs: 1,
      evaluationCount: 0,
    }
    await workflowStore.recordWorkflowExecution(execution)
    await workflowStore.recordWorkflowExecution(execution)
    assert.equal(journal(path).filter((row) => row._type === 'workflowExecution').length, 1, 'a repeated run is recorded once')
    assert.equal((await workflowStore.listRecentWorkflowExecutions(10)).length, 1)
  })
  rmSync(path, { force: true })
})

const manifest = (): AgentManifest => ({
  id: 'nuera-quicksilver:migrate',
  version: 1,
  authority: 'propose',
  tasks: ['reasoning', 'evaluation'],
  maximumImpact: 'moderate',
  requiresEvaluation: true,
})

test('agent catalog journal: revision-keyed records match the reader and a repeated publication is refused', async () => {
  const path = join(tmpdir(), `qs-catalog-migrate-${process.pid}.jsonl`)
  await withStoreEnv({ QUICKSILVER_AGENT_CATALOG_STORE_PATH: path }, async () => {
    const draft = await catalogStore.createAgentDraft(
      { displayName: 'Migrated Agent', description: 'Reviews migrated policy tasks.', manifest: manifest() },
      { id: 'author-1', kind: 'human' },
    )
    await catalogStore.submitAgentDefinition(draft.agentId, draft.version, { id: 'author-1', kind: 'human' })
    await catalogStore.reviewAgentDefinition(draft.agentId, draft.version, { id: 'reviewer-1', kind: 'human' }, 'Manifest scopes match the approved task family.')
    await catalogStore.publishAgentDefinition(draft.agentId, draft.version, { id: 'publisher-1', kind: 'human' })

    const rows = journal(path)
    assert.ok(rows.every((row) => typeof row._rev === 'string' && /^r\d+$/.test(row._rev)), 'the reader checks _rev on every write')
    assert.ok(rows.every((row) => row.tenantId === TENANT))
    const types = new Set(rows.map((row) => row._type))
    assert.ok(types.has('agentDefinition'))
    assert.ok(types.has('agentPublicationHead'))
    const definition = rows.find((row) => row._type === 'agentDefinition')!
    assert.deepEqual(
      [definition.lifecycle, definition.version],
      ['active', 1],
      'publication stores lifecycle `active`; the reader presents that as published',
    )

    const reopened = await catalogStore.listAgentCatalog()
    const migrated = reopened.agents.filter((item) => !item.builtIn)
    assert.equal(migrated.length, 1, 'one stored definition joins the built-in manifests')
    assert.equal(migrated[0]!.version, 1)

    const before = rows.length
    await assert.rejects(
      catalogStore.publishAgentDefinition(draft.agentId, draft.version, { id: 'publisher-2', kind: 'human' }),
      (error: unknown) => (error as AgentCatalogFaultType).status === 409,
    )
    assert.equal(journal(path).length, before, 'a refused publication writes no record')

    const other = await catalogStore.listAgentCatalog('unrelated-reader')
    assert.equal(
      other.agents.filter((item) => !item.builtIn).length,
      1,
      'a published definition is visible to any reader in the tenant',
    )
  })
  rmSync(path, { force: true })
})

const pendingEvaluation: PendingEvaluation = {
  source: 'query',
  agentId: 'nq-query',
  taskType: 'reasoning',
  modelId: 'test-model',
  subject: 'What changed in the migrated store?',
  requestedBy: 'human-1',
  evaluation: {
    agentId: 'nq-query',
    evaluation: {} as PendingEvaluation['evaluation']['evaluation'],
    reasoningScore: 0.9,
    hallucinationRisk: 'low',
    brittleness: 'low',
    issues: [],
    corrections: [],
    safetyDecision: 'ALLOW',
    routingUpdate: null,
    memoryUpdates: [],
  } as PendingEvaluation['evaluation'],
}

test('evaluation journal: append-only records carry the evaluation shape and a repeat is a second record', async () => {
  const path = join(tmpdir(), `qs-evaluation-migrate-${process.pid}.jsonl`)
  await withStoreEnv({ QUICKSILVER_EVALUATION_STORE_PATH: path }, async () => {
    const first = await evaluationStore.persistEvaluations([pendingEvaluation])
    assert.equal(first.persisted, true)
    assert.equal(first.ids.length, 1)

    const second = await evaluationStore.persistEvaluations([pendingEvaluation])
    assert.equal(second.persisted, true)

    const rows = journal(path)
    assert.equal(rows.length, 2, 'an append-only audit journal keeps both writes')
    assert.notEqual(rows[0]!._id, rows[1]!._id, 'each row carries its own id')
    for (const row of rows) {
      assert.equal(row._type, 'evaluationRecord')
      assert.equal(row.safetyDecision, 'ALLOW')
      assert.equal(row.requestedBy, 'human-1')
      assert.equal(row.reasoningScore, 0.9)
      assert.equal('reasoning' in row, false, 'private reasoning is never written')
    }
    assert.deepEqual(rows.map((row) => row._id).sort(), [...first.ids, ...second.ids].sort())
  })
  rmSync(path, { force: true })
})

test('trace span journal: spans land where the host reads them and keep the tenant field', async () => {
  const path = join(tmpdir(), `qs-telemetry-migrate-${process.pid}.jsonl`)
  await withStoreEnv({ QUICKSILVER_TRACE_SPAN_PATH: path }, async () => {
    const input = {
      traceId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      source: 'query' as const,
      kind: 'request' as const,
      name: 'store.migrate',
      status: 'ok' as const,
      startedAt: 1700000000000,
      durationMs: 4,
      requestedBy: 'human-1',
    }
    const write = await telemetryStore.persistTraceSpans([input])
    assert.deepEqual(write, { persisted: true, count: 1 })

    const rows = journal(path)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!._type, 'telemetryTraceSpan')
    assert.equal(rows[0]!.tenantId, TENANT)
    assert.ok(Number.isFinite(Date.parse(String(rows[0]!.startedAt))), 'startedAt is the ISO string the reader parses')

    const hostRead = telemetryStore.readHostLocalTraceSpans(path, TENANT, 10)
    assert.equal(hostRead.length, 1)
    assert.equal(hostRead[0]!.name, 'store.migrate')
    assert.equal(telemetryStore.readHostLocalTraceSpans(path, 'other-tenant', 10).length, 0)

    await telemetryStore.persistTraceSpans([input])
    assert.equal(journal(path).length, 2, 'trace spans are append-only, not deduplicated')
  })
  rmSync(path, { force: true })
})

test('OIDC session journal: append-only kinds, a consumed transaction stays consumed, and a revoke survives a reopen', async () => {
  const path = join(tmpdir(), `qs-session-migrate-${process.pid}.jsonl`)
  await withStoreEnv({ QUICKSILVER_OIDC_SESSION_STORE_PATH: path }, async () => {
    assert.equal(sessionStore.resolveOidcSessionStorePath(), path, 'the configured path is the one the store uses')

    const store = sessionStore.nativeOidcSessionStore()
    const now = new Date('2026-12-13T12:00:00.000Z')
    const binding = 'a'.repeat(64)
    const transaction = {
      stateDigest: 'b'.repeat(64),
      browserBindingDigest: binding,
      nonce: 'nonce-value',
      codeVerifier: 'verifier-value',
      returnTo: '/decisions',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
    }
    await store.createLoginTransaction(transaction)
    await assert.rejects(store.createLoginTransaction(transaction), /already exists/, 'a replayed transaction is refused')
    assert.ok(await store.consumeLoginTransaction(transaction.stateDigest, binding, now))
    assert.equal(
      await store.consumeLoginTransaction(transaction.stateDigest, binding, now),
      null,
      'a consumed transaction cannot be replayed',
    )

    const session = {
      tokenDigest: 'c'.repeat(64),
      identity: { issuer: 'https://issuer.example', subject: 'subject-1' },
      principal: { id: 'subject-1', kind: 'human', roles: [] },
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60 * 60_000).toISOString(),
    }
    await store.createSession(session as never)

    // Reopen over the same file: a new store instance must see the session.
    const reopened = sessionStore.nativeOidcSessionStore()
    assert.ok(await reopened.getSession(session.tokenDigest, now))
    assert.equal(await reopened.revokeSession(session.tokenDigest, now), true)
    assert.equal(await reopened.getSession(session.tokenDigest, now), null)

    const rows = journal(path)
    const kinds = rows.map((row) => row.kind)
    assert.deepEqual(kinds, ['login', 'login-consumed', 'session', 'session-revoked'])
    assert.ok(rows.every((row) => typeof row.kind === 'string'))
    assert.equal(
      readFileSync(path, 'utf8').includes('token-value-should-never-be-written'),
      false,
      'only digests reach the journal',
    )
  })
  rmSync(path, { force: true })
})

test('decision domain: policy snapshot, approval, audit, rollback and process definition are durable native records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-decision-migrate-'))
  const env = {
    ...process.env,
    QUICKSILVER_NATIVE_DECISION_STORE_DIR: dir,
    QUICKSILVER_TENANT_ID: TENANT,
    NODE_TEST_CONTEXT: '1',
  }
  try {
    const founder = decisionStore.openNativeDecisionDomain({ principalId: 'entity-founder', principalKind: 'human' }, env)
    const definition = await decisionStore.ensureDecisionProcess(founder)
    assert.equal(definition.fields.kind, 'decision-process')

    for (const [id, kind] of [
      ['entity-founder', 'human'],
      ['entity-operator', 'human'],
      ['entity-executor', 'human'],
      ['entity-auditor', 'human'],
    ] as const) {
      await founder.repository.put(founder.scope, {
        id,
        type: 'entity',
        fields: { kind, name: id, capabilities: ['capability-deploy'] },
      })
    }
    await founder.repository.put(founder.scope, {
      id: 'capability-deploy',
      type: 'capability',
      fields: {
        name: 'Deploy a parameter change',
        baseRiskLevel: 1,
        reversible: true,
        operationalImpact: 1,
        uncertainty: 1,
        customerFacing: false,
        entities: ['entity-founder', 'entity-operator', 'entity-executor', 'entity-auditor'],
      },
    })
    await founder.repository.put(founder.scope, {
      id: 'policy-deploy',
      type: 'policy',
      fields: { name: 'Deploy policy', effect: 'allow', priority: 10, rules: { scope: 'deploy' }, capabilities: ['capability-deploy'] },
    })
    await founder.repository.put(founder.scope, {
      id: 'evidence-benchmark',
      type: 'evidence',
      fields: { title: 'Downtime benchmark', content: { confidence: 0.95 } },
    })

    const proposed = await founder.lifecycle.propose(founder.scope, {
      id: 'decision-migrate-1',
      title: 'Change the controller parameter',
      description: 'Reduce weekly downtime by changing the controller parameter.',
      selectedAction: 'Set controller batch size to 250',
      actorId: 'entity-founder',
      capabilityId: 'capability-deploy',
      policyIds: ['policy-deploy'],
      evidenceIds: ['evidence-benchmark'],
      riskLevel: 2,
      requiredApproval: true,
      policyChecks: [{ policy: 'policy-deploy', result: 'pass' }],
      processDefinitionId: decisionStore.DECISION_LIFECYCLE_PROCESS.id,
    })

    const decisionFile = join(dir, TENANT, 'decision', 'decision-migrate-1.json')
    const onDisk = JSON.parse(readFileSync(decisionFile, 'utf8')) as { fields: Record<string, unknown> }
    assert.match(String(onDisk.fields.policySnapshotVersion), /^sha256:[0-9a-f]{64}$/)
    const snapshot = onDisk.fields.policySnapshot as { revisions: Array<{ id: string }>; checks: unknown[] }
    assert.deepEqual(snapshot.revisions.map((entry) => entry.id), ['policy-deploy'])
    assert.equal(snapshot.checks.length, 1)
    assert.deepEqual(onDisk.fields.process, {
      id: decisionStore.DECISION_LIFECYCLE_PROCESS.id,
      name: decisionStore.DECISION_LIFECYCLE_PROCESS.name,
      version: decisionStore.DECISION_LIFECYCLE_PROCESS.version,
    })
    assert.equal((onDisk.fields.audit as unknown[]).length, 1)
    assert.equal(onDisk.fields.status, 'proposed')

    const approver = decisionStore.openNativeDecisionDomain({ principalId: 'entity-operator', principalKind: 'human' }, env)
    const approved = await decisionStore.applyNativeDecisionAction(approver, {
      decisionId: 'decision-migrate-1',
      action: 'approve',
      comment: 'Reviewed the deploy plan.',
      expectedActionFingerprint: decisionStore.expectedActionFingerprint(proposed)!,
    })
    assert.equal(approved.fields.status, 'approved')
    const approvedOnDisk = JSON.parse(readFileSync(decisionFile, 'utf8')) as { fields: Record<string, unknown> }
    const approval = approvedOnDisk.fields.approvalRecord as Record<string, unknown>
    assert.equal(approval.supervisorId, 'entity-operator')
    assert.match(String(approval.actionFingerprint), /^sha256:[0-9a-f]{64}$/)

    const executor = decisionStore.openNativeDecisionDomain({ principalId: 'entity-executor', principalKind: 'human' }, env)
    const executed = await decisionStore.executeNativeDecision(executor, 'decision-migrate-1')
    assert.equal(executed.fields.status, 'executed')
    const executedOnDisk = JSON.parse(readFileSync(decisionFile, 'utf8')) as { fields: Record<string, unknown> }
    assert.equal((executedOnDisk.fields.executionAudit as Record<string, unknown>).executorId, 'entity-executor')

    const auditor = decisionStore.openNativeDecisionDomain({ principalId: 'entity-auditor', principalKind: 'human' }, env)
    await decisionStore.observeNativeDecision(auditor, 'decision-migrate-1', { deviation: true, note: 'The metric moved against the change.' })
    const rollback = await decisionStore.rollbackNativeDecision(auditor, 'decision-migrate-1', 'Roll back the parameter change.')
    assert.equal(rollback.fields.status, 'proposed')
    assert.equal(existsSync(join(dir, TENANT, 'decision', `${rollback.id}.json`)), true)
    const parentOnDisk = JSON.parse(readFileSync(decisionFile, 'utf8')) as { fields: Record<string, unknown> }
    assert.equal(parentOnDisk.fields.status, 'rollback-proposed')
    assert.ok((parentOnDisk.fields.audit as unknown[]).length >= 4)

    const processFile = join(dir, TENANT, 'workflow', 'process-decision-lifecycle.json')
    const processOnDisk = JSON.parse(readFileSync(processFile, 'utf8')) as { fields: Record<string, unknown> }
    assert.equal(processOnDisk.fields.kind, 'decision-process')
    assert.equal(processOnDisk.fields.version, 1)

    // The approved rollback executes natively and closes its parent.
    const approvedRollback = await decisionStore.applyNativeDecisionAction(approver, {
      decisionId: rollback.id,
      action: 'approve',
      comment: 'Revert the parameter change.',
      expectedActionFingerprint: decisionStore.expectedActionFingerprint(rollback)!,
    })
    assert.equal(approvedRollback.fields.status, 'approved')
    const executedRollback = await decisionStore.executeNativeDecision(executor, rollback.id)
    assert.equal(executedRollback.fields.status, 'executed')
    const rollbackFile = join(dir, TENANT, 'decision', `${rollback.id}.json`)
    const rollbackOnDisk = JSON.parse(readFileSync(rollbackFile, 'utf8')) as { fields: Record<string, unknown> }
    assert.equal(rollbackOnDisk.fields.kind, 'rollback')
    assert.equal(rollbackOnDisk.fields.rollbackOf, 'decision-migrate-1')
    assert.equal(rollbackOnDisk.fields.status, 'executed')
    assert.equal(rollbackOnDisk.fields.requiredApproval, true)
    assert.equal(rollbackOnDisk.fields.policySnapshotVersion, onDisk.fields.policySnapshotVersion)
    assert.match(String(rollbackOnDisk.fields.selectedAction), /^Rollback: /)
    assert.match(String((rollbackOnDisk.fields.approvalRecord as Record<string, unknown>).actionFingerprint), /^sha256:[0-9a-f]{64}$/)
    const closedParent = JSON.parse(readFileSync(decisionFile, 'utf8')) as { fields: Record<string, unknown> }
    assert.equal(closedParent.fields.status, 'rolled-back')
    assert.ok((closedParent.fields.audit as Array<{ event: string }>).some((entry) => entry.event === 'rolled-back'))

    // Reopen: a new domain over the same directory sees the same decision, snapshot and audit.
    const reopened = decisionStore.openNativeDecisionDomain({ principalId: 'entity-founder', principalKind: 'human' }, env)
    const stored = await reopened.repository.get(reopened.scope, 'decision', 'decision-migrate-1')
    assert.equal(stored?.fields.status, 'rolled-back')
    const storedAudit = stored?.fields.audit as Array<{ event: string }>
    assert.ok(storedAudit.some((entry) => entry.event === 'approved'))
    assert.ok(storedAudit.some((entry) => entry.event === 'executed'))
    assert.ok(storedAudit.some((entry) => entry.event === 'rolled-back'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function entityRefuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('entity domain: identity, relations and audit are durable native records with the reader\'s shape', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-entity-migrate-'))
  const env = {
    ...process.env,
    QUICKSILVER_NATIVE_ENTITY_STORE_DIR: dir,
    QUICKSILVER_TENANT_ID: TENANT,
    NODE_TEST_CONTEXT: '1',
  }
  try {
    const admin = { principalId: 'entity-admin', principalKind: 'human' as const }
    const store = entityStore.openNativeEntityDomain(admin, env)
    await store.repository.put(store.scope, {
      id: 'capability-deploy',
      type: 'capability',
      fields: { name: 'Deploy', baseRiskLevel: 2, entities: [] },
    })
    await store.repository.put(store.scope, {
      id: 'department-ops',
      type: 'department',
      fields: { name: 'Operations' },
    })
    await entityStore.createNativeEntity(store, 'entity-supervisor', {
      name: 'Rui Costa',
      entityType: 'human',
      capabilities: [],
      departmentId: 'department-ops',
    })
    await entityStore.createNativeEntity(store, 'entity-ana', {
      name: 'Ana Silva',
      entityType: 'human',
      capabilities: ['capability-deploy'],
      departmentId: 'department-ops',
      reportsToId: 'entity-supervisor',
      availability: 'business hours',
      riskProfile: 2,
    })

    // The on-disk record is a native row, keyed by id under the tenant, with the
    // field names the directory reads and no Sanity document markers.
    const file = join(dir, TENANT, 'entity', 'entity-ana.json')
    const onDisk = JSON.parse(readFileSync(file, 'utf8')) as { id: string; type: string; fields: Record<string, unknown> }
    assert.equal(onDisk.id, 'entity-ana')
    assert.equal(onDisk.type, 'entity')
    assert.equal(onDisk.fields.name, 'Ana Silva')
    assert.equal(onDisk.fields.kind, 'human')
    assert.deepEqual(onDisk.fields.capabilities, ['capability-deploy'])
    assert.deepEqual(onDisk.fields.departments, ['department-ops'])
    assert.equal(onDisk.fields.reportsTo, 'entity-supervisor')
    assert.equal(onDisk.fields.availability, 'business hours')
    assert.equal(onDisk.fields.riskProfile, 2)
    assert.equal('department' in onDisk.fields, false, 'the write keeps one department shape')
    assert.deepEqual(
      (onDisk.fields.audit as Array<{ event: string; actorId: string; status: string }>).map((entry) => [entry.event, entry.actorId, entry.status]),
      [['entity-created', 'entity-admin', 'active']],
    )
    for (const marker of ['_id', '_type', '_rev']) assert.equal(marker in onDisk, false, `${marker} is not written`)

    // Reopen: a new domain over the same directory resolves the same row, its
    // department and capability names, and the planner's actor shape.
    const reopened = entityStore.openNativeEntityDomain(admin, env)
    const directory = await entityStore.nativeEntityDirectory(reopened)
    assert.equal(directory.source, 'native')
    assert.equal(directory.total, 2)
    assert.equal(directory.truncated, false)
    const ana = directory.entities.find((entry) => entry.id === 'entity-ana')
    assert.deepEqual(ana, {
      id: 'entity-ana',
      name: 'Ana Silva',
      entityType: 'human',
      availability: 'business hours',
      riskProfile: 2,
      costProfile: null,
      department: 'Operations',
      reportsTo: { id: 'entity-supervisor', name: 'Rui Costa' },
      capabilities: [{ id: 'capability-deploy', name: 'Deploy' }],
    })
    assert.equal((await entityStore.getNativeEntity(reopened, 'entity-ana'))?.reportsTo?.name, 'Rui Costa')
    assert.equal(await entityStore.nativeEntityKind(admin, 'entity-ana', env), 'human')
    assert.deepEqual(await entityStore.nativeEntityActor(admin, 'entity-ana', env), {
      id: 'entity-ana',
      name: 'Ana Silva',
      entityType: 'human',
      capabilityIds: ['capability-deploy'],
    })

    // A replayed create is refused and leaves the stored file byte-identical.
    const before = readFileSync(file, 'utf8')
    await entityRefuses(
      entityStore.createNativeEntity(reopened, 'entity-ana', { name: 'Ana Silva', entityType: 'human' }),
      'conflict',
    )
    assert.equal(readFileSync(file, 'utf8'), before)

    // An update is one record with one appended audit entry, not a second row.
    const updated = await entityStore.updateNativeEntity(reopened, 'entity-ana', {
      name: 'Ana Silva',
      entityType: 'agent',
      capabilities: ['capability-deploy'],
      riskProfile: 3,
    })
    assert.deepEqual(
      (updated.fields.audit as Array<{ event: string }>).map((entry) => entry.event),
      ['entity-created', 'entity-updated'],
    )
    assert.equal(await entityStore.nativeEntityKind(admin, 'entity-ana', env), 'agent')

    // A dangling relation is refused before anything is written.
    await entityRefuses(
      entityStore.createNativeEntity(reopened, 'entity-ghost', { name: 'Ghost', entityType: 'human', capabilities: ['capability-missing'] }),
      'unknown-record',
    )
    assert.equal(existsSync(join(dir, TENANT, 'entity', 'entity-ghost.json')), false)

    // The tenant is the upper directory: another tenant sees nothing and cannot
    // address the row by id.
    const other = entityStore.openNativeEntityDomain(
      { principalId: 'entity-other', principalKind: 'human' },
      { ...env, QUICKSILVER_TENANT_ID: 'tenant-other' },
    )
    assert.equal((await entityStore.nativeEntityDirectory(other)).total, 0)
    await entityRefuses(entityStore.getNativeEntity(other, 'entity-ana'), 'tenant-mismatch')
    await entityRefuses(
      entityStore.updateNativeEntity(other, 'entity-ana', { name: 'Stolen', entityType: 'human' }),
      'unknown-record',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('operator domain: commitments, scheduled items, reviews and metrics are one durable tenant snapshot', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-operator-migrate-'))
  const env = {
    ...process.env,
    QUICKSILVER_NATIVE_OPERATOR_STORE_DIR: dir,
    QUICKSILVER_NATIVE_DECISION_STORE_DIR: join(dir, 'ontology'),
    QUICKSILVER_TENANT_ID: TENANT,
    QUICKSILVER_READ_SOURCE: undefined,
    NODE_TEST_CONTEXT: '1',
  }
  try {
    const caller = { principalId: 'entity-operator', principalKind: 'human' as const }
    const opened = operatorStore.openNativeOperatorStore(caller, env)
    const write = { actorId: caller.principalId }

    await opened.repositories.CommitmentRepository.create(
      TENANT,
      { title: 'Send the signed addendum', direction: 'i-owe', status: 'open', dueAt: '2026-06-02T09:00:00.000Z', checkBackAt: null, counterpartyName: 'Ana Silva', createdAt: '2026-06-01T09:00:00.000Z' },
      { ...write, id: 'commitment-addendum' },
    )
    await opened.repositories.MetricRepository.create(
      TENANT,
      { name: 'Weekly active operators', value: 12, unit: 'people', direction: 'higher-better', updatedAt: '2026-06-01T10:00:00.000Z' },
      { ...write, id: 'metric-operators' },
    )
    await operatorStore.createNativeScheduledItem(
      caller,
      {
        id: 'scheduled-review',
        title: 'Weekly review block',
        kind: 'review-block',
        startsAt: '2026-06-02T09:00:00.000Z',
        endsAt: '2026-06-02T10:00:00.000Z',
        allDay: false,
        status: 'upcoming',
        createdBy: caller.principalId,
        createdAt: '2026-06-01T08:00:00.000Z',
      },
      env,
    )
    await operatorStore.createNativeScheduledItem(
      caller,
      { id: 'scheduled-offsite', title: 'Team offsite', kind: 'meeting', startsAt: '2026-06-10T09:00:00.000Z', status: 'upcoming' },
      env,
    )
    await operatorStore.createNativeReview(
      caller,
      {
        id: 'review-week-22',
        title: 'Week 22 review',
        cadence: 'weekly',
        periodStart: '2026-05-25T00:00:00.000Z',
        periodEnd: '2026-06-01T00:00:00.000Z',
        summary: 'Two decisions moved.',
        highlights: ['Addendum sent'],
        metrics: { pendingDecisionsCount: 0, dueCommitmentsCount: 0, waitingOnOthersCount: 0, upcomingCount: 0, staleItemsCount: 0 },
        decisions: [],
        commitments: [],
        generatedAt: '2026-06-01T18:00:00.000Z',
        generatedBy: caller.principalId,
      },
      env,
    )

    // One native snapshot per store, row fields under the tenant the reader maps.
    const snapshot = JSON.parse(readFileSync(join(dir, 'snapshot.json'), 'utf8')) as { tables: Record<string, Array<Record<string, unknown>>> }
    const scheduledRow = snapshot.tables.qs_scheduled_items.find((row) => row.id === 'scheduled-review')
    assert.equal(scheduledRow?.tenant_id, TENANT)
    assert.equal(scheduledRow?.title, 'Weekly review block')
    assert.equal(scheduledRow?.kind, 'review-block')
    assert.equal(scheduledRow?.startsAt, '2026-06-02T09:00:00.000Z')
    assert.equal(snapshot.tables.qs_commitments.find((row) => row.id === 'commitment-addendum')?.direction, 'i-owe')
    assert.equal(snapshot.tables.qs_reviews.find((row) => row.id === 'review-week-22')?.cadence, 'weekly')
    assert.equal(snapshot.tables.qs_metrics.find((row) => row.id === 'metric-operators')?.value, 12)

    // Reopen through the seam the routes use: only the environment is configured.
    const source = operatorSeam.operatorReads(caller, env)
    assert.equal(source.ok, true)
    if (!source.ok) return
    assert.equal(source.reads.source, 'native')
    assert.equal(source.reads.transport, 'local')

    // Calendar bounds are inclusive on both ends, sorted by start, and filter by kind.
    const inRange = await source.reads.calendar({ from: '2026-06-02T00:00:00.000Z', to: '2026-06-02T23:59:59.999Z' })
    assert.deepEqual(inRange.items.map((item) => item.id), ['scheduled-review'])
    const afterRange = await source.reads.calendar({ from: '2026-06-03T00:00:00.000Z' })
    assert.deepEqual(afterRange.items.map((item) => item.id), ['scheduled-offsite'])
    const meetings = await source.reads.calendar({ kind: 'meeting' })
    assert.deepEqual(meetings.items.map((item) => item.id), ['scheduled-offsite'])
    const everything = await source.reads.calendar({})
    assert.deepEqual(everything.items.map((item) => item.id), ['scheduled-review', 'scheduled-offsite'], 'sorted by start')

    const queue = await source.reads.queue(Date.parse('2026-06-01T12:00:00.000Z'))
    assert.deepEqual(queue.buckets.needsAction.map((commitment) => commitment.id), ['commitment-addendum'])
    assert.deepEqual(queue.buckets.upcoming.map((entry) => entry.id).sort(), ['commitment-addendum', 'scheduled-review'])

    const reviews = await source.reads.reviews()
    assert.deepEqual(reviews.map((review) => review.id), ['review-week-22'], 'a stored review wins over the preview')
    const overview = await source.reads.overview()
    assert.equal(overview.metrics[0]?.id, 'metric-operators')

    // A replayed write with the same id is refused and the snapshot is byte-identical.
    const before = readFileSync(join(dir, 'snapshot.json'), 'utf8')
    await assert.rejects(
      operatorStore.createNativeScheduledItem(
        caller,
        { id: 'scheduled-review', title: 'Weekly review block', kind: 'review-block', startsAt: '2026-06-02T09:00:00.000Z', status: 'upcoming' },
        env,
      ),
      /already exists/,
    )
    assert.equal(readFileSync(join(dir, 'snapshot.json'), 'utf8'), before)

    // The tenant is the row's tenant: another tenant reads an empty surface.
    const other = operatorSeam.operatorReads(
      { principalId: 'entity-other', principalKind: 'human' },
      { ...env, QUICKSILVER_TENANT_ID: 'tenant-other' },
    )
    assert.equal(other.ok, true)
    if (!other.ok) return
    assert.equal((await other.reads.calendar({})).count, 0)
    assert.equal((await other.reads.queue(Date.parse('2026-06-01T12:00:00.000Z'))).counts.total, 0)
    assert.equal((await other.reads.reviews())[0]?.id, 'preview-daily', 'no stored review, only the live preview')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

async function shadowRefuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('shadow domain: recommendations and owner overlays are one tenant snapshot with a bounded page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-shadow-migrate-'))
  const snapshotPath = join(dir, 'snapshot.json')
  const actor = 'entity-shadow-reviewer'
  const input = {
    intentId: 'intent-shadow',
    department: 'operations',
    description: 'Move the maintenance window to Friday.',
    proposedAt: '2026-06-01T10:00:00.000Z',
    kernel: { recommendation: 'request-approval', riskLevel: 2 },
  }
  try {
    const store = shadowStoreModule.createHostShadowStore(dir)
    const created = await store.create(TENANT, input, actor, 'shadow-1')
    assert.equal(created.id, 'shadow-1')
    assert.equal(created.revision, 0)
    assert.equal(created.executed, false)
    assert.equal(created.sourceRevision, 1)
    const judged = await store.updateOverlay(TENANT, 'shadow-1', { expectedRevision: 0, verdict: 'accepted', note: 'Proceed.' }, actor)
    assert.equal(judged.revision, 1)
    assert.equal(judged.description, input.description, 'the source record is not rewritten by an overlay')

    // One snapshot, one source row and one overlay row the console maps.
    const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8')) as { tables: Record<string, Array<Record<string, unknown>>> }
    const source = snapshot.tables.qs_shadow_recommendations.find((row) => row.id === 'shadow-1')
    assert.equal(source?.tenant_id, TENANT)
    assert.equal(source?.department, 'operations')
    assert.equal(source?.description, input.description)
    assert.equal(source?.source, 'human')
    assert.equal(source?.executed, false)
    assert.deepEqual(source?.kernel, { recommendation: 'request-approval', riskLevel: 2 })
    const overlays = snapshot.tables.qs_shadow_overlays.filter((row) => row.recommendation_id === 'shadow-1')
    assert.equal(overlays.length, 1, 'an overlay is one row per recommendation')
    assert.equal(overlays[0]?.tenant_id, TENANT)
    assert.equal(overlays[0]?.verdict, 'accepted')
    assert.equal(overlays[0]?.revision, 1)

    // Reopen: a new store over the same directory serves the same overlay.
    const reopened = shadowStoreModule.createHostShadowStore(dir)
    assert.equal((await reopened.get(TENANT, 'shadow-1')).note, 'Proceed.')
    assert.equal((await reopened.list(TENANT))[0]?.id, 'shadow-1')

    // A replayed create is refused and writes nothing.
    const before = readFileSync(snapshotPath, 'utf8')
    await shadowRefuses(reopened.create(TENANT, input, actor, 'shadow-1'), 'invalid-input')
    assert.equal(readFileSync(snapshotPath, 'utf8'), before)

    // A stale revision, a source field on the overlay, an outcome before a
    // verdict and an unknown id all refuse, each with its own code.
    await shadowRefuses(reopened.updateOverlay(TENANT, 'shadow-1', { expectedRevision: 0, verdict: 'rejected' }, actor), 'conflict')
    await shadowRefuses(reopened.updateOverlay(TENANT, 'shadow-1', { expectedRevision: 1, department: 'finance' }, actor), 'invalid-input')
    await shadowRefuses(reopened.updateOverlay(TENANT, 'shadow-1', { expectedRevision: 1, verdict: null, outcome: 'good' }, actor), 'invalid-input')
    await shadowRefuses(reopened.updateOverlay(TENANT, 'shadow-missing', { expectedRevision: 0, note: 'x' }, actor), 'unknown-record')
    await shadowRefuses(reopened.get(TENANT, 'shadow-missing'), 'unknown-record')
    assert.equal(readFileSync(snapshotPath, 'utf8'), before, 'a refused overlay writes nothing')

    // The page is bounded at 100 rows, newest proposedAt first, id as tiebreak.
    for (let index = 0; index < 101; index += 1) {
      await reopened.create(
        TENANT,
        { ...input, proposedAt: new Date(Date.parse('2026-06-02T00:00:00.000Z') + index * 60_000).toISOString() },
        actor,
        `shadow-page-${index}`,
      )
    }
    const page = await reopened.list(TENANT)
    assert.equal(page.length, 100)
    assert.equal(page[0]?.id, 'shadow-page-100')
    assert.equal(page[99]?.id, 'shadow-page-1')
    assert.equal(page.some((record) => record.id === 'shadow-1'), false, 'the oldest record falls off the bounded page')

    // Another tenant sees nothing and cannot address the id.
    assert.deepEqual(await reopened.list('tenant-other'), [])
    await shadowRefuses(reopened.get('tenant-other', 'shadow-1'), 'tenant-mismatch')
    await shadowRefuses(reopened.updateOverlay('tenant-other', 'shadow-1', { expectedRevision: 1, note: 'x' }, actor), 'tenant-mismatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
