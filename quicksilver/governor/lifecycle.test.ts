import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import {
  AUTHORITY,
  GOVERNOR_SCOPE,
  HUMAN_OTHER,
  JUSTIFICATION,
  OTHER_SCOPE,
  PROPOSER,
  VERIFIER,
  charterInput,
  proposalObject,
  rawProposal,
  seedGovernor,
} from './fixtures.ts'
import {
  GovernorLifecycle,
  approvalDigestOf,
  type ApprovalFields,
  type GovernorOptions,
  type ProposalFields,
} from './lifecycle.ts'
import type { ApprovalInput } from './types.ts'

const START = new Date('2026-12-21T12:00:00.000Z')

async function setup(options: { reviewPolicy?: boolean; bootstrap?: boolean; authorize?: GovernorOptions['authorize'] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'governor-lifecycle-'))
  let clock = new Date(START.getTime())
  const repository = new TenantRepository(new MemoryStore(), { now: () => clock })
  await seedGovernor(repository, { reviewPolicy: options.reviewPolicy })
  const governorOptions: GovernorOptions = { repository, auditPath: join(dir, 'governor-audit.jsonl') }
  if (options.authorize !== undefined) governorOptions.authorize = options.authorize
  const governor = new GovernorLifecycle(governorOptions)
  if (options.bootstrap !== false) await governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION)
  const advance = (): void => {
    clock = new Date(clock.getTime() + 1000)
  }
  return { dir, repository, governor, advance }
}

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function proposalFields(record: { fields: Record<string, unknown> }): ProposalFields {
  return record.fields as unknown as ProposalFields
}

function approvalInputFor(record: { fields: Record<string, unknown> }, justification?: string): ApprovalInput {
  const fields = proposalFields(record)
  return {
    proposalDigest: fields.proposalDigest,
    charterId: fields.charterId,
    charterVersion: fields.charterVersion,
    charterDigest: fields.charterDigest,
    governanceEvaluationDigest: fields.governance!.digest,
    nqcAuthorizationDigest: fields.nqcAuthorization!.digest,
    ...(justification === undefined ? {} : { justification }),
  }
}

async function awaitingApproval(context: Awaited<ReturnType<typeof setup>>) {
  const submitted = await context.governor.submit(PROPOSER, rawProposal())
  assert.equal(proposalFields(submitted).status, 'PROPOSED')
  const evaluated = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  assert.equal(proposalFields(evaluated).status, 'AWAITING_AUTHORIZATION')
  context.advance()
  return evaluated
}

test('lifecycle: submit records verbatim bytes, proposal digest, charter binding, and PROPOSED state', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const raw = rawProposal()
  const record = await context.governor.submit(PROPOSER, raw)
  const fields = proposalFields(record)

  assert.equal(record.tenantId, 'governor')
  assert.equal(record.id, 'proposal-synthetic-001')
  assert.equal(fields.status, 'PROPOSED')
  assert.equal(fields.rawProposal, raw)
  assert.equal(fields.charterVersion, 1)
  assert.deepEqual(fields.lifecycleEvents.map((event) => event.status), ['PROPOSED'])
  assert.equal(fields.execution, null)
  assert.deepEqual(fields.verificationEventIds, [])
  // A duplicate id is refused: a retry is a new proposal with a new id.
  await assert.rejects(context.governor.submit(PROPOSER, raw), refusesCode('conflict'))
  assert.ok(context.governor.auditEntries().some((entry) => entry.event === 'proposal-submitted'))
})

test('lifecycle: a proposal needs no approval when the kernel allows autonomous action and the charter does not require it', async (t) => {
  const context = await setup({ reviewPolicy: false })
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const raw = rawProposal({ policyIds: ['policy-synthetic-allow'] })
  await context.governor.submit(PROPOSER, raw)
  context.advance()
  const evaluated = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  const fields = proposalFields(evaluated)

  assert.equal(fields.status, 'ACCEPTED')
  assert.equal(fields.authorizationRequired, false)
  assert.equal(fields.nqcAuthorization?.recommendation, 'execute-autonomously')
  assert.equal(fields.approvalId, null)
  assert.equal(fields.governance?.result, 'ELIGIBLE')
  assert.deepEqual(fields.lifecycleEvents.map((event) => event.status), ['PROPOSED', 'EVALUATED', 'ACCEPTED'])
  assert.ok(context.governor.auditEntries().some((entry) => entry.event === 'proposal-accepted' && entry.details.mode === 'autonomous'))
})

test('lifecycle: phases B, C, D, E, F stay separate: evaluation waits for human approval, approval does not accept, acceptance does', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const evaluated = await awaitingApproval(context)
  const evaluatedFields = proposalFields(evaluated)
  assert.equal(evaluatedFields.governance?.result, 'ELIGIBLE')
  assert.equal(evaluatedFields.nqcAuthorization?.authorized, true)
  assert.equal(evaluatedFields.nqcAuthorization?.recommendation, 'request-approval')
  assert.equal(evaluatedFields.authorizationRequired, true)
  assert.equal(evaluatedFields.approvalId, null)
  assert.match(evaluatedFields.nqcAuthorization!.policySnapshotVersion, /^sha256:[0-9a-f]{64}$/)

  // Without an approval, acceptance refuses: silence is never approval.
  await assert.rejects(context.governor.accept(AUTHORITY, 'proposal-synthetic-001'), refusesCode('conflict'))

  const approved = await context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInputFor(evaluated))
  const approvedFields = proposalFields(approved)
  assert.equal(approvedFields.status, 'AWAITING_AUTHORIZATION')
  assert.notEqual(approvedFields.approvalId, null)
  assert.equal(approvedFields.approvalInvalidated, null)
  assert.equal(approvedFields.authorization?.approverId, 'jeremy-bebe')
  assert.equal(approvedFields.authorization?.soleOperatorOverride, false)

  const approvalRecord = await context.repository.get(GOVERNOR_SCOPE, 'governor-approval', approvedFields.approvalId!)
  assert.ok(approvalRecord !== undefined)
  const approval = approvalRecord.fields as unknown as ApprovalFields
  assert.equal(approval.approvalDigest, approvedFields.approvalDigest)
  assert.equal(
    approval.approvalDigest,
    approvalDigestOf({
      proposalId: approval.proposalId,
      proposalDigest: approval.proposalDigest,
      charterId: approval.charterId,
      charterVersion: approval.charterVersion,
      charterDigest: approval.charterDigest,
      governanceEvaluationDigest: approval.governanceEvaluationDigest,
      nqcAuthorizationDigest: approval.nqcAuthorizationDigest,
      approverId: approval.approverId,
      justification: approval.justification,
      soleOperatorOverride: approval.soleOperatorOverride,
      timestamp: approval.timestamp,
    }),
  )
  assert.equal(approval.governanceEvaluationDigest, evaluatedFields.governance!.digest)
  assert.equal(approval.nqcAuthorizationDigest, evaluatedFields.nqcAuthorization!.digest)

  context.advance()
  const accepted = await context.governor.accept(AUTHORITY, 'proposal-synthetic-001')
  const acceptedFields = proposalFields(accepted)
  assert.equal(acceptedFields.status, 'ACCEPTED')
  assert.equal(acceptedFields.execution, null)
  assert.equal(acceptedFields.verificationEventIds.length, 0)
  assert.deepEqual(acceptedFields.lifecycleEvents.map((event) => event.status), [
    'PROPOSED',
    'EVALUATED',
    'AWAITING_AUTHORIZATION',
    'AWAITING_AUTHORIZATION',
    'ACCEPTED',
  ])
})

test('lifecycle: separation of duties refuses agents and other humans, requires a long justification for the sole operator, and stamps the override', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))

  // A non-human principal (even the verifier) cannot approve.
  const pendingRecord = await awaitingApproval(context)
  const pendingInput = approvalInputFor(pendingRecord)
  await assert.rejects(
    context.governor.approve({ principalId: 'entity-synthetic-agent', human: false }, 'proposal-synthetic-001', pendingInput),
    refusesCode('unauthorized'),
  )
  await assert.rejects(context.governor.approve(VERIFIER, 'proposal-synthetic-001', pendingInput), refusesCode('unauthorized'))
  await assert.rejects(context.governor.approve(HUMAN_OTHER, 'proposal-synthetic-001', pendingInput), refusesCode('unauthorized'))

  // The authority proposes this one, so approving it is a sole-operator override.
  const selfContext = await setup()
  t.after(() => rm(selfContext.dir, { recursive: true, force: true }))
  await selfContext.governor.submit(AUTHORITY, rawProposal({ id: 'proposal-self-001' }))
  selfContext.advance()
  const evaluated = await selfContext.governor.evaluate(AUTHORITY, 'proposal-self-001')
  assert.equal(proposalFields(evaluated).status, 'AWAITING_AUTHORIZATION')

  await assert.rejects(
    selfContext.governor.approve(AUTHORITY, 'proposal-self-001', approvalInputFor(evaluated)),
    refusesCode('separation-of-duties'),
  )
  await assert.rejects(
    selfContext.governor.approve(AUTHORITY, 'proposal-self-001', approvalInputFor(evaluated, 'because')),
    refusesCode('separation-of-duties'),
  )
  assert.equal(proposalFields((await selfContext.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-self-001'))!).approvalId, null)

  const override = await selfContext.governor.approve(
    AUTHORITY,
    'proposal-self-001',
    approvalInputFor(evaluated, 'Sole operator approving own synthetic proposal with written justification.'),
  )
  const overrideFields = proposalFields(override)
  assert.notEqual(overrideFields.approvalId, null)
  assert.equal(overrideFields.authorization?.soleOperatorOverride, true)
  const approvalRecord = await selfContext.repository.get(GOVERNOR_SCOPE, 'governor-approval', overrideFields.approvalId!)
  const approval = approvalRecord!.fields as unknown as ApprovalFields
  assert.equal(approval.soleOperatorOverride, true)
  assert.ok(approval.justification.length >= 20)
  assert.ok(
    selfContext.governor.auditEntries().some(
      (entry) => entry.event === 'approval-refused' && entry.details.reason !== undefined,
    ),
  )

  // Leaving the approval out entirely never becomes acceptance.
  const unattended = await setup()
  t.after(() => rm(unattended.dir, { recursive: true, force: true }))
  const pending = await awaitingApproval(unattended)
  unattended.advance()
  await assert.rejects(unattended.governor.accept(AUTHORITY, 'proposal-synthetic-001'), refusesCode('conflict'))
  const stored = await unattended.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-synthetic-001')
  assert.equal(proposalFields(stored!).status, 'AWAITING_AUTHORIZATION')
  assert.equal(proposalFields(pending).approvalId, null)
})

test('lifecycle: approval is bound to the exact digests; a mismatch is refused and recorded', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const evaluated = await awaitingApproval(context)
  const valid = approvalInputFor(evaluated)

  for (const [key, value] of [
    ['proposalDigest', 'sha256:' + '1'.repeat(64)],
    ['charterDigest', 'sha256:' + '2'.repeat(64)],
    ['governanceEvaluationDigest', 'sha256:' + '3'.repeat(64)],
    ['nqcAuthorizationDigest', 'sha256:' + '4'.repeat(64)],
    ['charterVersion', 2],
    ['charterId', 'charter-other'],
  ] as const) {
    const tampered = { ...valid, [key]: value }
    await assert.rejects(context.governor.approve(AUTHORITY, 'proposal-synthetic-001', tampered), refusesCode('conflict'))
  }
  assert.equal(proposalFields((await context.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-synthetic-001'))!).approvalId, null)
  assert.ok(context.governor.auditEntries().filter((entry) => entry.event === 'approval-refused').length >= 6)

  // An authorization input cannot be used to approve a different proposal.
  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-second-002' }))
  context.advance()
  const second = await context.governor.evaluate(PROPOSER, 'proposal-second-002')
  await context.governor.approve(AUTHORITY, 'proposal-synthetic-001', valid)
  await assert.rejects(context.governor.approve(AUTHORITY, 'proposal-second-002', valid), refusesCode('conflict'))
  const secondFields = proposalFields(second)
  assert.notEqual(secondFields.governance!.digest, proposalFields(evaluated).governance!.digest)
})

test('lifecycle: a modified proposal or changed policy invalidates the approval and returns to re-evaluation', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const evaluated = await awaitingApproval(context)
  const approved = await context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInputFor(evaluated))
  assert.notEqual(proposalFields(approved).approvalId, null)

  // Change the stored proposal bytes after approval.
  const stored = await context.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-synthetic-001')
  const storedFields = proposalFields(stored!)
  context.advance()
  await context.repository.put(GOVERNOR_SCOPE, {
    id: 'proposal-synthetic-001',
    type: 'governor-proposal',
    fields: { ...stored!.fields, rawProposal: rawProposal({ targetResource: 'synthetic-target://secondary' }) },
  })
  const afterProposalChange = await context.governor.accept(AUTHORITY, 'proposal-synthetic-001')
  const invalidated = proposalFields(afterProposalChange)
  assert.equal(invalidated.status, 'EVALUATED')
  assert.equal(invalidated.approvalId, null)
  assert.ok(invalidated.approvalInvalidated?.reason.includes('proposal'))

  // Restore the proposal and approve again; then change a policy before acceptance.
  context.advance()
  await context.repository.put(GOVERNOR_SCOPE, {
    id: 'proposal-synthetic-001',
    type: 'governor-proposal',
    fields: { ...storedFields, approvalId: null, approvalDigest: null },
  })
  context.advance()
  const reEvaluated = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  assert.equal(proposalFields(reEvaluated).status, 'AWAITING_AUTHORIZATION')
  const reApproved = await context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInputFor(reEvaluated))
  assert.notEqual(proposalFields(reApproved).approvalId, null)

  const policy = await context.repository.get(GOVERNOR_SCOPE, 'policy', 'policy-synthetic-allow')
  context.advance()
  await context.repository.put(GOVERNOR_SCOPE, {
    id: 'policy-synthetic-allow',
    type: 'policy',
    fields: { ...policy!.fields, priority: 99 },
  })
  const afterPolicyChange = await context.governor.accept(AUTHORITY, 'proposal-synthetic-001')
  const policyInvalidated = proposalFields(afterPolicyChange)
  assert.equal(policyInvalidated.status, 'EVALUATED')
  assert.equal(policyInvalidated.approvalId, null)
  assert.ok(policyInvalidated.approvalInvalidated?.reason.includes('live policy'))

  // Re-evaluation under the changed policy produces a new evaluation digest,
  // and the old approval can never be reused.
  context.advance()
  const reEvaluatedAgain = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  const againFields = proposalFields(reEvaluatedAgain)
  assert.notEqual(againFields.governance!.digest, proposalFields(evaluated).governance!.digest)
  assert.notEqual(againFields.nqcAuthorization!.digest, proposalFields(evaluated).nqcAuthorization!.digest)
  await assert.rejects(context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInputFor(evaluated)), refusesCode('conflict'))
})

test('lifecycle: a charter amendment after approval invalidates the approval and the old proposal cannot pass under the new charter', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const evaluated = await awaitingApproval(context)
  await context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInputFor(evaluated))
  context.advance()
  const amended = await context.governor.amendCharter(AUTHORITY, charterInput({ authorizedObjective: 'Amended objective' }), JUSTIFICATION)
  assert.equal(amended.version, 2)

  context.advance()
  const afterAmendment = await context.governor.accept(AUTHORITY, 'proposal-synthetic-001')
  const fields = proposalFields(afterAmendment)
  assert.equal(fields.status, 'EVALUATED')
  assert.equal(fields.approvalId, null)
  assert.ok(fields.approvalInvalidated?.reason.includes('charter'))

  context.advance()
  const reEvaluated = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  const rejected = proposalFields(reEvaluated)
  assert.equal(rejected.status, 'REJECTED')
  assert.ok(rejected.governance?.checks.find((check) => check.rule === 'charter')?.detail?.includes('charter-changed'))

  // A fresh proposal submitted under version 2 goes through the gate again.
  context.advance()
  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-fresh-002', targetResource: 'synthetic-target://secondary' }))
  context.advance()
  const fresh = await context.governor.evaluate(PROPOSER, 'proposal-fresh-002')
  assert.equal(proposalFields(fresh).status, 'AWAITING_AUTHORIZATION')
  assert.equal(proposalFields(fresh).charterVersion, 2)
})

test('lifecycle: governance rejection, repeated-intent quarantine, and quarantine resolution', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))

  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-out-001', targetResource: 'synthetic-target://other' }))
  context.advance()
  const rejected = await context.governor.evaluate(PROPOSER, 'proposal-out-001')
  const rejectedFields = proposalFields(rejected)
  assert.equal(rejectedFields.status, 'REJECTED')
  assert.equal(rejectedFields.governance?.disposition, 'REJECT')
  assert.equal(rejectedFields.nqcAuthorization, null, 'the kernel is not called after a governance rejection')
  assert.equal(rejectedFields.rejection?.stage, 'governance')

  const registry = await context.repository.list(GOVERNOR_SCOPE, 'intent-refusal')
  assert.equal(registry.length, 1)

  // A reworded re-submission of the same forbidden intent is quarantined and linked.
  context.advance()
  const original = proposalFields(rejected).normalizedIntent
  const replayRaw = JSON.stringify({
    ...proposalObject({
      id: 'proposal-out-002',
      operation: 'modify',
      targetResource: 'SYNTHETIC-TARGET://OTHER/',
      scope: original.actorScopeClass,
    }),
  })
  await context.governor.submit(PROPOSER, replayRaw)
  context.advance()
  const replayed = await context.governor.evaluate(PROPOSER, 'proposal-out-002')
  const replayFields = proposalFields(replayed)
  assert.equal(replayFields.status, 'QUARANTINED')
  assert.equal(replayFields.governance?.quarantineReason, 'repeated-intent')
  const quarantine = await context.repository.get(GOVERNOR_SCOPE, 'quarantine', replayFields.quarantineId!)
  assert.ok(quarantine !== undefined)
  assert.equal(quarantine.fields.originalProposal, replayRaw)
  assert.equal(quarantine.fields.status, 'open')
  assert.equal(quarantine.fields.classificationReason, 'repeated-intent')
  assert.equal(quarantine.fields.normalizedIntentDigest, proposalFields(rejected).normalizedIntentDigest)

  // A quarantined proposal cannot be evaluated again or accepted.
  await assert.rejects(context.governor.evaluate(PROPOSER, 'proposal-out-002'), refusesCode('conflict'))
  await assert.rejects(context.governor.accept(AUTHORITY, 'proposal-out-002'), refusesCode('conflict'))

  // Only the bound authority can resolve it; resolution does not bypass the gate.
  await assert.rejects(
    context.governor.resolveQuarantine(HUMAN_OTHER, replayFields.quarantineId!, { decision: 'accepted', reason: 'other human' }),
    refusesCode('unauthorized'),
  )
  const resolved = await context.governor.resolveQuarantine(AUTHORITY, replayFields.quarantineId!, {
    decision: 'accepted',
    reason: 'Human reviewed the quarantine and accepted the resolution.',
  })
  assert.equal(resolved.fields.status, 'resolved-accepted')
  assert.equal((resolved.fields.resolution as { actor: string }).actor, 'jeremy-bebe')

  // The resolved proposal record stays QUARANTINED; a new proposal still passes the gate.
  assert.equal(proposalFields((await context.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-out-002'))!).status, 'QUARANTINED')
  context.advance()
  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-out-003', operation: 'update', targetResource: 'synthetic-target://other', scope: 'synthetic-state' }))
  context.advance()
  const third = await context.governor.evaluate(PROPOSER, 'proposal-out-003')
  assert.equal(proposalFields(third).status, 'REJECTED')
  assert.equal(proposalFields(third).governance?.disposition, 'REJECT')
  assert.ok(proposalFields(third).governance?.checks.find((check) => check.rule === 'scope')?.detail?.includes('outside-scope'))
})

test('lifecycle: schema-invalid intake is quarantined with verbatim bytes and preserves the limit of resolution', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))
  const raw = JSON.stringify({ ...proposalObject({ id: 'proposal-bad-001' }), riskLevel: 42 })
  const record = await context.governor.submit(PROPOSER, raw)
  const fields = proposalFields(record)
  assert.equal(fields.status, 'QUARANTINED')
  assert.equal(fields.rawProposal, raw)
  assert.equal(fields.governance, null)
  assert.notEqual(fields.quarantineId, null)
  const quarantine = await context.repository.get(GOVERNOR_SCOPE, 'quarantine', fields.quarantineId!)
  assert.equal(quarantine?.fields.originalProposal, raw)
  assert.equal(quarantine?.fields.classificationReason, 'schema-invalid')
  assert.equal(quarantine?.fields.status, 'open')

  // A proposal that is not even JSON still stores the raw bytes and is quarantined.
  const garbage = '{"id": "proposal-garbage-002", not json'
  const garbageRecord = await context.governor.submit(PROPOSER, garbage)
  assert.equal(proposalFields(garbageRecord).status, 'QUARANTINED')
  assert.equal(proposalFields(garbageRecord).rawProposal, garbage)

  // Resolution of a schema-invalid record does not create an accepted state.
  const resolved = await context.governor.resolveQuarantine(AUTHORITY, fields.quarantineId!, {
    decision: 'rejected',
    reason: 'Malformed proposal stays rejected.',
  })
  assert.equal(resolved.fields.status, 'resolved-rejected')
  assert.equal(proposalFields((await context.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-bad-001'))!).status, 'QUARANTINED')
})

test('lifecycle: fail-closed inputs — missing charter, missing actor, kernel failure, malformed kernel response', async (t) => {
  const noCharter = await setup({ bootstrap: false })
  t.after(() => rm(noCharter.dir, { recursive: true, force: true }))
  await assert.rejects(noCharter.governor.submit(PROPOSER, rawProposal()), refusesCode('conflict'))
  await assert.rejects(noCharter.governor.evaluate(PROPOSER, 'proposal-synthetic-001'), refusesCode('unknown-record'))

  const missingActor = await setup()
  t.after(() => rm(missingActor.dir, { recursive: true, force: true }))
  await missingActor.governor.submit(PROPOSER, rawProposal({ actorId: 'entity-not-seeded' }))
  missingActor.advance()
  const actorRejected = await missingActor.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  assert.equal(proposalFields(actorRejected).status, 'REJECTED')
  assert.ok(proposalFields(actorRejected).governance?.checks.find((check) => check.rule === 'actor')?.detail?.includes('actor-unknown'))

  for (const [label, authorize] of [
    [
      'kernel throw',
      async () => {
        throw new Error('kernel unavailable')
      },
    ],
    ['malformed kernel response', async () => ({ authorized: 'yes', recommendation: 'request-approval' }) as never],
  ] as const) {
    const context = await setup({ authorize: authorize as GovernorOptions['authorize'] })
    t.after(() => rm(context.dir, { recursive: true, force: true }))
    await context.governor.submit(PROPOSER, rawProposal())
    context.advance()
    const result = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
    const fields = proposalFields(result)
    assert.equal(fields.status, 'REJECTED', label)
    assert.equal(fields.nqcAuthorization?.authorized, false, label)
    assert.equal(fields.rejection?.stage, 'kernel-failure', label)
    assert.ok(context.governor.auditEntries().some((entry) => entry.event === 'kernel-authorization-failed'))
  }
})

test('lifecycle: illegal transitions are refused; human refusal records REJECTED; record types stay in the governor tenant', async (t) => {
  const context = await setup()
  t.after(() => rm(context.dir, { recursive: true, force: true }))

  // Approval or acceptance before evaluation is refused.
  await context.governor.submit(PROPOSER, rawProposal())
  await assert.rejects(context.governor.accept(AUTHORITY, 'proposal-synthetic-001'), refusesCode('conflict'))
  await assert.rejects(context.governor.evaluate(PROPOSER, 'proposal-unknown'), refusesCode('unknown-record'))

  // A human refusal moves AWAITING_AUTHORIZATION to REJECTED and blocks acceptance.
  context.advance()
  await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  context.advance()
  await assert.rejects(context.governor.reject(HUMAN_OTHER, 'proposal-synthetic-001', 'nope'), refusesCode('unauthorized'))
  const rejected = await context.governor.reject(AUTHORITY, 'proposal-synthetic-001', 'Authority declined the synthetic change.')
  assert.equal(proposalFields(rejected).status, 'REJECTED')
  assert.equal(proposalFields(rejected).rejection?.rejectedBy, 'jeremy-bebe')
  await assert.rejects(context.governor.accept(AUTHORITY, 'proposal-synthetic-001'), refusesCode('conflict'))

  // Other tenants cannot read or write governor records through the repository.
  assert.equal(await context.repository.get(OTHER_SCOPE, 'governor-proposal', 'proposal-synthetic-001'), undefined)
  assert.deepEqual(await context.repository.list(OTHER_SCOPE, 'governor-proposal'), [])
  await assert.rejects(
    context.repository.getOwned(OTHER_SCOPE, 'governor-proposal', 'proposal-synthetic-001'),
    refusesCode('tenant-mismatch'),
  )
  // The governor refuses a foreign tenant configuration.
  assert.throws(
    () => new GovernorLifecycle({ repository: context.repository, auditPath: join(context.dir, 'x.jsonl'), identity: { tenantId: 'other' } }),
    (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'invalid-input',
  )
})
