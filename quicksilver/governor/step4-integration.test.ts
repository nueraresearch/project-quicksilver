/**
 * Gate 1 step 4 focused tests: lifecycle and charter operations through the
 * narrow gated storage port, using the accepted operation mapping.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { QuicksilverRefusal } from '../utils/refusal.ts'
import {
  AUTHORITY,
  HUMAN_OTHER,
  JUSTIFICATION,
  PROPOSER,
  charterInput,
  openGovernorTestFixture,
  rawProposal,
} from './fixtures.ts'
import { GovernorLifecycle, type GovernorOptions, type ProposalFields } from './lifecycle.ts'
import { createGovernorOperationPort } from './storage.ts'

type Fixture = Awaited<ReturnType<typeof openGovernorTestFixture>>
type RecoveryEntry = ReturnType<Fixture['storage']['recoveryLog']['readState']>['entries'][number]

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function entries(context: Fixture): RecoveryEntry[] {
  return context.storage.recoveryLog.readState().entries
}

async function slice<T>(context: Fixture, run: () => Promise<T>): Promise<{ result: T; added: RecoveryEntry[]; audit: Awaited<ReturnType<Fixture['governor']['auditEntries']>> }> {
  const before = entries(context).length
  const auditBefore = (await context.governor.auditEntries()).length
  const result = await run()
  return {
    result,
    added: entries(context).slice(before),
    audit: (await context.governor.auditEntries()).slice(auditBefore),
  }
}

async function refusalSlice(context: Fixture, run: () => Promise<unknown>, code: string): Promise<{ added: RecoveryEntry[]; audit: Awaited<ReturnType<Fixture['governor']['auditEntries']>> }> {
  const before = entries(context).length
  const auditBefore = (await context.governor.auditEntries()).length
  await assert.rejects(run(), refusesCode(code))
  return {
    added: entries(context).slice(before),
    audit: (await context.governor.auditEntries()).slice(auditBefore),
  }
}

function assertWriteAttempt(
  added: RecoveryEntry[],
  expectedTypes: string[],
): { attemptId: string; added: RecoveryEntry[]; auditEvents: string[] } {
  assert.deepEqual(
    added.map((entry) => entry.kind),
    ['operation-attempt', 'operation-writes-applied', 'operation-commit', 'operation-completed'],
  )
  const attempt = added[0]!
  const planned = attempt.details.plannedWrites as Array<{ type: string; id: string }>
  assert.deepEqual(planned.map((write) => write.type), expectedTypes)
  assert.equal(added[1]!.details.writes && (added[1]!.details.writes as Array<{ type: string }>).length, expectedTypes.length)
  assert.equal(added[2]!.details.businessEvent !== undefined, true)
  return { attemptId: attempt.attemptId, added, auditEvents: [] }
}

function assertAuditOnly(added: RecoveryEntry[]): RecoveryEntry {
  assert.deepEqual(added.map((entry) => entry.kind), ['audit-only', 'operation-completed'])
  const open = added[0]!
  assert.deepEqual(open.details.plannedWrites, [])
  const done = added[1]!
  assert.equal(done.details.businessWrites, 0)
  assert.equal(done.details.outcome, 'failed')
  return open
}

function fieldsOf(record: { fields: Record<string, unknown> }): ProposalFields {
  return record.fields as unknown as ProposalFields
}

function approvalInput(record: { fields: Record<string, unknown> }) {
  const fields = fieldsOf(record)
  return {
    proposalDigest: fields.proposalDigest,
    charterId: fields.charterId,
    charterVersion: fields.charterVersion,
    charterDigest: fields.charterDigest,
    governanceEvaluationDigest: fields.governance!.digest,
    nqcAuthorizationDigest: fields.nqcAuthorization!.digest,
  }
}

test('S4-1: public write methods use one governed attempt, planned writes, and commit audit separated from evidence', async (t) => {
  const context = await openGovernorTestFixture({ prefix: 'governor-s4-1-', bootstrap: false })
  t.after(async () => {
    await context.close()
    await rm(context.dir, { recursive: true, force: true })
  })

  const bootstrap = await slice(context, () => context.governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION))
  const bootstrapAttempt = assertWriteAttempt(bootstrap.added, ['charter', 'charter'])
  assert.deepEqual(
    (bootstrap.added[0]!.details.plannedWrites as Array<{ id: string }>).map((write) => write.id),
    ['charter-v1', 'charter-head'],
  )
  const bootstrapAudit = bootstrap.audit.find((entry) => entry.event === 'charter-bootstrapped')!
  assert.equal(bootstrapAudit.details.attemptId, bootstrapAttempt.attemptId)

  // Row 1: new process definition writes once; row 1b: existing is a no-op with no attempt or audit.
  const firstProcess = await slice(context, () => context.governor.ensureProcessDefinition())
  const processAttempt = assertWriteAttempt(firstProcess.added, ['workflow'])
  assert.equal((firstProcess.added[0]!.details.plannedWrites as Array<{ id: string }>)[0]!.id, 'process-governor-decision-lifecycle')
  const processAudit = firstProcess.audit.find((entry) => entry.event === 'process-definition-recorded')!
  assert.equal(processAudit.details.attemptId, processAttempt.attemptId)
  const recoveryBefore = entries(context).length
  const auditBefore = (await context.governor.auditEntries()).length
  await context.governor.ensureProcessDefinition()
  assert.equal(entries(context).length, recoveryBefore)
  assert.equal((await context.governor.auditEntries()).length, auditBefore)

  // Row 4: submit.
  const raw = rawProposal()
  const submit = await slice(context, () => context.governor.submit(PROPOSER, raw))
  const submitAttempt = assertWriteAttempt(submit.added, ['governor-proposal'])
  assert.equal(submit.audit.length, 1)
  assert.equal(submit.audit[0]!.event, 'proposal-submitted')
  assert.equal(submit.audit[0]!.details.attemptId, submitAttempt.attemptId)

  // Row 11: evaluate awaiting authorization.
  context.advance()
  const evaluate = await slice(context, () => context.governor.evaluate(PROPOSER, 'proposal-synthetic-001'))
  const evaluateAttempt = assertWriteAttempt(evaluate.added, ['governor-proposal'])
  assert.equal(evaluate.audit.length, 1)
  assert.equal(evaluate.audit[0]!.event, 'awaiting-authorization')
  assert.equal(evaluate.audit[0]!.details.attemptId, evaluateAttempt.attemptId)

  // Row 14: approval writes approval record then proposal.
  context.advance()
  const approve = await slice(context, () => context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInput(evaluate.result)))
  const approveAttempt = assertWriteAttempt(approve.added, ['governor-approval', 'governor-proposal'])
  assert.equal(approve.audit.length, 1)
  assert.equal(approve.audit[0]!.event, 'approval-recorded')
  assert.equal(approve.audit[0]!.details.attemptId, approveAttempt.attemptId)

  // Row 15: acceptance writes proposal.
  context.advance()
  const accept = await slice(context, () => context.governor.accept(AUTHORITY, 'proposal-synthetic-001'))
  const acceptAttempt = assertWriteAttempt(accept.added, ['governor-proposal'])
  assert.equal(accept.audit.length, 1)
  assert.equal(accept.audit[0]!.event, 'proposal-accepted')
  assert.equal(accept.audit[0]!.details.attemptId, acceptAttempt.attemptId)
})

test('S4-2: refusal paths journal one zero-write audit-only attempt and evidence carries no attemptId', async (t) => {
  const context = await openGovernorTestFixture({ prefix: 'governor-s4-2-' })
  t.after(async () => {
    await context.close()
    await rm(context.dir, { recursive: true, force: true })
  })
  await context.governor.submit(PROPOSER, rawProposal())
  context.advance()
  const evaluated = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')

  // Row 15b: acceptance refused (no approval).
  const acceptRefusal = await refusalSlice(context, () => context.governor.accept(AUTHORITY, 'proposal-synthetic-001'), 'conflict')
  assertAuditOnly(acceptRefusal.added)
  assert.equal(acceptRefusal.audit.length, 1)
  assert.equal(acceptRefusal.audit[0]!.event, 'acceptance-refused')
  assert.equal('attemptId' in acceptRefusal.audit[0]!.details, false)

  // Row 14b: approval refused (bound digest mismatch).
  const badApproval = { ...approvalInput(evaluated), proposalDigest: `sha256:${'1'.repeat(64)}` }
  const approveRefusal = await refusalSlice(context, () => context.governor.approve(AUTHORITY, 'proposal-synthetic-001', badApproval), 'conflict')
  assertAuditOnly(approveRefusal.added)
  assert.equal(approveRefusal.audit.length, 1)
  assert.equal(approveRefusal.audit[0]!.event, 'approval-refused')
  assert.equal('attemptId' in approveRefusal.audit[0]!.details, false)

  // Row 17b: rejection refused (not the bound authority).
  const rejectRefusal = await refusalSlice(context, () => context.governor.reject(HUMAN_OTHER, 'proposal-synthetic-001', 'not allowed'), 'unauthorized')
  assertAuditOnly(rejectRefusal.added)
  assert.equal(rejectRefusal.audit.length, 1)
  assert.equal(rejectRefusal.audit[0]!.event, 'rejection-refused')
  assert.equal('attemptId' in rejectRefusal.audit[0]!.details, false)

  // Row 17: successful rejection is a write attempt with intent-refusal then proposal.
  context.advance()
  const rejected = await slice(context, () => context.governor.reject(AUTHORITY, 'proposal-synthetic-001', 'Authority declined.'))
  const rejectAttempt = assertWriteAttempt(rejected.added, ['intent-refusal', 'governor-proposal'])
  assert.equal(rejected.audit.length, 1)
  assert.equal(rejected.audit[0]!.event, 'proposal-rejected')
  assert.equal(rejected.audit[0]!.details.attemptId, rejectAttempt.attemptId)

  // Row 6: evaluation of a terminal proposal is audit-only, with no record write.
  const proposalBefore = await context.storage.get('governor-proposal', 'proposal-synthetic-001')
  const evaluationRefusal = await refusalSlice(context, () => context.governor.evaluate(PROPOSER, 'proposal-synthetic-001'), 'conflict')
  assertAuditOnly(evaluationRefusal.added)
  assert.equal(evaluationRefusal.audit.length, 1)
  assert.equal(evaluationRefusal.audit[0]!.event, 'evaluation-refused')
  assert.equal('attemptId' in evaluationRefusal.audit[0]!.details, false)
  assert.deepEqual(await context.storage.get('governor-proposal', 'proposal-synthetic-001'), proposalBefore)
})

test('S4-3: schema-invalid, quarantine resolution, evaluation rejection, and approval invalidation map to write attempts', async (t) => {
  const context = await openGovernorTestFixture({ prefix: 'governor-s4-3-' })
  t.after(async () => {
    await context.close()
    await rm(context.dir, { recursive: true, force: true })
  })

  // Row 5: schema-invalid intake writes quarantine, intent-refusal, proposal.
  const invalidRaw = JSON.stringify({ ...JSON.parse(rawProposal({ id: 'proposal-bad-001' })), riskLevel: 42 })
  const invalid = await slice(context, () => context.governor.submit(PROPOSER, invalidRaw))
  const invalidAttempt = assertWriteAttempt(invalid.added, ['quarantine', 'intent-refusal', 'governor-proposal'])
  assert.equal(invalid.audit.length, 1)
  assert.equal(invalid.audit[0]!.event, 'proposal-quarantined')
  assert.equal(invalid.audit[0]!.details.attemptId, invalidAttempt.attemptId)
  const quarantineId = fieldsOf(invalid.result).quarantineId!

  // Row 18: resolution writes intent-refusal only if present, then quarantine.
  context.advance()
  const resolved = await slice(context, () =>
    context.governor.resolveQuarantine(AUTHORITY, quarantineId, { decision: 'rejected', reason: 'Malformed proposal stays rejected.' }),
  )
  const resolveAttempt = assertWriteAttempt(resolved.added, ['intent-refusal', 'quarantine'])
  assert.equal(resolved.audit.length, 1)
  assert.equal(resolved.audit[0]!.event, 'quarantine-resolved')
  assert.equal(resolved.audit[0]!.details.attemptId, resolveAttempt.attemptId)

  // Row 8: governance rejection writes intent-refusal then proposal.
  context.advance()
  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-out-001', targetResource: 'synthetic-target://other' }))
  context.advance()
  const governanceReject = await slice(context, () => context.governor.evaluate(PROPOSER, 'proposal-out-001'))
  const governanceAttempt = assertWriteAttempt(governanceReject.added, ['intent-refusal', 'governor-proposal'])
  assert.equal(governanceReject.audit.length, 1)
  assert.equal(governanceReject.audit[0]!.event, 'proposal-rejected')
  assert.equal(governanceReject.audit[0]!.details.attemptId, governanceAttempt.attemptId)

  // Row 16: acceptance with an altered proposal commits approval-invalidated with attemptId.
  context.advance()
  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-inv-001', targetResource: 'synthetic-target://secondary' }))
  context.advance()
  const awaiting = await context.governor.evaluate(PROPOSER, 'proposal-inv-001')
  context.advance()
  await context.governor.approve(AUTHORITY, 'proposal-inv-001', approvalInput(awaiting))
  const stored = await context.repository.get({ tenantId: 'governor', principalId: 'governor-test' }, 'governor-proposal', 'proposal-inv-001')
  await context.repository.put({ tenantId: 'governor', principalId: 'governor-test' }, {
    id: 'proposal-inv-001',
    type: 'governor-proposal',
    fields: { ...stored!.fields, rawProposal: rawProposal({ id: 'proposal-inv-001', targetResource: 'synthetic-target://state' }) },
  })
  context.advance()
  const invalidated = await slice(context, () => context.governor.accept(AUTHORITY, 'proposal-inv-001'))
  const invalidationAttempt = assertWriteAttempt(invalidated.added, ['governor-proposal'])
  assert.equal(invalidated.audit.length, 1)
  assert.equal(invalidated.audit[0]!.event, 'approval-invalidated')
  assert.equal(invalidated.audit[0]!.details.attemptId, invalidationAttempt.attemptId)
})

test('S4-4: kernel failure emits evidence before writes; proposal-rejected is the only commit event', async (t) => {
  const context = await openGovernorTestFixture({
    prefix: 'governor-s4-4-',
    authorize: async () => {
      throw new Error('kernel unavailable')
    },
  })
  t.after(async () => {
    await context.close()
    await rm(context.dir, { recursive: true, force: true })
  })
  await context.governor.submit(PROPOSER, rawProposal())
  context.advance()
  const failed = await slice(context, () => context.governor.evaluate(PROPOSER, 'proposal-synthetic-001'))
  const attempt = assertWriteAttempt(failed.added, ['intent-refusal', 'governor-proposal'])
  assert.deepEqual(failed.audit.map((entry) => entry.event), ['kernel-authorization-failed', 'proposal-rejected'])
  assert.equal('attemptId' in failed.audit[0]!.details, false)
  assert.equal(failed.audit[1]!.details.attemptId, attempt.attemptId)
})

test('S4-5: charter integrity failures and audit queries journal only the mapped audit-only attempts', async (t) => {
  // Rows 19a and 3a: charter integrity failure on currentCharter and amend.
  const charterContext = await openGovernorTestFixture({ prefix: 'governor-s4-5-charter-' })
  t.after(async () => {
    await charterContext.close()
    await rm(charterContext.dir, { recursive: true, force: true })
  })
  const head = await charterContext.governor.currentCharter()
  await charterContext.repository.put({ tenantId: 'governor', principalId: 'governor-test' }, {
    id: 'charter-head',
    type: 'charter',
    fields: { kind: 'charter-head', charterId: 'charter-demo', currentVersion: 0, currentDigest: head!.digest },
  })
  const currentFailure = await refusalSlice(charterContext, () => charterContext.governor.currentCharter(), 'conflict')
  assertAuditOnly(currentFailure.added)
  assert.equal(currentFailure.audit.length, 1)
  assert.equal(currentFailure.audit[0]!.event, 'integrity-failure')
  assert.equal('attemptId' in currentFailure.audit[0]!.details, false)

  const amendFailure = await refusalSlice(
    charterContext,
    () => charterContext.governor.amendCharter(AUTHORITY, charterInput({ authorizedObjective: 'Amended' }), JUSTIFICATION),
    'conflict',
  )
  assertAuditOnly(amendFailure.added)
  assert.equal(amendFailure.audit.at(-1)!.event, 'integrity-failure')
  assert.equal('attemptId' in amendFailure.audit.at(-1)!.details, false)

  // Row 19b: valid verifyAudit has no attempt; invalid verifyAudit has one audit-only attempt.
  const auditContext = await openGovernorTestFixture({ prefix: 'governor-s4-5-audit-' })
  t.after(async () => {
    await auditContext.close()
    await rm(auditContext.dir, { recursive: true, force: true })
  })
  const beforeVerify = entries(auditContext).length
  assert.deepEqual(await auditContext.governor.verifyAudit(), { valid: true, errors: [] })
  await auditContext.governor.auditEntries()
  assert.equal(entries(auditContext).length, beforeVerify)
  const auditPath = auditContext.storage.auditPath
  const lines = (await readFile(auditPath, 'utf8')).trim().split('\n')
  const altered = JSON.parse(lines[0]!)
  altered.details.injected = true
  await writeFile(auditPath, `${JSON.stringify(altered)}\n`, 'utf8')
  const beforeInvalid = entries(auditContext).length
  const verification = await auditContext.governor.verifyAudit()
  assert.equal(verification.valid, false)
  const invalidAdded = entries(auditContext).slice(beforeInvalid)
  const invalidAttempt = assertAuditOnly(invalidAdded)
  assert.equal(invalidAttempt.details.actor, 'governor-storage')
  assert.equal(auditContext.storage.isFailClosed(), true)
  assert.equal(existsSync(join(auditContext.stateDir, 'governor-audit.jsonl.integrity-failures')), true)

  // Row 19c: invalid auditEntries throws conflict after one audit-only attempt.
  const entriesContext = await openGovernorTestFixture({ prefix: 'governor-s4-5-entries-' })
  t.after(async () => {
    await entriesContext.close()
    await rm(entriesContext.dir, { recursive: true, force: true })
  })
  const entriesPath = entriesContext.storage.auditPath
  const entryLines = (await readFile(entriesPath, 'utf8')).trim().split('\n')
  const entryAltered = JSON.parse(entryLines[0]!)
  entryAltered.details.injected = true
  await writeFile(entriesPath, `${JSON.stringify(entryAltered)}\n`, 'utf8')
  const beforeEntries = entries(entriesContext).length
  await assert.rejects(entriesContext.governor.auditEntries(), refusesCode('conflict'))
  assertAuditOnly(entries(entriesContext).slice(beforeEntries))
  assert.equal(entriesContext.storage.isFailClosed(), true)
})

test('S4-6: lifecycle uses only the narrow port, serializes concurrent calls, and fails closed on lock-path replacement', async (t) => {
  const context = await openGovernorTestFixture({ prefix: 'governor-s4-6-' })
  t.after(async () => {
    try {
      await context.close()
    } catch {
      // Lock-path replacement makes close fail closed after the assertion below.
    }
    await rm(context.dir, { recursive: true, force: true })
  })
  const port = createGovernorOperationPort(context.storage)
  assert.deepEqual(Object.keys(port), ['withOperationScope'])
  assert.equal(Object.isFrozen(port), true)
  assert.equal('auditLog' in context.governor, false)
  assert.throws(() => new GovernorLifecycle({} as never), refusesCode('invalid-input'))

  // Two concurrent submits run as two complete serialized attempts.
  const before = entries(context).length
  const [first, second] = await Promise.all([
    context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-concurrent-001' })),
    context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-concurrent-002' })),
  ])
  assert.equal(fieldsOf(first).proposalId, 'proposal-concurrent-001')
  assert.equal(fieldsOf(second).proposalId, 'proposal-concurrent-002')
  const added = entries(context).slice(before)
  assert.equal(added.length, 8)
  assert.deepEqual(added.map((entry) => entry.kind), [
    'operation-attempt',
    'operation-writes-applied',
    'operation-commit',
    'operation-completed',
    'operation-attempt',
    'operation-writes-applied',
    'operation-commit',
    'operation-completed',
  ])
  assert.notEqual(added[0]!.attemptId, added[4]!.attemptId)

  // Replacing the lock file path fails closed before any new lifecycle attempt or audit entry.
  const recoveryBefore = entries(context).length
  const auditBefore = await readFile(context.storage.auditPath, 'utf8')
  await unlink(context.storage.lockPath)
  await writeFile(context.storage.lockPath, 'replacement\n', 'utf8')
  await assert.rejects(
    context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-lock-lost-003' })),
    refusesCode('store-failure'),
  )
  assert.equal(entries(context).length, recoveryBefore)
  assert.equal(await readFile(context.storage.auditPath, 'utf8'), auditBefore)
  assert.equal(context.storage.isFailClosed(), true)
})