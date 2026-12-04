/**
 * Tenant-scoped queries over the native Quicksilver backend.
 *
 * Every function takes the repository and the caller's `TenantScope`; the
 * repository already refuses foreign records, and these queries additionally
 * refuse dangling relations and cycles rather than returning a partial graph.
 */

import { isPlainObject, refuse } from '../utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '../utils/types.ts'
import { assertId, type OntologyRepository } from '../repository/index.ts'
import { ContradictionEngine, type PolicyConflict } from '../engine/contradictionEngine.ts'

export interface CapabilityNode {
  id: string
  name: string
  resource?: string
  action?: string
  entityIds: string[]
}

export interface CapabilityGraph {
  capabilities: CapabilityNode[]
  edges: Array<{ entityId: string; capabilityId: string }>
}

export interface WorkflowTransition {
  id: string
  from: string
  to: string
  automatic: boolean
}

export interface WorkflowDag {
  workflowId: string
  initialState: string
  states: string[]
  transitions: WorkflowTransition[]
  /** Deterministic topological order (ties broken by id). */
  order: string[]
  terminal: string[]
}

export interface ObjectiveNode {
  id: string
  title: string
  status: string
  children: ObjectiveNode[]
}

function stringField(record: OntologyRecord, key: string): string | undefined {
  const value = record.fields[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function idList(record: OntologyRecord, key: string): string[] {
  const value = record.fields[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    refuse('invalid-input', `${record.type} ${record.id} has a malformed ${key} relation.`)
  }
  return value as string[]
}

const byId = (a: { id: string }, b: { id: string }): number => a.id.localeCompare(b.id)

export async function getCapabilityGraph(repository: OntologyRepository, scope: TenantScope): Promise<CapabilityGraph> {
  const [capabilities, entities] = await Promise.all([
    repository.list(scope, 'capability'),
    repository.list(scope, 'entity'),
  ])
  const entityIds = new Set(entities.map((entity) => entity.id))
  const edges: CapabilityGraph['edges'] = []

  const nodes = capabilities.map((record) => {
    const held = idList(record, 'entities')
    for (const entityId of held) {
      if (!entityIds.has(entityId)) {
        refuse('invalid-graph', `Capability ${record.id} names entity ${entityId} that is not in tenant ${scope.tenantId}.`)
      }
      edges.push({ entityId, capabilityId: record.id })
    }
    return {
      id: record.id,
      name: stringField(record, 'name') ?? record.id,
      ...(stringField(record, 'resource') === undefined ? {} : { resource: stringField(record, 'resource') }),
      ...(stringField(record, 'action') === undefined ? {} : { action: stringField(record, 'action') }),
      entityIds: [...held].sort(),
    }
  })

  edges.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId) || a.entityId.localeCompare(b.entityId))
  return { capabilities: nodes.sort(byId), edges }
}

interface ParsedDefinition {
  states: string[]
  transitions: WorkflowTransition[]
  initialState?: string
}

function parseDefinition(record: OntologyRecord): ParsedDefinition {
  const definition = record.fields.definition
  if (!isPlainObject(definition)) refuse('invalid-workflow', `Workflow ${record.id} has no definition object.`)

  const rawStates = definition.states
  if (!Array.isArray(rawStates) || rawStates.length === 0) {
    refuse('invalid-workflow', `Workflow ${record.id} definition has no states.`)
  }
  const states = rawStates.map((state, index) => {
    if (typeof state === 'string' && state.trim() !== '') return state
    if (isPlainObject(state) && typeof state.id === 'string' && state.id.trim() !== '') return state.id
    refuse('invalid-workflow', `Workflow ${record.id} state ${index} has no id.`)
  })
  const seen = new Set<string>()
  for (const state of states) {
    if (seen.has(state)) refuse('invalid-workflow', `Workflow ${record.id} declares state ${state} twice.`)
    seen.add(state)
  }

  const rawTransitions = definition.transitions ?? []
  if (!Array.isArray(rawTransitions)) refuse('invalid-workflow', `Workflow ${record.id} transitions must be a list.`)
  const transitionIds = new Set<string>()
  const pairs = new Set<string>()
  const transitions = rawTransitions.map((entry, index) => {
    if (!isPlainObject(entry)) refuse('invalid-workflow', `Workflow ${record.id} transition ${index} is not an object.`)
    const from = entry.from
    const to = entry.to
    if (typeof from !== 'string' || !seen.has(from)) refuse('invalid-workflow', `Workflow ${record.id} transition ${index} starts at a state that is not declared.`)
    if (typeof to !== 'string' || !seen.has(to)) refuse('invalid-workflow', `Workflow ${record.id} transition ${index} ends at a state that is not declared.`)
    if (entry.automatic !== undefined && typeof entry.automatic !== 'boolean') {
      refuse('invalid-workflow', `Workflow ${record.id} transition ${index} has a non-boolean automatic flag.`)
    }
    const id = typeof entry.id === 'string' && entry.id.trim() !== '' ? entry.id : `${from}->${to}`
    if (transitionIds.has(id)) refuse('invalid-workflow', `Workflow ${record.id} declares transition ${id} twice.`)
    if (pairs.has(`${from}->${to}`)) refuse('invalid-workflow', `Workflow ${record.id} declares the transition ${from} -> ${to} twice.`)
    transitionIds.add(id)
    pairs.add(`${from}->${to}`)
    return { id, from, to, automatic: entry.automatic === true }
  })

  const initialState = definition.initialState === undefined ? undefined : definition.initialState
  if (initialState !== undefined && (typeof initialState !== 'string' || !seen.has(initialState))) {
    refuse('invalid-workflow', `Workflow ${record.id} names an initial state that is not declared.`)
  }

  return { states, transitions, ...(initialState === undefined ? {} : { initialState }) }
}

function assertAcyclic(workflowId: string, states: string[], transitions: WorkflowTransition[]): void {
  const outgoing = new Map<string, string[]>(states.map((state) => [state, []]))
  for (const transition of transitions) outgoing.get(transition.from)?.push(transition.to)

  const done = new Set<string>()
  const visiting = new Set<string>()
  const visit = (state: string, path: string[]): void => {
    if (done.has(state)) return
    if (visiting.has(state)) refuse('invalid-workflow', `Workflow ${workflowId} has a cycle: ${[...path, state].join(' -> ')}.`)
    visiting.add(state)
    for (const next of outgoing.get(state) ?? []) visit(next, [...path, state])
    visiting.delete(state)
    done.add(state)
  }
  for (const state of states) visit(state, [])
}

export async function getWorkflowDAG(repository: OntologyRepository, scope: TenantScope, workflowId: string): Promise<WorkflowDag> {
  const record = await repository.get(scope, 'workflow', assertId(workflowId, 'workflow id'))
  if (record === undefined) refuse('unknown-record', `Workflow ${workflowId} is not in tenant ${scope.tenantId}.`)

  const { states, transitions, initialState } = parseDefinition(record)
  assertAcyclic(record.id, states, transitions)

  const initial = initialState ?? states[0]
  const reached = new Set<string>([initial])
  const queue = [initial]
  while (queue.length > 0) {
    const state = queue.shift()
    if (state === undefined) break
    for (const transition of transitions) {
      if (transition.from !== state || reached.has(transition.to)) continue
      reached.add(transition.to)
      queue.push(transition.to)
    }
  }
  const unreachable = states.filter((state) => !reached.has(state))
  if (unreachable.length > 0) {
    refuse('invalid-workflow', `Workflow ${record.id} has states unreachable from ${initial}: ${unreachable.join(', ')}.`)
  }

  const indegree = new Map<string, number>(states.map((state) => [state, 0]))
  for (const transition of transitions) indegree.set(transition.to, (indegree.get(transition.to) ?? 0) + 1)
  const ready = states.filter((state) => (indegree.get(state) ?? 0) === 0).sort()
  const order: string[] = []
  while (ready.length > 0) {
    const state = ready.shift()
    if (state === undefined) break
    order.push(state)
    for (const transition of transitions) {
      if (transition.from !== state) continue
      const next = (indegree.get(transition.to) ?? 0) - 1
      indegree.set(transition.to, next)
      if (next === 0) ready.push(transition.to)
    }
    ready.sort()
  }

  const terminal = states.filter((state) => !transitions.some((transition) => transition.from === state)).sort()
  return {
    workflowId: record.id,
    initialState: initial,
    states: [...states],
    transitions: transitions.slice().sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to)),
    order,
    terminal,
  }
}

export async function getObjectiveTree(
  repository: OntologyRepository,
  scope: TenantScope,
  objectiveId?: string,
): Promise<ObjectiveNode[]> {
  const objectives = await repository.list(scope, 'objective')
  const byObjectiveId = new Map(objectives.map((objective) => [objective.id, objective]))

  const children = new Map<string, OntologyRecord[]>()
  const roots: OntologyRecord[] = []
  for (const objective of objectives) {
    const parent = stringField(objective, 'parentObjective')
    if (parent === undefined) {
      roots.push(objective)
      continue
    }
    if (!byObjectiveId.has(parent)) {
      refuse('invalid-graph', `Objective ${objective.id} names parent ${parent} that is not in tenant ${scope.tenantId}.`)
    }
    const siblings = children.get(parent) ?? []
    siblings.push(objective)
    children.set(parent, siblings)
  }

  // A parent cycle can exist with no root at all, so check every chain first.
  for (const objective of objectives) {
    const seen = new Set<string>()
    let cursor: string | undefined = objective.id
    while (cursor !== undefined) {
      if (seen.has(cursor)) refuse('invalid-graph', `Objective hierarchy has a cycle: ${[...seen, cursor].join(' -> ')}.`)
      seen.add(cursor)
      const current = byObjectiveId.get(cursor)
      if (current === undefined) break
      cursor = stringField(current, 'parentObjective')
    }
  }

  const build = (record: OntologyRecord): ObjectiveNode => ({
    id: record.id,
    title: stringField(record, 'title') ?? record.id,
    status: stringField(record, 'status') ?? 'draft',
    children: (children.get(record.id) ?? []).sort(byId).map(build),
  })

  if (objectiveId !== undefined) {
    const target = byObjectiveId.get(assertId(objectiveId, 'objective id'))
    if (target === undefined) refuse('unknown-record', `Objective ${objectiveId} is not in tenant ${scope.tenantId}.`)
    return [build(target)]
  }
  return roots.sort(byId).map(build)
}

export async function getEvidenceForMetric(
  repository: OntologyRepository,
  scope: TenantScope,
  metricId: string,
): Promise<OntologyRecord[]> {
  const id = assertId(metricId, 'metric id')
  const metric = await repository.get(scope, 'metric', id)
  if (metric === undefined) refuse('unknown-record', `Metric ${id} is not in tenant ${scope.tenantId}.`)
  const evidence = await repository.list(scope, 'evidence')
  return evidence
    .filter((record) => stringField(record, 'metric') === id)
    .sort((a, b) => (stringField(a, 'observedAt') ?? '').localeCompare(stringField(b, 'observedAt') ?? '') || a.id.localeCompare(b.id))
}

export interface DecisionHistoryFilters {
  status?: string
  kind?: string
  objectiveId?: string
}

/** A proposal stores its objective inside `proposal`; older records may carry it at the top level. */
function decisionObjectiveId(record: OntologyRecord): string | undefined {
  const direct = stringField(record, 'objectiveId')
  if (direct !== undefined) return direct
  const proposal = record.fields.proposal
  if (!isPlainObject(proposal)) return undefined
  const nested = proposal.objectiveId
  return typeof nested === 'string' && nested.trim() !== '' ? nested : undefined
}

export async function getDecisionHistory(
  repository: OntologyRepository,
  scope: TenantScope,
  filters: DecisionHistoryFilters = {},
): Promise<OntologyRecord[]> {
  const decisions = await repository.list(scope, 'decision')
  return decisions
    .filter((record) => filters.status === undefined || stringField(record, 'status') === filters.status)
    .filter((record) => filters.kind === undefined || stringField(record, 'kind') === filters.kind)
    .filter((record) => filters.objectiveId === undefined || decisionObjectiveId(record) === filters.objectiveId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
}

/** Policy conflicts for a tenant; the same findings the engine reports. */
export async function findContradictions(repository: OntologyRepository, scope: TenantScope): Promise<PolicyConflict[]> {
  return new ContradictionEngine(repository).detectPolicyConflicts(scope)
}
