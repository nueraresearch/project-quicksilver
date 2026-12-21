/**
 * The native side of /api/plan.
 *
 * The planner's action resolves from the tenant repository and the stored
 * decision carries the lifecycle snapshot and audit entry. The source has no
 * Sanity client, GROQ or write token.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { FileStore, TenantRepository } from '../../../quicksilver/repository/index.ts'
import { DECISION_LIFECYCLE_PROCESS, openNativeDecisionDomain } from './native-decision-store.ts'
import { persistNativePlanDecision, resolveNativePlanAction } from './native-plan.ts'

const TENANT = 'tenant-native-plan'
const roots: string[] = []

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function root(): string {
  const created = mkdtempSync(join(tmpdir(), 'qs-native-plan-'))
  roots.push(created)
  return created
}

const env = (directory: string): Readonly<Record<string, string | undefined>> => ({
  QUICKSILVER_NATIVE_DECISION_STORE_DIR: directory,
  QUICKSILVER_TENANT_ID: TENANT,
})

async function seed(directory: string) {
  const repository = new TenantRepository(new FileStore(directory))
  const scope = { tenantId: TENANT, principalId: 'seed' }
  await repository.put(scope, {
    id: 'entity-planner',
    type: 'entity',
    fields: { name: 'Planner', kind: 'human', capabilities: ['capability-change'] },
  })
  await repository.put(scope, {
    id: 'capability-change',
    type: 'capability',
    fields: { name: 'Change a parameter', baseRiskLevel: 2, entities: ['entity-planner'], policyScopes: ['production.parameter_changes'] },
  })
  await repository.put(scope, {
    id: 'policy-ops-17',
    type: 'policy',
    fields: {
      name: 'Operations Policy 17',
      scope: 'production.parameter_changes',
      priority: 5,
      rules: { scope: 'production.parameter_changes' },
      effect: 'review',
      maxRiskLevel: 2,
      supersedes: [],
      approvalRequirements: [],
    },
  })
  await repository.put(scope, {
    id: 'evidence-1',
    type: 'evidence',
    fields: { title: 'Incident report', confidence: 0.8 },
  })
  return repository
}

test('a planner action resolves from native records', async () => {
  const directory = root()
  await seed(directory)
  const domain = openNativeDecisionDomain({ principalId: 'entity-planner' }, env(directory))
  const resolved = await resolveNativePlanAction(domain, {
    description: 'Change the seal pressure',
    actorId: 'entity-planner',
    capabilityId: 'capability-change',
    applicablePolicyIds: ['policy-ops-17'],
    evidenceIds: ['evidence-1'],
    financialExposure: 0,
    reversible: true,
    operationalImpact: 2,
    uncertainty: 1,
  })
  assert.equal(resolved.actor?.name, 'Planner')
  assert.equal(resolved.capability?.baseRiskLevel, 2)
  assert.deepEqual(resolved.evidence.map((entry) => entry.id), ['evidence-1'])
  assert.deepEqual(resolved.policies.map((entry) => entry.id), ['policy-ops-17'])
})

test('a planned decision is stored natively with a policy snapshot and audit entry', async () => {
  const directory = root()
  const repository = await seed(directory)
  const domain = openNativeDecisionDomain({ principalId: 'entity-planner' }, env(directory))
  const decision = await persistNativePlanDecision(domain, {
    id: 'decision-plan-test-1',
    title: 'Reduce seal pressure',
    description: 'The evidence supports a small change.',
    selectedAction: 'Change the seal pressure',
    actorId: 'entity-planner',
    capabilityId: 'capability-change',
    policyIds: ['policy-ops-17'],
    evidenceIds: ['evidence-1'],
    riskLevel: 2,
    requiredApproval: true,
    policyChecks: [{ policyId: 'policy-ops-17', result: 'applies', reason: 'Scope applies.' }],
    recommendation: 'request-approval',
  })
  assert.equal(decision.id, 'decision-plan-test-1')
  assert.equal(decision.fields.status, 'proposed')
  assert.match(String(decision.fields.policySnapshotVersion), /^sha256:[0-9a-f]{64}$/)
  const snapshot = decision.fields.policySnapshot as Record<string, unknown>
  assert.deepEqual(snapshot.revisions, [{ id: 'policy-ops-17', revision: (await repository.get({ tenantId: TENANT, principalId: 'seed' }, 'policy', 'policy-ops-17'))!.updatedAt }])
  assert.deepEqual(decision.fields.process, {
    id: DECISION_LIFECYCLE_PROCESS.id,
    name: DECISION_LIFECYCLE_PROCESS.name,
    version: DECISION_LIFECYCLE_PROCESS.version,
  })
  const storedProcess = await repository.get({ tenantId: TENANT, principalId: 'seed' }, 'workflow', `process-${DECISION_LIFECYCLE_PROCESS.id}`)
  assert.equal(storedProcess?.fields.kind, 'decision-process')
  assert.equal(Array.isArray(decision.fields.audit), true)
  assert.deepEqual((decision.fields.authorization as Record<string, unknown>).recommendation, 'request-approval')
  assert.equal(await repository.get({ tenantId: 'other-tenant', principalId: 'someone' }, 'decision', 'decision-plan-test-1'), undefined)
})

test('the plan and decision stores hold no Sanity client or query', () => {
  for (const file of ['native-plan.ts', 'native-decision-store.ts']) {
    const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8')
    for (const forbidden of ['@sanity/client', '@sanity/', "from 'sanity'", 'getSanityClient', 'requireStudioSanityClient', 'sanity-client', 'client.fetch(', '*[_type', 'createOrReplace', 'createIfNotExists', 'SANITY_READ_TOKEN', 'SANITY_WRITE_TOKEN', 'SANITY_AUTH_TOKEN', 'SANITY_DEPLOY_TOKEN']) {
      assert.equal(source.includes(forbidden), false, `${file} still references ${forbidden}`)
    }
  }
})
