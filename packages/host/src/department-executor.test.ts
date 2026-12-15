import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  decideDepartmentPortfolio,
  proposeDepartmentPortfolio,
  type DepartmentEconomicsCandidate,
  type DepartmentEconomicsPolicy,
} from '@quicksilver/kernel/playbooks/department-economics'
import { FileStore } from '@quicksilver/strapi-plugin-quicksilver/cms/file-store.ts'
import { DepartmentAuditRepository, DepartmentRepository } from '@quicksilver/strapi-plugin-quicksilver/cms/repositories.ts'
import { NativeDepartmentExecutor } from './department-executor.ts'

const now = new Date('2026-09-30T12:00:00.000Z')
const policy: DepartmentEconomicsPolicy = {
  schemaVersion: 1, playbookId: 'operate', version: 3, owner: 'founder-1',
  minimumPeriodsForSpawn: 2, minimumPeriodsForFund: 2, minimumPeriodsForRetirement: 3,
  spawnReturnMultiple: 1.5, fundReturnMultiple: 1.25, shrinkBelowReturnMultiple: 0.8, retireBelowReturnMultiple: 0.2,
}
function candidate(departmentId: string, overrides: Partial<DepartmentEconomicsCandidate> = {}): DepartmentEconomicsCandidate {
  return { departmentId, status: 'candidate', qualifyingPeriods: 3, netContributionUsd: 180, capitalUsedUsd: 100, currentBudgetUsd: 0, proposedBudgetUsd: 20, evidenceRefs: ['ledger:1', 'ledger:2', 'experiment:3'], ...overrides }
}
const departmentId = (company: string, run: string, id: string) => `department.qs.${createHash('sha256').update(`${company}\0${run}\0${id}`).digest('hex').slice(0, 40)}`
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function approvedFixture() {
  const candidates = [
    candidate('new-team', { proposedBudgetUsd: 20 }),
    candidate('fund-team', { status: 'active', currentBudgetUsd: 50, proposedBudgetUsd: 75, netContributionUsd: 160 }),
    candidate('shrink-team', { status: 'active', currentBudgetUsd: 80, proposedBudgetUsd: 45, netContributionUsd: 50 }),
    candidate('retire-team', { status: 'active', currentBudgetUsd: 30, proposedBudgetUsd: 0, netContributionUsd: 10, qualifyingPeriods: 4, evidenceRefs: ['ledger:a', 'ledger:b', 'ledger:c', 'ledger:d'] }),
  ]
  const proposed = proposeDepartmentPortfolio({ policy, candidates, availableCapitalUsd: 100, proposedBy: 'kernel:operate', now })
  if (!proposed.ok) throw new Error(proposed.reasons.join(' '))
  const decided = decideDepartmentPortfolio(proposed.portfolio, { id: 'founder-1', kind: 'human' }, { approve: proposed.portfolio.proposals.map((item) => item.proposalId), reject: [], note: 'Approved against verified evidence.' }, now)
  if (!decided.ok) throw new Error(decided.reasons.join(' '))
  return { portfolio: proposed.portfolio, approval: decided.decision }
}

async function seedDepartments(
  root: string,
  records: Array<[string, number]>,
  options: { company?: string; run?: string; customIds?: Record<string, string> } = {},
) {
  const company = options.company ?? 'company-1'
  const run = options.run ?? 'operate-1'
  const store = new FileStore({ root, clock: { now: () => now.toISOString() } })
  const departments = new DepartmentRepository(store)
  for (const [id, budget] of records) {
    departments.createSync(company, {
      name: id,
      companyId: company,
      economicsRunId: run,
      economicsDepartmentId: id,
      economicsStatus: 'active',
      economicsBudgetUsd: budget,
      economicsRevision: 4,
    }, { actorId: 'seed', id: options.customIds?.[id] ?? departmentId(company, run, id) })
  }
}

test('applies all approved department changes atomically and records immutable native audit evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-'))
  try {
    await seedDepartments(dir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]])
    const { portfolio, approval } = approvedFixture()
    const executor = new NativeDepartmentExecutor(dir, 'company-1', 'operate-1')
    const result = await executor.apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now)
    assert.deepEqual(result, { status: 'applied', changed: 4, auditIds: result.auditIds })
    const store = new FileStore({ root: dir })
    const departments = store.rows('qs_departments')
    const audits = store.rows('qs_department_execution_audits')
    assert.equal(departments.length, 4, 'three existing departments plus one spawned department')
    assert.equal(audits.length, 4, 'one immutable audit record per applied action')
    for (const [id, budget, status] of [['new-team', 20, 'active'], ['fund-team', 75, 'active'], ['shrink-team', 45, 'active'], ['retire-team', 0, 'retired']] as const) {
      const record = departments.find((row) => row.id === departmentId('company-1', 'operate-1', id))
      assert.equal(record?.tenant_id, 'company-1')
      assert.equal(record?.economicsBudgetUsd, budget)
      assert.equal(record?.economicsStatus, status)
      assert.equal(record?.economicsRevision, id === 'new-team' ? 1 : 5)
      assert.equal(record?.economicsApprovalDigest, createHash('sha256').update(JSON.stringify(approval)).digest('hex'))
    }
    assert.ok(audits.every((audit) => audit.proposalDigest === portfolio.digest && audit.approvedBy === 'founder-1'))
    assert.deepEqual(audits.map((audit) => audit.id).sort(), [...result.auditIds].sort())
    assert.ok(audits.every((audit) => !('audit_id' in audit)), 'native audit rows are identified by their own id')
    assert.deepEqual(await executor.apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now), { status: 'already-applied', changed: 0, auditIds: result.auditIds })
    assert.equal(new FileStore({ root: dir }).rows('qs_department_execution_audits').length, 4, 'retry writes no extra audit')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('fails closed for an unapproved actor, changed proposal, changed approval, or execution before approval', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-'))
  try {
    const { portfolio, approval } = approvedFixture()
    const executor = new NativeDepartmentExecutor(dir, 'company-1', 'operate-1')
    await assert.rejects(executor.apply(portfolio, approval, { id: 'agent-1', kind: 'agent' }, now), /Only the approving human owner/)
    await assert.rejects(executor.apply({ ...portfolio, owner: 'attacker' }, approval, { id: 'founder-1', kind: 'human' }, now), /proposal digest or policy/)
    await assert.rejects(executor.apply(portfolio, { ...approval, approvedBy: 'attacker' }, { id: 'founder-1', kind: 'human' }, now), /does not match/)
    await assert.rejects(executor.apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, new Date(Date.parse(approval.approvedAt) - 1000)), /precedes founder approval/)
    assert.equal(new FileStore({ root: dir }).rows('qs_department_execution_audits').length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('finds and updates a department seeded with a native non-deterministic id', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-legacy-id-'))
  try {
    await seedDepartments(dir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]], { customIds: { 'fund-team': 'dep_legacy_custom' } })
    const { portfolio, approval } = approvedFixture()
    await new NativeDepartmentExecutor(dir, 'company-1', 'operate-1').apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now)
    const departments = new FileStore({ root: dir }).rows('qs_departments')
    const fund = departments.find((row) => row.economicsDepartmentId === 'fund-team')
    assert.equal(fund?.id, 'dep_legacy_custom')
    assert.equal(fund?.economicsBudgetUsd, 75)
    assert.equal(fund?.economicsRevision, 5)
    assert.equal(departments.some((row) => row.id === departmentId('company-1', 'operate-1', 'fund-team')), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('keeps department changes and audits inside the executor company tenant', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-tenant-'))
  try {
    await seedDepartments(dir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]], { company: 'company-1' })
    await seedDepartments(dir, [['fund-team', 51], ['shrink-team', 81], ['retire-team', 31]], { company: 'company-2' })
    const { portfolio, approval } = approvedFixture()
    await new NativeDepartmentExecutor(dir, 'company-1', 'operate-1').apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now)
    const store = new FileStore({ root: dir })
    const other = store.rows('qs_departments').filter((row) => row.tenant_id === 'company-2')
    assert.deepEqual(other.map((row) => [row.economicsDepartmentId, row.economicsBudgetUsd, row.economicsStatus, row.economicsRevision]), [
      ['fund-team', 51, 'active', 4],
      ['shrink-team', 81, 'active', 4],
      ['retire-team', 31, 'active', 4],
    ])
    assert.equal(store.rows('qs_department_execution_audits').some((row) => row.tenant_id === 'company-2'), false)
    assert.equal(store.rows('qs_department_execution_audits').length, 4)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('refuses duplicate department records, partial execution history, and conflicting audit digests', async () => {
  const duplicateDir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-duplicate-'))
  const partialDir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-partial-'))
  const conflictDir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-conflict-'))
  try {
    const { portfolio, approval } = approvedFixture()
    const approved = new Set(approval.approvedActionIds)
    const actions = portfolio.proposals.filter((item) => approved.has(item.proposalId) && item.action !== 'maintain')

    await seedDepartments(duplicateDir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]])
    new DepartmentRepository(new FileStore({ root: duplicateDir, clock: { now: () => now.toISOString() } })).createSync('company-1', {
      name: 'fund-team duplicate',
      companyId: 'company-1',
      economicsRunId: 'operate-1',
      economicsDepartmentId: 'fund-team',
      economicsStatus: 'active',
      economicsBudgetUsd: 50,
      economicsRevision: 4,
    }, { actorId: 'seed', id: 'dep_duplicate' })
    await assert.rejects(new NativeDepartmentExecutor(duplicateDir, 'company-1', 'operate-1').apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now), /duplicate economic records/)
    const duplicateStore = new FileStore({ root: duplicateDir })
    assert.equal(duplicateStore.rows('qs_department_execution_audits').length, 0)
    assert.equal(duplicateStore.rows('qs_departments').find((row) => row.id === departmentId('company-1', 'operate-1', 'shrink-team'))?.economicsBudgetUsd, 80)

    await seedDepartments(partialDir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]])
    const partialStore = new FileStore({ root: partialDir, clock: { now: () => now.toISOString() } })
    const first = actions[0]!
    new DepartmentAuditRepository(partialStore).appendSync('company-1', {
      proposalId: portfolio.proposalId,
      proposalDigest: portfolio.digest,
      actionId: first.proposalId,
      actionDigest: digest(first),
      approvalDigest: digest(approval),
      companyId: 'company-1',
      runId: 'operate-1',
      departmentId: first.departmentId,
      action: first.action,
    }, { actorId: 'seed' })
    await assert.rejects(new NativeDepartmentExecutor(partialDir, 'company-1', 'operate-1').apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now), /partial or conflicts/)
    assert.equal(new FileStore({ root: partialDir }).rows('qs_department_execution_audits').length, 1)
    assert.equal(new FileStore({ root: partialDir }).rows('qs_departments').find((row) => row.id === departmentId('company-1', 'operate-1', 'shrink-team'))?.economicsBudgetUsd, 80)

    await seedDepartments(conflictDir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]])
    const conflictStore = new FileStore({ root: conflictDir, clock: { now: () => now.toISOString() } })
    const audits = new DepartmentAuditRepository(conflictStore)
    for (const action of actions) {
      audits.appendSync('company-1', {
        proposalId: portfolio.proposalId,
        proposalDigest: 'tampered-proposal-digest',
        actionId: action.proposalId,
        actionDigest: digest(action),
        approvalDigest: digest(approval),
        companyId: 'company-1',
        runId: 'operate-1',
        departmentId: action.departmentId,
        action: action.action,
      }, { actorId: 'seed' })
    }
    await assert.rejects(new NativeDepartmentExecutor(conflictDir, 'company-1', 'operate-1').apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now), /partial or conflicts/)
    const conflictReopened = new FileStore({ root: conflictDir })
    assert.equal(conflictReopened.rows('qs_department_execution_audits').length, 4)
    assert.equal(conflictReopened.rows('qs_departments').find((row) => row.id === departmentId('company-1', 'operate-1', 'shrink-team'))?.economicsBudgetUsd, 80)
  } finally {
    await rm(duplicateDir, { recursive: true, force: true })
    await rm(partialDir, { recursive: true, force: true })
    await rm(conflictDir, { recursive: true, force: true })
  }
})

test('rejects stale department state and leaves all records untouched when the snapshot write fails', async () => {
  const { portfolio, approval } = approvedFixture()
  const staleDir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-stale-'))
  const failingDir = await mkdtemp(join(tmpdir(), 'qs-dept-executor-fail-'))
  try {
    await seedDepartments(staleDir, [['fund-team', 51], ['shrink-team', 80], ['retire-team', 30]])
    await assert.rejects(new NativeDepartmentExecutor(staleDir, 'company-1', 'operate-1').apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now), /stale budget/)
    const staleStore = new FileStore({ root: staleDir })
    assert.equal(staleStore.rows('qs_department_execution_audits').length, 0)
    assert.equal(staleStore.rows('qs_departments').find((row) => row.economicsDepartmentId === 'fund-team')?.economicsBudgetUsd, 51)

    await seedDepartments(failingDir, [['fund-team', 50], ['shrink-team', 80], ['retire-team', 30]])
    const failingStore = new FileStore({ root: failingDir, clock: { now: () => now.toISOString() } })
    failingStore.failNextSave()
    await assert.rejects(new NativeDepartmentExecutor(failingDir, 'company-1', 'operate-1', { store: failingStore }).apply(portfolio, approval, { id: 'founder-1', kind: 'human' }, now), /injected save failure/)
    const reopened = new FileStore({ root: failingDir })
    assert.equal(reopened.rows('qs_departments').length, 3)
    assert.equal(reopened.rows('qs_departments').find((row) => row.economicsDepartmentId === 'fund-team')?.economicsBudgetUsd, 50)
    assert.equal(reopened.rows('qs_department_execution_audits').length, 0)
  } finally {
    await rm(staleDir, { recursive: true, force: true })
    await rm(failingDir, { recursive: true, force: true })
  }
})
