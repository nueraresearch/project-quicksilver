/**
 * Governor test fixtures. Data only: governor-tenant ontology records plus
 * one valid charter input and one valid synthetic proposal. No defaults that
 * a test could pass by accident.
 */

import { mkdir, mkdtemp, readFile, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileStore, TenantRepository, type OntologyRepository } from '../repository/index.ts'
import type { NewOntologyRecord, OntologyRecord, TenantScope } from '../utils/types.ts'
import { GovernorLifecycle, type GovernorOptions } from './lifecycle.ts'
import { createGovernorOperationPort, openGovernorStorage, type GovernorStorage } from './storage.ts'
import { GOVERNOR_TENANT_ID, type CharterInput, type GovernorIdentity, type GovernorProposal } from './types.ts'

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

/**
 * Test-only repository view over the storage records directory. Reads use the
 * ordinary repository; direct writes/deletes bypass governed tokens so tests
 * can simulate tampering or rollback the way an external file writer could.
 */
function tamperView(base: TenantRepository, recordsDir: string, clock: () => Date): OntologyRepository {
  const fileFor = (scope: TenantScope, type: string, id: string): string =>
    join(recordsDir, scope.tenantId, type, `${id}.json`)
  const view: OntologyRepository = {
    get: (scope, type, id) => base.get(scope, type, id),
    getOwned: (scope, type, id) => base.getOwned(scope, type, id),
    list: (scope, type) => base.list(scope, type),
    now: () => clock(),
    put: async (scope, input) => {
      const path = fileFor(scope, input.type, input.id)
      let previous: Record<string, unknown> | undefined
      try {
        previous = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
      } catch {
        previous = undefined
      }
      const at = clock().toISOString()
      const record = {
        id: input.id,
        type: input.type,
        tenantId: scope.tenantId,
        fields: input.fields,
        createdAt: typeof previous?.createdAt === 'string' ? previous.createdAt : at,
        updatedAt: at,
        recordRev: typeof previous?.recordRev === 'number' ? previous.recordRev + 1 : 1,
      }
      await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      return { ...record } as unknown as OntologyRecord
    },
    delete: async (scope, type, id) => {
      try {
        await unlink(fileFor(scope, type, id))
        return true
      } catch {
        return false
      }
    },
  }
  return view
}

export interface GovernorTestFixture {
  dir: string
  stateDir: string
  storage: GovernorStorage
  repository: OntologyRepository
  governor: GovernorLifecycle
  advance: () => void
  close: () => Promise<void>
}

export async function openGovernorTestFixture(options: {
  prefix?: string
  start?: Date
  reviewPolicy?: boolean
  bootstrap?: boolean
  authorize?: GovernorOptions['authorize']
  identity?: Partial<GovernorIdentity>
} = {}): Promise<GovernorTestFixture> {
  const dir = await mkdtemp(join(tmpdir(), options.prefix ?? 'governor-step4-'))
  const stateDir = join(dir, 'state')
  const recordsDir = join(stateDir, 'records')
  let clock = new Date((options.start ?? new Date('2026-12-21T12:00:00.000Z')).getTime())
  const now = (): Date => new Date(clock.getTime())
  await mkdir(recordsDir, { recursive: true, mode: 0o700 })
  const seedRepository = new TenantRepository(new FileStore(recordsDir), { now })
  await seedGovernor(seedRepository, options.reviewPolicy === undefined ? {} : { reviewPolicy: options.reviewPolicy })
  const storage = await openGovernorStorage({ stateDir, clock: now })
  const governorOptions: GovernorOptions = { port: createGovernorOperationPort(storage) }
  if (options.authorize !== undefined) governorOptions.authorize = options.authorize
  if (options.identity !== undefined) governorOptions.identity = options.identity
  const governor = new GovernorLifecycle(governorOptions)
  if (options.bootstrap !== false) {
    await governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION)
  }
  const advance = (): void => {
    clock = new Date(clock.getTime() + 1000)
  }
  return {
    dir,
    stateDir,
    storage,
    repository: tamperView(seedRepository, recordsDir, now),
    governor,
    advance,
    close: () => storage.close(),
  }
}
