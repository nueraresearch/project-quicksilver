import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { GOVERNOR_AUDIT_GENESIS, GovernorAuditLog } from './audit.ts'
import { AUTHORITY, GOVERNOR_SCOPE, JUSTIFICATION, charterInput, rawProposal, seedGovernor } from './fixtures.ts'
import { GovernorLifecycle } from './lifecycle.ts'
import { createTransitionalGovernorOperationPort } from './transitional-port.ts'

const AT = new Date('2026-12-21T12:00:00.000Z')

async function tempAuditPath(): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'governor-audit-'))
  return { dir, path: join(dir, 'governor-audit.jsonl') }
}

test('audit: append writes a hash chain and a head checkpoint that verifies on reload', async (t) => {
  const { dir, path } = await tempAuditPath()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const audit = new GovernorAuditLog(path, () => AT)
  const first = audit.append({ event: 'one', actor: 'a', details: { n: 1 } })
  const second = audit.append({ event: 'two', actor: 'b' })
  const third = audit.append({ event: 'three', actor: 'c', details: { n: 3 } })

  assert.equal(first.seq, 1)
  assert.equal(first.prevHash, GOVERNOR_AUDIT_GENESIS)
  assert.equal(second.prevHash, first.hash)
  assert.equal(third.prevHash, second.hash)
  assert.equal(third.seq, 3)

  const head = JSON.parse(await readFile(`${path}.head`, 'utf8'))
  assert.deepEqual(head, { sequence: 3, hash: third.hash })
  const reloaded = new GovernorAuditLog(path, () => AT)
  assert.equal(reloaded.verify().valid, true)
  assert.equal(reloaded.entries().length, 3)
  assert.deepEqual(reloaded.entries()[1]?.details, {})
})

test('audit: editing an entry is detected, recorded, and blocks appends', async (t) => {
  const { dir, path } = await tempAuditPath()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const audit = new GovernorAuditLog(path, () => AT)
  audit.append({ event: 'one', actor: 'a', details: { n: 1 } })
  audit.append({ event: 'two', actor: 'b', details: { n: 2 } })

  const raw = await readFile(path, 'utf8')
  const lines = raw.trim().split('\n')
  const altered = JSON.parse(lines[0]!)
  altered.details.n = 999
  lines[0] = JSON.stringify(altered)
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')

  const verification = audit.verify()
  assert.equal(verification.valid, false)
  assert.ok(verification.errors.some((error) => error.includes('altered')))
  assert.throws(() => audit.append({ event: 'three', actor: 'c' }), (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'conflict')

  const failures = (await readFile(`${path}.integrity-failures`, 'utf8')).trim().split('\n')
  assert.equal(failures.length >= 1, true)
  assert.ok(JSON.parse(failures[0]!).errors.length > 0)

  // A reloaded governor refuses to operate on the tampered log.
  const repository = new TenantRepository(new MemoryStore(), { now: () => AT })
  const reloadedGovernor = new GovernorLifecycle({ port: createTransitionalGovernorOperationPort({ repository, auditPath: path }) })
  await assert.rejects(
    reloadedGovernor.currentCharter(),
    (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'conflict',
  )
})

test('audit: truncating the chain or replacing the checkpoint is detected', async (t) => {
  const { dir, path } = await tempAuditPath()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const audit = new GovernorAuditLog(path, () => AT)
  audit.append({ event: 'one', actor: 'a' })
  audit.append({ event: 'two', actor: 'b' })

  // Truncate one entry while the old checkpoint stays in place.
  const raw = await readFile(path, 'utf8')
  const lines = raw.trim().split('\n')
  await writeFile(path, `${lines[0]}\n`, 'utf8')
  const truncated = audit.verify()
  assert.equal(truncated.valid, false)
  assert.ok(truncated.errors.some((error) => error.includes('head checkpoint')))

  // Restore the log, then replace the checkpoint with a different hash.
  await writeFile(path, `${lines.join('\n')}\n`, 'utf8')
  await writeFile(`${path}.head`, JSON.stringify({ sequence: 2, hash: 'f'.repeat(64) }), 'utf8')
  const replaced = audit.verify()
  assert.equal(replaced.valid, false)
  assert.ok(replaced.errors.some((error) => error.includes('tail does not match')))

  // Remove the checkpoint entirely.
  await unlink(`${path}.head`)
  const missing = audit.verify()
  assert.equal(missing.valid, false)
  assert.ok(missing.errors.some((error) => error.includes('missing')))
})

test('audit: a failed audit append blocks the operation and stores nothing', async (t) => {
  const { dir, path } = await tempAuditPath()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const repository = new TenantRepository(new MemoryStore(), { now: () => AT })
  await seedGovernor(repository)
  const governor = new GovernorLifecycle({ port: createTransitionalGovernorOperationPort({ repository, auditPath: path }) })
  await governor.bootstrapCharter(AUTHORITY, charterInput(), JUSTIFICATION)
  assert.ok((await governor.auditEntries()).some((entry) => entry.event === 'charter-bootstrapped'))
  await unlink(`${path}.head`)

  await assert.rejects(
    governor.submit({ principalId: 'governor-proposer', human: false }, rawProposal()),
    (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'conflict',
  )
  assert.equal(await repository.get(GOVERNOR_SCOPE, 'governor-proposal', 'proposal-synthetic-001'), undefined)
})
