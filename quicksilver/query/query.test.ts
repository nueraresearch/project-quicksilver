import { test } from 'node:test'
import assert from 'node:assert/strict'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import {
  findContradictions,
  getCapabilityGraph,
  getDecisionHistory,
  getEvidenceForMetric,
  getObjectiveTree,
  getWorkflowDAG,
} from './ontology.ts'
import { IDS, OTHER_TENANT_ID, seedOntology, seedScope } from '../testing/fixtures.ts'

const at = new Date('2026-09-01T00:00:00.000Z')

async function seeded() {
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  await seedOntology(repository)
  return { repository, scope: seedScope() }
}

async function refuses(promise: Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(promise, (error: unknown) => error instanceof QuicksilverRefusal && error.code === code)
}

test('the capability graph lists each capability with its holders and an edge per holding', async () => {
  const { repository, scope } = await seeded()
  const graph = await getCapabilityGraph(repository, scope)
  assert.deepEqual(graph.capabilities.map((node) => node.id), [IDS.capability, IDS.readOnlyCapability])
  assert.deepEqual(graph.capabilities[0].entityIds, [IDS.founder, IDS.engineeringAgent].sort())
  assert.deepEqual(graph.edges, [
    { entityId: IDS.engineeringAgent, capabilityId: IDS.capability },
    { entityId: IDS.founder, capabilityId: IDS.capability },
    { entityId: IDS.engineeringAgent, capabilityId: IDS.readOnlyCapability },
  ])
})

test('a capability that names an entity outside the tenant refuses instead of returning a partial graph', async () => {
  const { repository, scope } = await seeded()
  await repository.put(scope, { id: 'cap-dangling', type: 'capability', fields: { name: 'Dangling', entities: ['entity-missing'] } })
  await refuses(getCapabilityGraph(repository, scope), 'invalid-graph')
})

test('a valid workflow definition becomes a topological order with named entry and terminal states', async () => {
  const { repository, scope } = await seeded()
  const dag = await getWorkflowDAG(repository, scope, IDS.workflow)
  assert.equal(dag.initialState, 'diagnose')
  assert.deepEqual(dag.states, ['diagnose', 'approval', 'deploy', 'monitor'])
  assert.deepEqual(dag.order, ['diagnose', 'approval', 'deploy', 'monitor'])
  assert.deepEqual(dag.terminal, ['monitor'])
  assert.deepEqual(dag.transitions.map((transition) => transition.id), ['approval->deploy', 'deploy->monitor', 'diagnose->approval'])
})

test('a workflow with a cycle, a dangling transition or an unreachable state is refused', async () => {
  const { repository, scope } = await seeded()
  await repository.put(scope, { id: 'workflow-cycle', type: 'workflow', fields: { definition: { states: ['a', 'b'], transitions: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] } } })
  await refuses(getWorkflowDAG(repository, scope, 'workflow-cycle'), 'invalid-workflow')

  await repository.put(scope, { id: 'workflow-dangling', type: 'workflow', fields: { definition: { states: ['a'], transitions: [{ from: 'a', to: 'nowhere' }] } } })
  await refuses(getWorkflowDAG(repository, scope, 'workflow-dangling'), 'invalid-workflow')

  await repository.put(scope, {
    id: 'workflow-unreachable',
    type: 'workflow',
    fields: { definition: { initialState: 'a', states: ['a', 'b', 'c'], transitions: [{ from: 'a', to: 'b' }] } },
  })
  await refuses(getWorkflowDAG(repository, scope, 'workflow-unreachable'), 'invalid-workflow')

  await refuses(getWorkflowDAG(repository, scope, 'workflow-missing'), 'unknown-record')
})

test('the objective tree nests children, and a parent cycle with no root is still refused', async () => {
  const { repository, scope } = await seeded()
  await repository.put(scope, { id: 'objective-child', type: 'objective', fields: { title: 'Child objective', parentObjective: IDS.objective } })
  const tree = await getObjectiveTree(repository, scope)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].id, IDS.objective)
  assert.deepEqual(tree[0].children.map((child) => child.id), ['objective-child'])
  await refuses(getObjectiveTree(repository, scope, 'objective-missing'), 'unknown-record')

  await repository.put(scope, { id: 'objective-loop-a', type: 'objective', fields: { title: 'A', parentObjective: 'objective-loop-b' } })
  await repository.put(scope, { id: 'objective-loop-b', type: 'objective', fields: { title: 'B', parentObjective: 'objective-loop-a' } })
  await refuses(getObjectiveTree(repository, scope), 'invalid-graph')
})

test('evidence for a metric is tenant-scoped, ordered, and refuses an unknown metric', async () => {
  const { repository, scope } = await seeded()
  const evidence = await getEvidenceForMetric(repository, scope, IDS.metric)
  assert.deepEqual(evidence.map((record) => record.id), [IDS.measurement, IDS.otherMeasurement])

  const other = seedScope({ tenantId: OTHER_TENANT_ID, principalId: 'entity-other' })
  await repository.put(other, { id: 'metric-elsewhere', type: 'metric', fields: { name: 'Elsewhere' } })
  await repository.put(other, { id: 'evidence-elsewhere', type: 'evidence', fields: { kind: 'measurement', metric: 'metric-elsewhere' } })
  assert.deepEqual(await getEvidenceForMetric(repository, other, 'metric-elsewhere'), [
    (await repository.get(other, 'evidence', 'evidence-elsewhere')) as NonNullable<Awaited<ReturnType<typeof repository.get>>>,
  ])
  await refuses(getEvidenceForMetric(repository, scope, 'metric-elsewhere'), 'unknown-record')
})

test('decision history is ordered by when it was recorded and filters by status and kind', async () => {
  const start = Date.parse('2026-09-01T00:00:00.000Z')
  let index = 0
  const repository = new TenantRepository(new MemoryStore(), { now: () => new Date(start + index++ * 1000) })
  await seedOntology(repository)
  await repository.put(seedScope(), { id: 'decision-b', type: 'decision', fields: { status: 'approved', kind: 'plan', objectiveId: IDS.objective } })
  await repository.put(seedScope(), { id: 'decision-a', type: 'decision', fields: { status: 'proposed', kind: 'plan', objectiveId: IDS.objective } })
  await repository.put(seedScope(), { id: 'decision-c', type: 'decision', fields: { status: 'proposed', kind: 'rollback', objectiveId: 'objective-other' } })
  await repository.put(seedScope(), { id: 'decision-d', type: 'decision', fields: { status: 'approved', kind: 'plan', proposal: { objectiveId: IDS.objective } } })

  const history = await getDecisionHistory(repository, seedScope())
  assert.deepEqual(history.map((record) => record.id), ['decision-b', 'decision-a', 'decision-c', 'decision-d'])
  assert.deepEqual((await getDecisionHistory(repository, seedScope(), { status: 'proposed' })).map((record) => record.id), ['decision-a', 'decision-c'])
  assert.deepEqual((await getDecisionHistory(repository, seedScope(), { kind: 'rollback' })).map((record) => record.id), ['decision-c'])
  assert.deepEqual((await getDecisionHistory(repository, seedScope(), { objectiveId: IDS.objective })).map((record) => record.id), ['decision-b', 'decision-a', 'decision-d'])
})

test('findContradictions reports the same policy conflict the engine does', async () => {
  const { repository, scope } = await seeded()
  const conflicts = await findContradictions(repository, scope)
  assert.equal(conflicts.length, 1)
  assert.equal(conflicts[0].scope, 'production.parameter_changes')
  assert.equal(conflicts[0].resolution, 'higher-priority-wins')
  assert.equal(conflicts[0].winningPolicyId, IDS.allowPolicy)
})
