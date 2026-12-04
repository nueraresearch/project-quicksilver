/**
 * A small, explicit company model for tests. It is data only: no authority,
 * no defaults that a test could pass by accident.
 */

import type { NewOntologyRecord, OntologyRecord, OntologyType, TenantScope } from '../utils/types.ts'
import type { OntologyRepository } from '../repository/index.ts'

export const TENANT_ID = 'tenant-northforge'
export const OTHER_TENANT_ID = 'tenant-elsewhere'

export function seedScope(overrides: Partial<TenantScope> = {}): TenantScope {
  return { tenantId: TENANT_ID, principalId: 'entity-founder', ...overrides }
}

export interface SeedIds {
  organization: string
  department: string
  founder: string
  operationsLead: string
  qualityLead: string
  engineeringAgent: string
  capability: string
  readOnlyCapability: string
  denyPolicy: string
  allowPolicy: string
  reviewPolicy: string
  objective: string
  workflow: string
  metric: string
  measurement: string
  otherMeasurement: string
  benchmarkEvidence: string
}

export const IDS: SeedIds = {
  organization: 'org-northforge',
  department: 'dept-production',
  founder: 'entity-founder',
  operationsLead: 'entity-ops-lead',
  qualityLead: 'entity-quality-lead',
  engineeringAgent: 'entity-engineering-agent',
  capability: 'cap-parameter-change',
  readOnlyCapability: 'cap-read-only-diagnostics',
  denyPolicy: 'policy-ops-17',
  allowPolicy: 'policy-emergency-4',
  reviewPolicy: 'policy-quality-review',
  objective: 'objective-downtime',
  workflow: 'workflow-parameter-change',
  metric: 'metric-downtime-minutes',
  measurement: 'evidence-line-measurement',
  otherMeasurement: 'evidence-seal-measurement',
  benchmarkEvidence: 'evidence-line-benchmark',
}

function record(id: string, type: OntologyType, fields: Record<string, unknown>): NewOntologyRecord {
  return { id, type, fields }
}

/** The baseline company: one organization, one department, two humans, one agent. */
export function baselineRecords(): NewOntologyRecord[] {
  return [
    record(IDS.organization, 'organization', { name: 'Northforge Manufacturing', description: 'Seed company' }),
    record(IDS.department, 'department', {
      name: 'Production',
      organization: IDS.organization,
    }),
    record(IDS.founder, 'entity', { name: 'Founder', kind: 'human', departments: [IDS.department], capabilities: [IDS.capability] }),
    record(IDS.operationsLead, 'entity', { name: 'Operations Lead', kind: 'human', departments: [IDS.department] }),
    record(IDS.qualityLead, 'entity', { name: 'Quality Lead', kind: 'human', departments: [IDS.department] }),
    record(IDS.engineeringAgent, 'entity', {
      name: 'Engineering Agent',
      kind: 'agent',
      departments: [IDS.department],
      capabilities: [IDS.capability, IDS.readOnlyCapability],
    }),
    record(IDS.capability, 'capability', {
      name: 'Process parameter change',
      resource: 'process',
      action: 'parameter-change',
      baseRiskLevel: 3,
      reversible: false,
      operationalImpact: 4,
      uncertainty: 4,
      financialExposure: 25000,
      entities: [IDS.engineeringAgent, IDS.founder],
    }),
    record(IDS.readOnlyCapability, 'capability', {
      name: 'Read-only diagnostics',
      resource: 'process',
      action: 'read',
      baseRiskLevel: 0,
      reversible: true,
      operationalImpact: 1,
      uncertainty: 1,
      entities: [IDS.engineeringAgent],
    }),
    record(IDS.denyPolicy, 'policy', {
      name: 'Operations policy 17',
      effect: 'deny',
      priority: 5,
      rules: { scope: 'production.parameter_changes', requireApproval: true },
      capabilities: [IDS.capability],
    }),
    record(IDS.allowPolicy, 'policy', {
      name: 'Emergency policy 4',
      effect: 'allow',
      priority: 7,
      rules: { scope: 'production.parameter_changes', emergencyOnly: true },
      capabilities: [IDS.capability],
    }),
    record(IDS.reviewPolicy, 'policy', {
      name: 'Quality review',
      effect: 'review',
      priority: 1,
      rules: { scope: 'production.parameter_changes' },
      capabilities: [IDS.capability],
    }),
    record(IDS.objective, 'objective', {
      title: 'Reduce production downtime by 20%',
      status: 'active',
      organization: IDS.organization,
      department: IDS.department,
    }),
    record(IDS.workflow, 'workflow', {
      name: 'Parameter change lifecycle',
      status: 'published',
      definition: {
        initialState: 'diagnose',
        states: ['diagnose', 'approval', 'deploy', 'monitor'],
        transitions: [
          { from: 'diagnose', to: 'approval', automatic: true },
          { from: 'approval', to: 'deploy' },
          { from: 'deploy', to: 'monitor' },
        ],
      },
      department: IDS.department,
      objective: IDS.objective,
    }),
    record(IDS.metric, 'metric', {
      name: 'Downtime minutes',
      unit: 'minutes',
      currentValue: 12,
      targetValue: 8,
      observedAt: '2026-09-01T00:00:00.000Z',
      department: IDS.department,
    }),
    record(IDS.measurement, 'evidence', {
      title: 'CNC line measurement',
      kind: 'measurement',
      metric: IDS.metric,
      observedAt: '2026-08-30T00:00:00.000Z',
      content: { value: 12 },
    }),
    record(IDS.otherMeasurement, 'evidence', {
      title: 'Worn seal measurement',
      kind: 'measurement',
      metric: IDS.metric,
      observedAt: '2026-08-31T00:00:00.000Z',
      content: { value: 18 },
    }),
    record(IDS.benchmarkEvidence, 'evidence', {
      title: 'Line benchmark',
      kind: 'document',
      observedAt: '2026-08-29T00:00:00.000Z',
      content: { value: 3, confidence: 0.9 },
    }),
  ]
}

export async function seedOntology(
  repository: OntologyRepository,
  scope: TenantScope = seedScope(),
  records: NewOntologyRecord[] = baselineRecords(),
): Promise<OntologyRecord[]> {
  const written: OntologyRecord[] = []
  for (const entry of records) written.push(await repository.put(scope, entry))
  return written
}
