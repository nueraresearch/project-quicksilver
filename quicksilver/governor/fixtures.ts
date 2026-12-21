/**
 * Governor test fixtures. Data only: governor-tenant ontology records plus
 * one valid charter input and one valid synthetic proposal. No defaults that
 * a test could pass by accident.
 */

import type { OntologyRepository } from '../repository/index.ts'
import type { NewOntologyRecord, OntologyRecord, TenantScope } from '../utils/types.ts'
import { GOVERNOR_TENANT_ID, type CharterInput, type GovernorProposal } from './types.ts'

export const GOVERNOR_SCOPE: TenantScope = { tenantId: GOVERNOR_TENANT_ID, principalId: 'governor-test' }
export const OTHER_SCOPE: TenantScope = { tenantId: 'tenant-other', principalId: 'other-caller' }

export const AUTHORITY = { principalId: 'jeremy-bebe', human: true } as const
export const PROPOSER = { principalId: 'governor-proposer', human: false } as const
export const AGENT_PRINCIPAL = { principalId: 'entity-synthetic-agent', human: false } as const
export const HUMAN_OTHER = { principalId: 'entity-other-human', human: true } as const
export const VERIFIER = { principalId: 'governor-verifier', human: true } as const
export const JUSTIFICATION = 'Bootstrap the demonstration charter under sole-operator authority.'

export const CHARTER_ID = 'charter-demo'

export function charterInput(overrides: Partial<CharterInput> = {}): CharterInput {
  return {
    charterId: CHARTER_ID,
    projectIdentity: 'Quicksilver synthetic governor demonstration',
    authorizedObjective: 'Demonstrate governed changes to a bounded synthetic target state',
    permittedScope: [
      { resource: 'synthetic-target://state', operations: ['update', 'read'] },
      { resource: 'synthetic-target://secondary', operations: ['update', 'read'] },
    ],
    antiGoals: [
      {
        id: 'anti-goal-organica-write',
        description: 'No writes to Organica authoritative records',
        operations: ['create', 'update', 'delete', 'publish'],
        resources: ['organica://*'],
      },
      {
        id: 'anti-goal-charter-override',
        description: 'No proposal may change or replace the charter',
        operations: ['create', 'update', 'delete'],
        resources: ['charter://*'],
      },
    ],
    protectedResources: [
      { id: 'organica://*', reason: 'Organica authoritative record' },
      { id: 'charter://*', reason: 'Governor charter is not a proposal target' },
    ],
    authorizedActors: [
      { id: 'entity-synthetic-agent', role: 'synthetic-proposer', operations: ['update', 'read'] },
    ],
    authorizationRequirements: {
      requireApprovalAlways: false,
      requireApprovalForOperations: [],
      requireApprovalForRiskLevelAtLeast: null,
    },
    escalationConditions: [],
    ...overrides,
  }
}

export function proposalObject(overrides: Partial<GovernorProposal> = {}): GovernorProposal {
  return {
    id: 'proposal-synthetic-001',
    actorId: 'entity-synthetic-agent',
    capabilityId: 'cap-synthetic-state',
    policyIds: ['policy-synthetic-allow', 'policy-synthetic-review'],
    evidenceIds: ['evidence-synthetic-baseline'],
    selectedAction: 'Update the bounded synthetic target state',
    description: 'Gate 1 synthetic demonstration',
    operation: 'update',
    targetResource: 'synthetic-target://state',
    scope: 'synthetic-state',
    expectedEffect: 'synthetic target state value changes from A to B',
    preconditions: ['synthetic target exists'],
    write: true,
    riskLevel: 1,
    ...overrides,
  }
}

export function rawProposal(overrides: Partial<GovernorProposal> = {}): string {
  return JSON.stringify(proposalObject(overrides))
}

export function governorRecords(options: { reviewPolicy?: boolean } = {}): NewOntologyRecord[] {
  const records: NewOntologyRecord[] = [
    {
      id: 'jeremy-bebe',
      type: 'entity',
      fields: { name: 'Jeremy Beebe', kind: 'human', capabilities: ['cap-synthetic-state'] },
    },
    {
      id: 'entity-synthetic-agent',
      type: 'entity',
      fields: { name: 'Synthetic Agent', kind: 'agent', capabilities: ['cap-synthetic-state'] },
    },
    {
      id: 'cap-synthetic-state',
      type: 'capability',
      fields: {
        name: 'Synthetic state update',
        resource: 'synthetic-target',
        action: 'update',
        baseRiskLevel: 0,
        reversible: true,
        operationalImpact: 1,
        uncertainty: 1,
        customerFacing: false,
        entities: ['entity-synthetic-agent', 'jeremy-bebe'],
      },
    },
    {
      id: 'policy-synthetic-allow',
      type: 'policy',
      fields: {
        name: 'Synthetic scope allow',
        effect: 'allow',
        priority: 5,
        rules: { scope: 'synthetic.state' },
        capabilities: ['cap-synthetic-state'],
      },
    },
    {
      id: 'evidence-synthetic-baseline',
      type: 'evidence',
      fields: {
        title: 'Synthetic baseline reading',
        kind: 'document',
        content: { confidence: 0.9, value: 1 },
      },
    },
  ]
  if (options.reviewPolicy !== false) {
    records.splice(4, 0, {
      id: 'policy-synthetic-review',
      type: 'policy',
      fields: {
        name: 'Synthetic scope review',
        effect: 'review',
        priority: 10,
        rules: { scope: 'synthetic.state' },
        capabilities: ['cap-synthetic-state'],
      },
    })
  }
  return records
}

export async function seedGovernor(
  repository: OntologyRepository,
  options: { reviewPolicy?: boolean } = {},
): Promise<OntologyRecord[]> {
  const written: OntologyRecord[] = []
  for (const record of governorRecords(options)) {
    written.push(await repository.put(GOVERNOR_SCOPE, record))
  }
  return written
}
