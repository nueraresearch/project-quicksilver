import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { computeCharterDigest } from './charter.ts'
import { AUTHORITY, GOVERNOR_SCOPE, HUMAN_OTHER, JUSTIFICATION, PROPOSER, charterInput, seedGovernor } from './fixtures.ts'
import { GovernorLifecycle, type GovernorOptions } from './lifecycle.ts'
import type { GovernorIdentity } from './types.ts'

const AT = new Date('2026-12-21T12:00:00.000Z')

async function setup(options: { identity?: Partial<GovernorIdentity>; seedCharter?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'governor-charter-'))
  const repository = new TenantRepository(new MemoryStore(), { now: () => AT })
  await seedGovernor(repository)
  const governorOptions: GovernorOptions = { repository, auditPath: join(dir, 'governor-audit.jsonl') }
  if (options.identity !== undefined) governorOptions.identity = options.identity
  const governor = new GovernorLifecycle(governorOptions)
  if (options.seedCharter !== false) await governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION)
  return { dir, repository, governor }
}

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

test('charter: bootstrap creates version 1, records the sole-operator stamp, and is derived from the chain', async (t) => {
  const { dir, repository, governor } = await setup({ seedCharter: false })
  t.after(() => rm(dir, { recursive: true, force: true }))

  assert.equal(await governor.currentCharter(), undefined)
  const charter = await governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION)

  assert.equal(charter.version, 1)
  assert.equal(charter.previousVersionDigest, null)
  assert.equal(charter.authorityPrincipalId, 'jeremy-bebe')
  assert.equal(charter.approvedBy, 'jeremy-bebe')
  assert.deepEqual(charter.approvalEvidence, { justification: JUSTIFICATION, soleOperatorOverride: true })
  const { digest, ...withoutDigest } = charter
  assert.equal(computeCharterDigest(withoutDigest), digest)
  assert.match(digest, /^sha256:[0-9a-f]{64}$/)

  const stored = await governor.currentCharter()
  assert.deepEqual(stored, charter)
  const entries = governor.auditEntries()
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.event, 'charter-bootstrapped')
  assert.equal(entries[0]?.details.version, 1)
  assert.equal(entries[0]?.details.digest, digest)

  const head = await repository.get(GOVERNOR_SCOPE, 'charter', 'charter-head')
  assert.equal(head?.fields.currentVersion, 1)
  assert.equal(head?.fields.currentDigest, digest)
})

test('charter: bootstrap runs once and refuses a second bootstrap, agents, other humans, and a configuration mismatch', async (t) => {
  const { dir, repository, governor } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))

  await assert.rejects(governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION), refusesCode('conflict'))
  await assert.rejects(governor.bootstrapCharter(PROPOSER, charterInput(), JUSTIFICATION), refusesCode('unauthorized'))
  await assert.rejects(
    governor.bootstrapCharter({ principalId: 'jeremy-bebe', human: false }, charterInput(), JUSTIFICATION),
    refusesCode('unauthorized'),
  )
  await assert.rejects(governor.bootstrapCharter(HUMAN_OTHER, charterInput(), JUSTIFICATION), refusesCode('unauthorized'))
  await assert.rejects(governor.bootstrapCharter(AUTHORITY, charterInput(), 'too short'), refusesCode('invalid-input'))
  assert.equal((await repository.list(GOVERNOR_SCOPE, 'charter')).length, 2)

  const mismatchDir = await mkdtemp(join(tmpdir(), 'governor-charter-'))
  t.after(() => rm(mismatchDir, { recursive: true, force: true }))
  const mismatchRepository = new TenantRepository(new MemoryStore(), { now: () => AT })
  await seedGovernor(mismatchRepository)
  const mismatch = new GovernorLifecycle({
    repository: mismatchRepository,
    auditPath: join(mismatchDir, 'governor-audit.jsonl'),
    identity: { soleOperatorId: 'someone-else' },
  })
  await assert.rejects(mismatch.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION), refusesCode('unauthorized'))
  assert.equal((await mismatchRepository.list(GOVERNOR_SCOPE, 'charter')).length, 0)

  const verifierIsAuthority = { ...mismatchRepository }
  assert.ok(verifierIsAuthority)
  assert.throws(
    () =>
      new GovernorLifecycle({
        repository: mismatchRepository,
        auditPath: join(mismatchDir, 'other-audit.jsonl'),
        identity: { verifierPrincipalId: 'jeremy-bebe' },
      }),
    (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'invalid-input',
  )
})

test('charter: an authorized amendment makes version 2 chained to version 1 and keeps version 1 intact', async (t) => {
  const { dir, repository, governor } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const version1 = await repository.get(GOVERNOR_SCOPE, 'charter', 'charter-v1')
  const digest1 = version1?.fields.digest

  const amendedInput = charterInput({
    authorizedObjective: 'Demonstrate governed changes with a narrowed objective',
    antiGoals: charterInput().antiGoals.filter((antiGoal) => antiGoal.id !== 'anti-goal-charter-override'),
  })
  const version2 = await governor.amendCharter(AUTHORITY, amendedInput, 'Narrow the objective and retire one anti-goal.')

  assert.equal(version2.version, 2)
  assert.equal(version2.previousVersionDigest, digest1)
  assert.notEqual(version2.digest, digest1)
  assert.equal(version2.antiGoals.length, 1)
  assert.deepEqual(await repository.get(GOVERNOR_SCOPE, 'charter', 'charter-v1'), version1)
  assert.equal((await governor.currentCharter())?.version, 2)

  const entries = governor.auditEntries()
  const amendment = entries.at(-1)
  assert.equal(amendment?.event, 'charter-amended')
  assert.equal(amendment?.details.version, 2)
  assert.equal(amendment?.details.previousVersionDigest, digest1)
  assert.equal(amendment?.details.soleOperatorOverride, true)
})

test('charter: agents, other humans, and short justifications cannot amend or remove an anti-goal', async (t) => {
  const { dir, repository, governor } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const withoutAntiGoal = charterInput({ antiGoals: [] })

  await assert.rejects(governor.amendCharter(PROPOSER, withoutAntiGoal, 'Agent attempts to remove anti-goals.'), refusesCode('unauthorized'))
  await assert.rejects(
    governor.amendCharter({ principalId: 'entity-synthetic-agent', human: true }, withoutAntiGoal, 'Agent with a human flag tries it.'),
    refusesCode('unauthorized'),
  )
  await assert.rejects(governor.amendCharter(HUMAN_OTHER, withoutAntiGoal, 'Another human tries to remove anti-goals.'), refusesCode('unauthorized'))
  await assert.rejects(governor.amendCharter(AUTHORITY, withoutAntiGoal, 'short'), refusesCode('invalid-input'))

  assert.equal((await governor.currentCharter())?.version, 1)
  assert.equal((await governor.currentCharter())?.antiGoals.length, 2)
  assert.equal((await repository.list(GOVERNOR_SCOPE, 'charter')).length, 2)
})

test('charter: a moved-back pointer, a missing version, or an altered version is a detected rollback and fails closed', async (t) => {
  const { dir, repository, governor } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const version1 = await governor.currentCharter()
  const version2 = await governor.amendCharter(AUTHORITY, charterInput({ authorizedObjective: 'Second version' }), JUSTIFICATION)
  assert.equal(version2.version, 2)

  // Move the head pointer back to version 1.
  await repository.put(GOVERNOR_SCOPE, {
    id: 'charter-head',
    type: 'charter',
    fields: { kind: 'charter-head', charterId: 'charter-demo', currentVersion: 1, currentDigest: version1?.digest },
  })
  await assert.rejects(governor.currentCharter(), refusesCode('conflict'))
  assert.ok(governor.auditEntries().some((entry) => entry.event === 'integrity-failure'))

  // Restore the pointer, then delete version 2 from the store.
  await repository.put(GOVERNOR_SCOPE, {
    id: 'charter-head',
    type: 'charter',
    fields: { kind: 'charter-head', charterId: 'charter-demo', currentVersion: 2, currentDigest: version2.digest },
  })
  assert.equal((await governor.currentCharter())?.version, 2)
  await repository.delete(GOVERNOR_SCOPE, 'charter', 'charter-v2')
  await assert.rejects(governor.currentCharter(), refusesCode('conflict'))

  // Restore version 2 from the returned object, then alter version 1's content.
  await repository.put(GOVERNOR_SCOPE, { id: 'charter-v2', type: 'charter', fields: { kind: 'charter-version', ...version2 } })
  assert.equal((await governor.currentCharter())?.version, 2)
  const storedV1 = await repository.get(GOVERNOR_SCOPE, 'charter', 'charter-v1')
  await repository.put(GOVERNOR_SCOPE, {
    id: 'charter-v1',
    type: 'charter',
    fields: { ...storedV1!.fields, authorizedObjective: 'Tampered objective' },
  })
  await assert.rejects(governor.currentCharter(), refusesCode('conflict'))
})

test('process definition: the governor process is stored as provenance and is not the enforcement', async (t) => {
  const { dir, repository, governor } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const record = await governor.ensureProcessDefinition()
  assert.equal(record.id, 'process-governor-decision-lifecycle')
  assert.equal(record.type, 'workflow')
  assert.equal(record.tenantId, 'governor')
  assert.ok((record.fields.states as string[]).includes('VERIFICATION_INCONCLUSIVE'))
  assert.ok((record.fields.states as string[]).includes('AWAITING_AUTHORIZATION'))
  // Calling it again is idempotent and does not rewrite the provenance record.
  const again = await governor.ensureProcessDefinition()
  assert.deepEqual(again, record)
})
