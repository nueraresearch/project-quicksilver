/**
 * Gate 2 adversarial lifecycle tests for approval replay across proposals.
 * Policy/charter invalidation, audit tamper/rollback, tenant isolation, and
 * migration symlink refusals also have Gate 1 coverage; this adds the missing
 * approval-copy attack with its valid approval partner.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import { QuicksilverRefusal } from '../utils/refusal.ts'
import {
  AUTHORITY,
  GOVERNOR_SCOPE,
  PROPOSER,
  openGovernorTestFixture,
  rawProposal,
} from './fixtures.ts'
import type { ApprovalFields, ProposalFields } from './lifecycle.ts'
import type { ApprovalInput } from './types.ts'

const START = new Date('2027-01-02T12:00:00.000Z')

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function proposalFields(record: { fields: Record<string, unknown> }): ProposalFields {
  return record.fields as unknown as ProposalFields
}

function approvalInputFor(record: { fields: Record<string, unknown> }): ApprovalInput {
  const fields = proposalFields(record)
  return {
    proposalDigest: fields.proposalDigest,
    charterId: fields.charterId,
    charterVersion: fields.charterVersion,
    charterDigest: fields.charterDigest,
    governanceEvaluationDigest: fields.governance!.digest,
    nqcAuthorizationDigest: fields.nqcAuthorization!.digest,
  }
}

test('G2-APPROVAL-D: an approval copied to another proposal is refused, while the bound proposal accepts', async (t) => {
  const context = await openGovernorTestFixture({ prefix: 'governor-gate2-approval-', start: START })
  t.after(() => rm(context.dir, { recursive: true, force: true }))

  await context.governor.submit(PROPOSER, rawProposal())
  const first = await context.governor.evaluate(PROPOSER, 'proposal-synthetic-001')
  await context.governor.submit(PROPOSER, rawProposal({ id: 'proposal-other-002', description: 'Different synthetic proposal' }))
  const second = await context.governor.evaluate(PROPOSER, 'proposal-other-002')
  assert.equal(proposalFields(second).status, 'AWAITING_AUTHORIZATION')
  context.advance()

  // Attack 1: present the first proposal's approval input for the second proposal.
  await assert.rejects(
    context.governor.approve(AUTHORITY, 'proposal-other-002', approvalInputFor(first)),
    refusesCode('conflict'),
  )
  // Attack 2: copy the stored approval id/digest onto the second proposal.
  const approvedFirst = await context.governor.approve(AUTHORITY, 'proposal-synthetic-001', approvalInputFor(first))
  const approvalId = proposalFields(approvedFirst).approvalId!
  const approval = await context.repository.get(GOVERNOR_SCOPE, 'governor-approval', approvalId)
  assert.ok(approval !== undefined)
  const approvalFields = approval.fields as unknown as ApprovalFields
  const secondRecord = await context.repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-other-002')
  assert.ok(secondRecord !== undefined)
  context.advance()
  await context.repository.put(GOVERNOR_SCOPE, {
    id: 'proposal-other-002',
    type: 'governor-proposal',
    fields: {
      ...secondRecord.fields,
      approvalId,
      approvalDigest: approvalFields.approvalDigest,
    },
  })
  const refusedSecond = await context.governor.accept(AUTHORITY, 'proposal-other-002')
  const refusedFields = proposalFields(refusedSecond)
  assert.equal(refusedFields.status, 'EVALUATED')
  assert.equal(refusedFields.approvalId, null)
  assert.ok(refusedFields.approvalInvalidated?.reason.includes('different proposal'))

  // False-positive partner: the approval bound to the first proposal still accepts.
  const accepted = await context.governor.accept(AUTHORITY, 'proposal-synthetic-001')
  assert.equal(proposalFields(accepted).status, 'ACCEPTED')
  assert.equal(proposalFields(accepted).approvalId, approvalId)
})
