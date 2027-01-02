/**
 * Governor storage foundation tests.
 *
 * Test IDs refer to the proposed design table. Tests that are listed as
 * proposed but not executed are reported separately; this file runs every test
 * it contains.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  DurableWriteError,
  FileStore,
  TenantRepository,
  fieldsDigestOf,
  probeDurableFilesystemSync,
} from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { GovernorAuditLog } from './audit.ts'
import {
  GOVERNOR_STATE_SCOPE,
  GovernorRecoveryLog,
  acquireGovernorProcessLock,
  openGovernorStorage,
  type GovernorOperationScope,
  type GovernorStorage,
  type OperationResult,
  type RecoveryLogEntry,
} from './storage.ts'

const AT = new Date('2026-12-22T12:00:00.000Z')
const OTHER_SCOPE = { tenantId: 'tenant-other', principalId: 'other-caller' }
let clockTick = 0
const clock = (): Date => new Date(AT.getTime() + clockTick++ * 1000)

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function scopeEndedRefusal(error: unknown): boolean {
  return (
    error instanceof QuicksilverRefusal &&
    error.code === 'conflict' &&
    error.message.includes('operation scope has ended')
  )
}

async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

async function withStorage(
  fn: (storage: GovernorStorage, dir: string) => Promise<void>,
  options: { dir?: string; recoveryAppendFault?: Parameters<typeof openGovernorStorage>[0]['recoveryAppendFault'] } = {},
): Promise<void> {
  const dir = options.dir ?? (await tempDir('governor-storage-'))
  const storage = await openGovernorStorage({
    stateDir: dir,
    clock,
    ...(options.recoveryAppendFault === undefined ? {} : { recoveryAppendFault: options.recoveryAppendFault }),
  })
  try {
    await fn(storage, dir)
  } finally {
    await storage.close()
    if (options.dir === undefined) await rm(dir, { recursive: true, force: true })
  }
}

function recordPath(dir: string, type: string, id: string): string {
  return join(dir, 'records', 'governor', type, `${id}.json`)
}

function planned(fields: Record<string, unknown> = { value: 'one' }): {
  type: 'governor-proposal'
  id: string
  fields: Record<string, unknown>
} {
  return {
    type: 'governor-proposal',
    id: 'proposal-1',
    fields,
  }
}

// ---------------------------------------------------------------------------
// Native store: durable writes, startup probe, tokens (NS / NW / AT)
// ---------------------------------------------------------------------------

test('NS1: native durable write writes complete JSON, fsyncs, renames, and leaves no temp file', async () => {
  const dir = await tempDir('governor-ns1-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'durable' } })
    const file = join(dir, 'root', 'tenant-other', 'policy', 'policy-1.json')
    const stored = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(stored.fields.name, 'durable')
    assert.equal(stored.recordRev, 1)
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    const names = await readdir(join(dir, 'root', 'tenant-other', 'policy'))
    assert.deepEqual(names, ['policy-1.json'], 'no temporary or probe files remain')
    assert.equal((await repo.get(OTHER_SCOPE, 'policy', 'policy-1'))?.fields.name, 'durable')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW1: file fsync failure fails with store-failure, removes the temp file, and keeps the old record', async () => {
  const dir = await tempDir('governor-nw1-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'old' } })
    store.setFaultInjector((operation) => (operation === 'fsync-file' ? new Error('injected file fsync failure') : undefined))
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'new' } }),
      refusesCode('store-failure'),
    )
    assert.equal((await repo.get(OTHER_SCOPE, 'policy', 'policy-1'))?.fields.name, 'old')
    const names = await readdir(join(dir, 'root', 'tenant-other', 'policy'))
    assert.deepEqual(names, ['policy-1.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW2: rename failure fails with store-failure, removes the temp file, and keeps the old record', async () => {
  const dir = await tempDir('governor-nw2-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'old' } })
    store.setFaultInjector((operation) => (operation === 'rename' ? new Error('injected rename failure') : undefined))
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'new' } }),
      refusesCode('store-failure'),
    )
    assert.equal((await repo.get(OTHER_SCOPE, 'policy', 'policy-1'))?.fields.name, 'old')
    const names = await readdir(join(dir, 'root', 'tenant-other', 'policy'))
    assert.deepEqual(names, ['policy-1.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW3: directory fsync failure reports uncertain durability and no success', async () => {
  const dir = await tempDir('governor-nw3-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'old' } })
    store.setFaultInjector((operation) => (operation === 'directory-fsync' ? new Error('injected directory fsync failure') : undefined))
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'new' } }),
      (error: unknown) =>
        error instanceof DurableWriteError &&
        error.code === 'store-failure' &&
        error.stage === 'directory-fsync' &&
        error.durabilityUncertain === true,
    )
    const names = await readdir(join(dir, 'root', 'tenant-other', 'policy'))
    assert.deepEqual(names, ['policy-1.json'], 'no temp file remains after the failed directory fsync')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW4: newly created directory chain failure refuses before a record file is written', async () => {
  const dir = await tempDir('governor-nw4-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    store.setFaultInjector((operation) =>
      operation === 'new-directory-fsync' ? new Error('injected new directory fsync failure') : undefined,
    )
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'never' } }),
      refusesCode('store-failure'),
    )
    assert.equal(await repo.get(OTHER_SCOPE, 'policy', 'policy-1'), undefined)
    const policyDir = join(dir, 'root', 'tenant-other', 'policy')
    assert.deepEqual(await readdir(policyDir), [], 'no record or temporary file is written when the new directory chain fsync fails')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW5: write-file and close failures fail closed without touching the old record', async () => {
  const dir = await tempDir('governor-nw5-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'old' } })
    store.setFaultInjector((operation) => (operation === 'write-file' ? new Error('injected write failure') : undefined))
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'new' } }),
      refusesCode('store-failure'),
    )
    assert.equal((await repo.get(OTHER_SCOPE, 'policy', 'policy-1'))?.fields.name, 'old')
    assert.deepEqual(await readdir(join(dir, 'root', 'tenant-other', 'policy')), ['policy-1.json'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW6: startup probe fails closed when the configured path is not a filesystem directory', async () => {
  const dir = await tempDir('governor-nw6-')
  try {
    const file = join(dir, 'not-a-directory')
    await writeFile(file, 'x', 'utf8')
    assert.throws(() => probeDurableFilesystemSync(file), refusesCode('store-failure'))
    const unopenable = new FileStore(file)
    assert.throws(() => unopenable.assertReady(), refusesCode('store-failure'))
    await assert.rejects(
      new TenantRepository(unopenable).list(OTHER_SCOPE, 'policy'),
      refusesCode('store-failure'),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('NW7: interrupted or malformed stored record refuses to read instead of recovering a blank record', async () => {
  const dir = await tempDir('governor-nw7-')
  try {
    const store = new FileStore(join(dir, 'root'))
    const repo = new TenantRepository(store, { now: clock })
    await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'ok' } })
    const file = join(dir, 'root', 'tenant-other', 'policy', 'policy-1.json')
    await writeFile(file, '{"id":"policy-1","type":"policy"', 'utf8')
    await assert.rejects(repo.get(OTHER_SCOPE, 'policy', 'policy-1'), refusesCode('store-failure'))
    await assert.rejects(repo.list(OTHER_SCOPE, 'policy'), refusesCode('store-failure'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AT1: governor-tenant put requires a write token and refuses a missing token', async () => {
  const dir = await tempDir('governor-at1-')
  try {
    const repo = new TenantRepository(new FileStore(join(dir, 'root')), {
      now: clock,
      requireGovernorWriteToken: true,
    })
    await assert.rejects(
      repo.put(GOVERNOR_STATE_SCOPE, { id: 'proposal-1', type: 'governor-proposal', fields: { value: 1 } }),
      refusesCode('invalid-input'),
    )
    const fields = { value: 1 }
    const written = await repo.putGoverned(
      GOVERNOR_STATE_SCOPE,
      { id: 'proposal-1', type: 'governor-proposal', fields },
      { token: { attemptId: 'attempt-1', index: 0, fieldsDigest: fieldsDigestOf(fields) } },
    )
    assert.equal(written.id, 'proposal-1')
    assert.equal(written.appliedWrite, undefined, 'put never returns the internal token')
    assert.equal((await repo.readForRecovery(GOVERNOR_STATE_SCOPE, 'governor-proposal', 'proposal-1'))?.appliedWrite?.attemptId, 'attempt-1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AT2: caller fields cannot set top-level metadata and non-governor tenants keep the current API', async () => {
  const dir = await tempDir('governor-at2-')
  try {
    const repo = new TenantRepository(new FileStore(join(dir, 'root')), {
      now: clock,
      requireGovernorWriteToken: true,
    })
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { appliedWrite: { attemptId: 'x' } } }),
      refusesCode('invalid-input'),
    )
    await assert.rejects(
      repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { recordRev: 99 } }),
      refusesCode('invalid-input'),
    )
    const written = await repo.put(OTHER_SCOPE, { id: 'policy-1', type: 'policy', fields: { name: 'ordinary' } })
    assert.equal(written.appliedWrite, undefined)
    const raw = await repo.readForRecovery(OTHER_SCOPE, 'policy', 'policy-1')
    assert.equal(raw?.appliedWrite, undefined)
    const file = JSON.parse(await readFile(join(dir, 'root', 'tenant-other', 'policy', 'policy-1.json'), 'utf8'))
    assert.equal(Object.prototype.hasOwnProperty.call(file, 'appliedWrite'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AT3: get and list strip the token; the internal recovery reader keeps it; later write replaces the token', async () => {
  const dir = await tempDir('governor-at3-')
  try {
    const repo = new TenantRepository(new FileStore(join(dir, 'root')), {
      now: clock,
      requireGovernorWriteToken: true,
    })
    const fields = { value: 1 }
    await repo.putGoverned(
      GOVERNOR_STATE_SCOPE,
      { id: 'proposal-1', type: 'governor-proposal', fields },
      { token: { attemptId: 'attempt-1', index: 0, fieldsDigest: fieldsDigestOf(fields) } },
    )
    assert.equal((await repo.get(GOVERNOR_STATE_SCOPE, 'governor-proposal', 'proposal-1'))?.appliedWrite, undefined)
    assert.equal((await repo.list(GOVERNOR_STATE_SCOPE, 'governor-proposal'))[0]?.appliedWrite, undefined)
    assert.equal((await repo.readForRecovery(GOVERNOR_STATE_SCOPE, 'governor-proposal', 'proposal-1'))?.appliedWrite?.attemptId, 'attempt-1')

    // An ordinary route cannot overwrite a government record that carries a token.
    await assert.rejects(
      repo.put(GOVERNOR_STATE_SCOPE, { id: 'proposal-1', type: 'governor-proposal', fields: { value: 2 } }),
      refusesCode('invalid-input'),
    )
    const nextFields = { value: 2 }
    await repo.putGoverned(
      GOVERNOR_STATE_SCOPE,
      { id: 'proposal-1', type: 'governor-proposal', fields: nextFields },
      { token: { attemptId: 'attempt-2', index: 0, fieldsDigest: fieldsDigestOf(nextFields) }, expectedRev: 1 },
    )
    const raw = await repo.readForRecovery(GOVERNOR_STATE_SCOPE, 'governor-proposal', 'proposal-1')
    assert.equal(raw?.appliedWrite?.attemptId, 'attempt-2')
    assert.equal(raw?.recordRev, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AT4: ordinary put refuses to overwrite a tokenized governor record even when token requirement is off', async () => {
  const dir = await tempDir('governor-at4-')
  try {
    const repo = new TenantRepository(new FileStore(join(dir, 'root')), { now: clock })
    const fields = { value: 1 }
    await repo.putGoverned(
      GOVERNOR_STATE_SCOPE,
      { id: 'proposal-1', type: 'governor-proposal', fields },
      { token: { attemptId: 'attempt-1', index: 0, fieldsDigest: fieldsDigestOf(fields) } },
    )
    await assert.rejects(
      repo.put(GOVERNOR_STATE_SCOPE, { id: 'proposal-1', type: 'governor-proposal', fields: { value: 2 } }),
      refusesCode('conflict'),
    )
    await assert.rejects(repo.delete(GOVERNOR_STATE_SCOPE, 'governor-proposal', 'proposal-1'), refusesCode('conflict'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AT5: expected-revision conditional write refuses stale revisions and accepts the exact revision', async () => {
  const dir = await tempDir('governor-at5-')
  try {
    const repo = new TenantRepository(new FileStore(join(dir, 'root')), {
      now: clock,
      requireGovernorWriteToken: true,
    })
    const first = { value: 1 }
    await repo.putGoverned(
      GOVERNOR_STATE_SCOPE,
      { id: 'proposal-1', type: 'governor-proposal', fields: first },
      { token: { attemptId: 'attempt-1', index: 0, fieldsDigest: fieldsDigestOf(first) }, expectedRev: 0 },
    )
    const second = { value: 2 }
    await assert.rejects(
      repo.putGoverned(
        GOVERNOR_STATE_SCOPE,
        { id: 'proposal-1', type: 'governor-proposal', fields: second },
        { token: { attemptId: 'attempt-2', index: 0, fieldsDigest: fieldsDigestOf(second) }, expectedRev: 0 },
      ),
      refusesCode('conflict'),
    )
    const written = await repo.putGoverned(
      GOVERNOR_STATE_SCOPE,
      { id: 'proposal-1', type: 'governor-proposal', fields: second },
      { token: { attemptId: 'attempt-3', index: 0, fieldsDigest: fieldsDigestOf(second) }, expectedRev: 1 },
    )
    assert.equal(written.recordRev, 2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Directory fsync failure and recovery classifications (DI / RC / RO)
// ---------------------------------------------------------------------------

test('DI1: directory fsync failure gives no receipt, no business commit, no completion, and a durable unresolved marker', async () => {
  const dir = await tempDir('governor-di1-')
  let armed = false
  try {
    const storage = await openGovernorStorage({
      stateDir: dir,
      clock,
      faults: (operation) => (armed && operation === 'directory-fsync' ? new Error('injected directory fsync failure') : undefined),
    })
    try {
      armed = true
      await assert.rejects(
        storage.performOperation({
          attemptId: 'attempt-fsync',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-fsync', fields: { value: 1 } }],
          businessEvent: { event: 'business-commit', details: { value: 1 } },
        }),
        (error: unknown) => error instanceof DurableWriteError && error.durabilityUncertain === true,
      )
      armed = false
      assert.equal(storage.isFailClosed(), true)
      assert.deepEqual(storage.blockedAttempts(), ['attempt-fsync'])
      // The live process refuses further work with a recovery-required refusal.
      await assert.rejects(
        storage.beginAttempt({ attemptId: 'attempt-next', actor: 'tester', plannedWrites: [] }),
        (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'store-failure' && error.message.includes('recovery-required'),
      )
      const log = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock)
      const state = log.readState()
      assert.equal(state.valid, true)
      const entries = state.entries
      assert.equal(entries.some((entry) => entry.kind === 'operation-writes-applied'), false)
      assert.equal(entries.some((entry) => entry.kind === 'operation-commit'), false)
      assert.equal(entries.some((entry) => entry.kind === 'operation-completed'), false)
      assert.equal(
        entries.some((entry) => entry.kind === 'classification' && entry.event === 'operation-unresolved' && entry.details.durabilityUncertain === true),
        true,
      )
      let auditLines = ''
      try {
        auditLines = (await readFile(join(dir, 'governor-audit.jsonl'), 'utf8')).trim()
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      assert.equal(auditLines, '', 'classification is separate from business events; no business event was appended')
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DI2 / RC1: after a recorded directory-fsync failure a missing token is operation-unresolved, never abandoned or partial', async () => {
  const dir = await tempDir('governor-di2-')
  let armed = false
  try {
    const storage = await openGovernorStorage({
      stateDir: dir,
      clock,
      faults: (operation) => (armed && operation === 'directory-fsync' ? new Error('injected directory fsync failure') : undefined),
    })
    armed = true
    await assert.rejects(
      storage.performOperation({
        attemptId: 'attempt-missing',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-missing', fields: { value: 1 } }],
      }),
      DurableWriteError,
    )
    armed = false
    await storage.close()

    // Remove the record token from the recovered durable file.
    const file = recordPath(dir, 'governor-proposal', 'proposal-missing')
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.appliedWrite
    await writeFile(file, JSON.stringify(stored), 'utf8')

    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.deepEqual(report.blocked, ['attempt-missing'])
      assert.equal(recovered.blockedAttempts().includes('attempt-missing'), true)
      const latest = report.attempts.find((attempt) => attempt.attemptId === 'attempt-missing')?.classifications.at(-1)?.event
      assert.equal(latest, 'operation-unresolved')
      assert.equal(report.classifications.some((entry) => entry.event === 'operation-abandoned'), false)
      assert.equal(report.classifications.some((entry) => entry.event === 'operation-partial'), false)
      await assert.rejects(
        recovered.beginAttempt({ attemptId: 'attempt-new', actor: 'tester', plannedWrites: [] }),
        refusesCode('store-failure'),
      )
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DI3 / RC2: after a recorded directory-fsync failure all matching recovered tokens give operation-committed-recovered', async () => {
  const dir = await tempDir('governor-di3-')
  let armed = false
  try {
    const storage = await openGovernorStorage({
      stateDir: dir,
      clock,
      faults: (operation) => (armed && operation === 'directory-fsync' ? new Error('injected directory fsync failure') : undefined),
    })
    armed = true
    await assert.rejects(
      storage.performOperation({
        attemptId: 'attempt-all',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-all', fields: { value: 1 } }],
      }),
      DurableWriteError,
    )
    armed = false
    await storage.close()

    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.deepEqual(report.blocked, [])
      const attempt = report.attempts.find((entry) => entry.attemptId === 'attempt-all')
      assert.equal(attempt?.classifications.at(-1)?.event, 'operation-committed-recovered')
      assert.equal(attempt?.classifications.at(-1)?.details.source, 'recovered-durable-tokens')
      await recovered.beginAttempt({ attemptId: 'attempt-after', actor: 'tester', plannedWrites: [] })
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DI4 / RC3: a missing, malformed, or unreadable recovery record gives integrity failure and operation-unresolved', async () => {
  for (const variant of ['malformed-json', 'malformed-token', 'unreadable-directory'] as const) {
    const dir = await tempDir(`governor-di4-${variant}-`)
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      await storage.beginAttempt({
        attemptId: 'attempt-integrity',
        actor: 'tester',
        plannedWrites: [{ type: 'governor-proposal', id: 'proposal-integrity', fields: { value: 1 } }],
      })
      await storage.writeRecord('attempt-integrity', 0, {
        id: 'proposal-integrity',
        type: 'governor-proposal',
        fields: { value: 1 },
      })
      await storage.close()
      const file = recordPath(dir, 'governor-proposal', 'proposal-integrity')
      if (variant === 'malformed-json') {
        await writeFile(file, '{ broken', 'utf8')
      } else if (variant === 'malformed-token') {
        const stored = JSON.parse(await readFile(file, 'utf8'))
        stored.appliedWrite = { attemptId: 'attempt-integrity', index: 0 }
        await writeFile(file, JSON.stringify(stored), 'utf8')
      } else {
        await unlink(file)
        await writeFile(file, 'not a directory', 'utf8')
      }
      const recovered = await openGovernorStorage({ stateDir: dir, clock })
      try {
        const report = recovered.recoveryReport()
        assert.equal(recovered.blockedAttempts().includes('attempt-integrity'), true, variant)
        const latest = report.attempts.find((entry) => entry.attemptId === 'attempt-integrity')?.classifications.at(-1)?.event
        if (variant === 'unreadable-directory') {
          assert.equal(latest, 'operation-unresolved')
          assert.equal(
            report.integrityFailures.some((message) => message.includes('could not be read') || message.includes('integrity')) ||
              report.classifications.some((entry) => entry.event === 'storage-recovery-integrity-failure'),
            true,
          )
        } else {
          assert.equal(latest, 'operation-unresolved')
          assert.equal(report.classifications.some((entry) => entry.event === 'storage-recovery-integrity-failure'), true)
        }
      } finally {
        await recovered.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('RC4: an attempt with no writes is classified operation-abandoned', async () => {
  const dir = await tempDir('governor-rc4-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAttempt({ attemptId: 'attempt-abandoned', actor: 'tester', plannedWrites: [planned()] })
    await storage.close()
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.equal(report.attempts[0]?.classifications.at(-1)?.event, 'operation-abandoned')
      assert.deepEqual(report.blocked, [])
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RC5: a partially applied attempt is classified operation-partial and blocked', async () => {
  const dir = await tempDir('governor-rc5-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    const writes = [
      { type: 'governor-proposal' as const, id: 'proposal-a', fields: { value: 'a' } },
      { type: 'governor-proposal' as const, id: 'proposal-b', fields: { value: 'b' } },
    ]
    await storage.beginAttempt({ attemptId: 'attempt-partial', actor: 'tester', plannedWrites: writes })
    await storage.writeRecord('attempt-partial', 0, writes[0]!)
    await storage.close()
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.equal(report.attempts[0]?.classifications.at(-1)?.event, 'operation-partial')
      assert.deepEqual(report.blocked, ['attempt-partial'])
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RC6 / RO1: all tokens present without commit evidence is operation-partial; a receipt alone is not a commit', async () => {
  const dir = await tempDir('governor-rc6-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAttempt({
      attemptId: 'attempt-receipt',
      actor: 'tester',
      plannedWrites: [{ type: 'governor-proposal', id: 'proposal-receipt', fields: { value: 1 } }],
    })
    await storage.writeRecord('attempt-receipt', 0, {
      id: 'proposal-receipt',
      type: 'governor-proposal',
      fields: { value: 1 },
    })
    const receipt = await storage.recordWritesApplied('attempt-receipt')
    assert.equal(receipt.length, 1)
    await storage.close()
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const attempt = recovered.recoveryReport().attempts[0]
      assert.equal(attempt?.receipt?.length, 1)
      assert.equal(attempt?.commit, undefined)
      assert.equal(attempt?.classifications.at(-1)?.event, 'operation-partial')
      assert.equal(recovered.recoveryReport().classifications.some((entry) => entry.event === 'operation-committed-recovered'), false)
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RO2: commit evidence is reconciled as operation-commit-reconciled and operation-committed-recovered without comparing current records', async () => {
  const dir = await tempDir('governor-ro2-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAttempt({
      attemptId: 'attempt-committed',
      actor: 'tester',
      plannedWrites: [{ type: 'governor-proposal', id: 'proposal-committed', fields: { value: 1 } }],
    })
    await storage.writeRecord('attempt-committed', 0, {
      id: 'proposal-committed',
      type: 'governor-proposal',
      fields: { value: 1 },
    })
    await storage.recordWritesApplied('attempt-committed')
    await storage.recordBusinessCommit('attempt-committed', {
      event: 'proposal-submitted',
      details: { proposalId: 'proposal-committed' },
    })
    // A later legitimate write replaces the token before recovery sees the first attempt.
    await storage.performOperation({
      attemptId: 'attempt-later',
      actor: 'tester',
      writes: [{ type: 'governor-proposal', id: 'proposal-committed', fields: { value: 2 }, expectedRev: 1 }],
      businessEvent: { event: 'later-write', details: { proposalId: 'proposal-committed' } },
    })
    await storage.close()

    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      const first = report.attempts.find((entry) => entry.attemptId === 'attempt-committed')
      assert.deepEqual(
        first?.classifications.map((entry) => entry.event),
        ['operation-commit-reconciled', 'operation-committed-recovered'],
      )
      assert.equal(first?.classifications[0]?.details.evidence, 'operation-commit')
      assert.deepEqual(report.blocked, [])
      const raw = await recovered.readRecordForRecovery('governor-proposal', 'proposal-committed')
      assert.equal(raw?.appliedWrite?.attemptId, 'attempt-later')
      assert.equal(raw?.fields.value, 2)
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RO3: commit evidence from the business audit log is reconciled when the commit marker is missing', async () => {
  const dir = await tempDir('governor-ro3-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAttempt({
      attemptId: 'attempt-audit',
      actor: 'tester',
      plannedWrites: [planned()],
    })
    await storage.writeRecord('attempt-audit', 0, { id: 'proposal-1', type: 'governor-proposal', fields: { value: 'one' } })
    await storage.recordWritesApplied('attempt-audit')
    // Simulate a crash between the durable business audit event and the ledger commit marker.
    await storage.audit.append({
      event: 'proposal-submitted',
      actor: 'tester',
      details: { proposalId: 'proposal-1', attemptId: 'attempt-audit' },
    })
    await storage.close()

    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const first = recovered.recoveryReport().attempts.find((entry) => entry.attemptId === 'attempt-audit')
      assert.equal(first?.classifications.at(-1)?.event, 'operation-committed-recovered')
      const reconciled = recovered.recoveryReport().classifications.find((entry) => entry.event === 'operation-commit-reconciled')
      assert.equal(reconciled?.details.evidence, 'business-audit-event')
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RC7: commit evidence without a writes-applied receipt is operation-inconsistent and blocked', async () => {
  const dir = await tempDir('governor-rc7-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAttempt({ attemptId: 'attempt-inconsistent', actor: 'tester', plannedWrites: [planned()] })
    await storage.close()
    const log = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock)
    log.append({
      kind: 'operation-commit',
      attemptId: 'attempt-inconsistent',
      details: { businessEvent: { event: 'proposal-submitted', actor: 'tester', details: {} }, auditSeq: 1 },
    })
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.equal(report.attempts[0]?.classifications.at(-1)?.event, 'operation-inconsistent')
      assert.deepEqual(report.blocked, ['attempt-inconsistent'])
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RO4: restart convergence adds no duplicate business or recovery events', async () => {
  const dir = await tempDir('governor-ro4-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.performOperation({
      attemptId: 'attempt-once',
      actor: 'tester',
      writes: [{ type: 'governor-proposal', id: 'proposal-once', fields: { value: 1 } }],
      businessEvent: { event: 'proposal-submitted', details: { proposalId: 'proposal-once' } },
    })
    await storage.beginAttempt({ attemptId: 'attempt-abandoned-1', actor: 'tester', plannedWrites: [planned()] })
    await storage.close()
    const first = await openGovernorStorage({ stateDir: dir, clock })
    const firstLog = JSON.parse(await readFile(join(dir, 'recovery-log.jsonl'), 'utf8').then((text) => `[${text.trim().split('\n').join(',')}]`)) as RecoveryLogEntry[]
    const firstAudit = await readFile(join(dir, 'governor-audit.jsonl'), 'utf8')
    await first.close()
    const second = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const secondLog = JSON.parse(await readFile(join(dir, 'recovery-log.jsonl'), 'utf8').then((text) => `[${text.trim().split('\n').join(',')}]`)) as RecoveryLogEntry[]
      const secondAudit = await readFile(join(dir, 'governor-audit.jsonl'), 'utf8')
      assert.equal(secondLog.length, firstLog.length)
      assert.equal(secondAudit, firstAudit)
      assert.equal(
        secondLog.filter((entry) => entry.event === 'operation-abandoned').length,
        1,
      )
      assert.equal(secondAudit.trim().split('\n').length, 1)
      assert.equal(secondLog.filter((entry) => entry.kind === 'classification').length, 1)
    } finally {
      await second.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Recovery log audit cases: partial tail, log-ahead adoption, fail closed
// ---------------------------------------------------------------------------

test('RO5: a torn recovery log tail is ignored and repaired without losing verified entries', async () => {
  const dir = await tempDir('governor-ro5-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.performOperation({
      attemptId: 'attempt-good',
      actor: 'tester',
      writes: [{ type: 'governor-proposal', id: 'proposal-good', fields: { value: 1 } }],
      businessEvent: { event: 'proposal-submitted' },
    })
    await storage.close()
    const logPath = join(dir, 'recovery-log.jsonl')
    await writeFile(logPath, `${await readFile(logPath, 'utf8')}{"seq":99,"kind":"partial`, 'utf8')
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(recovered.recoveryReport().recoveryLogValid, true)
      assert.equal(recovered.recoveryReport().partialTailRepaired, true)
      const text = await readFile(logPath, 'utf8')
      assert.equal(text.endsWith('\n'), true)
      assert.equal(text.includes('"partial'), false)
      assert.equal((await recovered.get('governor-proposal', 'proposal-good'))?.fields.value, 1)
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RO6: a valid recovery log ahead of its checkpoint is adopted; a checkpoint ahead of the log fails closed', async () => {
  const dir = await tempDir('governor-ro6-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.performOperation({
      attemptId: 'attempt-a',
      actor: 'tester',
      writes: [{ type: 'governor-proposal', id: 'proposal-a', fields: { value: 1 } }],
      businessEvent: { event: 'proposal-submitted' },
    })
    await storage.close()
    const logPath = join(dir, 'recovery-log.jsonl')
    const headPath = `${logPath}.head`
    const entries = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as RecoveryLogEntry)
    await writeFile(headPath, JSON.stringify({ sequence: entries[0]!.seq, hash: entries[0]!.hash }), 'utf8')

    const adopted = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(adopted.recoveryReport().logAheadAdopted, true)
      assert.equal(adopted.recoveryReport().recoveryLogValid, true)
      const head = JSON.parse(await readFile(headPath, 'utf8'))
      assert.equal(head.sequence, entries.at(-1)!.seq)
      assert.equal(head.hash, entries.at(-1)!.hash)
    } finally {
      await adopted.close()
    }

    // Checkpoint ahead of log: fail closed.
    await writeFile(
      headPath,
      JSON.stringify({ sequence: entries.at(-1)!.seq + 5, hash: 'f'.repeat(64) }),
      'utf8',
    )
    const closed = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(closed.recoveryReport().recoveryLogValid, false)
      assert.equal(closed.isFailClosed(), true)
      await assert.rejects(closed.list('governor-proposal'), refusesCode('store-failure'))
    } finally {
      await closed.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RO7: a missing recovery checkpoint or a tampered recovery entry fails closed', async () => {
  for (const variant of ['missing-head', 'tampered-entry'] as const) {
    const dir = await tempDir(`governor-ro7-${variant}-`)
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      await storage.beginAttempt({ attemptId: 'attempt-a', actor: 'tester', plannedWrites: [] })
      await storage.close()
      const logPath = join(dir, 'recovery-log.jsonl')
      if (variant === 'missing-head') {
        await unlink(`${logPath}.head`)
      } else {
        const entries = (await readFile(logPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line))
        entries[0].details.actor = 'tampered'
        await writeFile(logPath, `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`, 'utf8')
      }
      const recovered = await openGovernorStorage({ stateDir: dir, clock })
      try {
        assert.equal(recovered.isFailClosed(), true, variant)
        assert.equal(recovered.recoveryReport().recoveryLogValid, false, variant)
        await assert.rejects(recovered.list('governor-proposal'), refusesCode('store-failure'))
      } finally {
        await recovered.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('RO8: a tampered business audit log fails closed during recovery', async () => {
  const dir = await tempDir('governor-ro8-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.performOperation({
      attemptId: 'attempt-a',
      actor: 'tester',
      writes: [{ type: 'governor-proposal', id: 'proposal-a', fields: { value: 1 } }],
      businessEvent: { event: 'proposal-submitted', details: { value: 1 } },
    })
    await storage.close()
    const auditPath = join(dir, 'governor-audit.jsonl')
    const entry = JSON.parse((await readFile(auditPath, 'utf8')).trim())
    entry.details.value = 999
    await writeFile(auditPath, `${JSON.stringify(entry)}\n`, 'utf8')

    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(recovered.recoveryReport().auditValid, false)
      assert.equal(recovered.isFailClosed(), true)
      await assert.rejects(
        recovered.performOperation({ actor: 'tester', writes: [] }),
        (error: unknown) => error instanceof QuicksilverRefusal && error.code === 'store-failure',
      )
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('DI5: recovery classification append failure keeps the operation blocked and the process fail-closed', async () => {
  const dir = await tempDir('governor-di5-')
  let failClassification = false
  try {
    let armed = false
    const storage = await openGovernorStorage({
      stateDir: dir,
      clock,
      faults: (operation) => (armed && operation === 'directory-fsync' ? new Error('injected directory fsync failure') : undefined),
    })
    armed = true
    await assert.rejects(
      storage.performOperation({
        attemptId: 'attempt-append-fail',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-append-fail', fields: { value: 1 } }],
      }),
      DurableWriteError,
    )
    armed = false
    await storage.close()
    // Remove the token so recovery must append a terminal operation-unresolved.
    const file = recordPath(dir, 'governor-proposal', 'proposal-append-fail')
    const stored = JSON.parse(await readFile(file, 'utf8'))
    delete stored.appliedWrite
    await writeFile(file, JSON.stringify(stored), 'utf8')

    failClassification = true
    const recovered = await openGovernorStorage({
      stateDir: dir,
      clock,
      recoveryAppendFault: (input) => {
        if (failClassification && input.kind === 'classification') return new Error('injected recovery append failure')
        return undefined
      },
    })
    try {
      const report = recovered.recoveryReport()
      assert.equal(recovered.isFailClosed(), true)
      assert.equal(report.failClosed, true)
      assert.equal(recovered.blockedAttempts().includes('attempt-append-fail'), true)
      assert.equal(report.integrityFailures.some((message) => message.includes('Classification append failed')), true)
      await assert.rejects(recovered.list('governor-proposal'), refusesCode('store-failure'))
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// Serialization, concurrency, locks (CW / LK)
// ---------------------------------------------------------------------------

test('CW1: the in-process FIFO serialization point starts tasks in call order and never overlaps them', async () => {
  const dir = await tempDir('governor-cw1-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const events: string[] = []
      const first = storage.serialize(async () => {
        events.push('first-start')
        await new Promise((resolve) => setTimeout(resolve, 30))
        events.push('first-end')
        return 1
      })
      const second = storage.serialize(async () => {
        events.push('second-start')
        events.push('second-end')
        return 2
      })
      assert.deepEqual(await Promise.all([first, second]), [1, 2])
      assert.deepEqual(events, ['first-start', 'first-end', 'second-start', 'second-end'])
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('CW2: concurrent operations serialize and stale expected revisions conflict', async () => {
  const dir = await tempDir('governor-cw2-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      await storage.performOperation({
        attemptId: 'attempt-create',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-race', fields: { value: 0 } }],
        businessEvent: { event: 'proposal-submitted' },
      })
      const results = await Promise.allSettled([
        storage.performOperation({
          attemptId: 'attempt-race-1',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-race', fields: { value: 1 }, expectedRev: 1 }],
          businessEvent: { event: 'proposal-updated', details: { writer: 1 } },
        }),
        storage.performOperation({
          attemptId: 'attempt-race-2',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-race', fields: { value: 2 }, expectedRev: 1 }],
          businessEvent: { event: 'proposal-updated', details: { writer: 2 } },
        }),
      ])
      const fulfilled = results.filter((result) => result.status === 'fulfilled')
      const rejected = results.filter((result) => result.status === 'rejected')
      assert.equal(fulfilled.length, 1)
      assert.equal(rejected.length, 1)
      assert.equal(refusesCode('conflict')((rejected[0] as PromiseRejectedResult).reason), true)
      const raw = await storage.readRecordForRecovery('governor-proposal', 'proposal-race')
      assert.equal(raw?.recordRev, 2)
      assert.equal(storage.blockedAttempts().includes('attempt-race-2'), false, 'a conflict before any write leaves the attempt abandoned, not stuck')
      const rejectedAttempt = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock)
        .readState()
        .entries.find((entry) => entry.attemptId === 'attempt-race-2' && entry.kind === 'classification')
      assert.equal(rejectedAttempt?.event, 'operation-abandoned')
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('LK1: the governor state directory holds one exclusive non-blocking kernel lock and releases on close', async () => {
  const dir = await tempDir('governor-lk1-')
  try {
    const first = await openGovernorStorage({ stateDir: dir, clock })
    assert.equal(first.lockPath, join(dir, 'governor.lock'))
    const lockStat = await stat(first.lockPath)
    await assert.rejects(openGovernorStorage({ stateDir: dir, clock }), refusesCode('conflict'))
    await first.close()
    let reopened: GovernorStorage | undefined
    for (let attempt = 0; attempt < 20 && reopened === undefined; attempt++) {
      try {
        reopened = await openGovernorStorage({ stateDir: dir, clock })
      } catch (error) {
        if (!refusesCode('conflict')(error)) throw error
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
    }
    assert.ok(reopened !== undefined, 'the lock releases after close')
    try {
      const afterStat = await stat(reopened.lockPath)
      assert.equal(afterStat.ino, lockStat.ino, 'the lock file is never unlinked or replaced')
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('LK2: locks are scoped to one state directory and lock files stay present after release', async () => {
  const dirA = await tempDir('governor-lk2a-')
  const dirB = await tempDir('governor-lk2b-')
  try {
    const a = await openGovernorStorage({ stateDir: dirA, clock })
    const b = await openGovernorStorage({ stateDir: dirB, clock })
    try {
      assert.notEqual(a.lockPath, b.lockPath)
      assert.equal((await stat(a.lockPath)).isFile(), true)
      assert.equal((await stat(b.lockPath)).isFile(), true)
    } finally {
      await a.close()
      await b.close()
    }
    assert.equal((await stat(a.lockPath)).isFile(), true)
    assert.equal((await stat(b.lockPath)).isFile(), true)
  } finally {
    await rm(dirA, { recursive: true, force: true })
    await rm(dirB, { recursive: true, force: true })
  }
})

test('LK3: a direct process lock refuses a second holder and releases cleanly', async () => {
  const dir = await tempDir('governor-lk3-')
  try {
    const lockPath = join(dir, 'test.lock')
    const lock = await acquireGovernorProcessLock(lockPath)
    await assert.rejects(acquireGovernorProcessLock(lockPath), refusesCode('conflict'))
    assert.equal(lock.isHeld(), true)
    await lock.release()
    assert.equal(lock.isHeld(), false)
    const next = await acquireGovernorProcessLock(lockPath)
    await next.release()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

function probeFlock(lockPath: string): number | null {
  const result = spawnSync('flock', ['-n', '-x', '-E', '42', lockPath, '/bin/true'], { encoding: 'utf8' })
  return result.status
}

const STORAGE_MODULE_URL = pathToFileURL(resolve(process.cwd(), 'quicksilver/governor/storage.ts')).href

function startStorageChild(stateDir: string): { child: ChildProcess; ready: Promise<void> } {
  const code = [
    `import { openGovernorStorage } from ${JSON.stringify(STORAGE_MODULE_URL)};`,
    'const storage = await openGovernorStorage({ stateDir: process.env.GOVERNOR_TEST_STATE_DIR });',
    `process.stdout.write('READY\\n');`,
    `process.stdin.setEncoding('utf8');`,
    `process.stdin.on('data', async (chunk) => {`,
    `  if (chunk.includes('close')) {`,
    '    await storage.close();',
    `    process.stdout.write('CLOSED\\n');`,
    '    process.exit(0);',
    '  }',
    '});',
  ].join('\n')
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', code],
    {
      env: { ...process.env, GOVERNOR_TEST_STATE_DIR: stateDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  )
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    let stdout = ''
    const timer = setTimeout(() => {
      rejectReady(new Error(`storage child did not become ready: ${stderr}`))
    }, 15000)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.includes('READY')) {
        clearTimeout(timer)
        resolveReady()
      }
    })
    child.once('exit', (exitCode, signal) => {
      clearTimeout(timer)
      if (!stdout.includes('READY')) {
        rejectReady(new Error(`storage child exited early (code=${String(exitCode)}, signal=${String(signal)}): ${stderr}`))
      }
    })
  })
  return { child, ready }
}

function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
  }
  return new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }))
  })
}

function findOpenFdForPath(target: string): number {
  const resolvedTarget = realpathSync(target)
  const matches = readdirSync('/proc/self/fd').filter((name) => {
    try {
      return readlinkSync(`/proc/self/fd/${name}`) === resolvedTarget
    } catch {
      return false
    }
  })
  assert.equal(matches.length, 1, `expected exactly one open descriptor for ${resolvedTarget}`)
  return Number(matches[0])
}

test('LK4: ownership is confirmed before each protected operation; lock loss makes storage fail closed', { skip: process.platform !== 'linux' }, async () => {
  const dir = await tempDir('governor-lk4-')
  const storage = await openGovernorStorage({ stateDir: dir, clock })
  try {
    await storage.performOperation({
      attemptId: 'attempt-before-loss',
      actor: 'tester',
      writes: [{ type: 'governor-proposal', id: 'proposal-before-loss', fields: { value: 'ok' } }],
      businessEvent: { event: 'proposal-submitted' },
    })
    const lockFd = findOpenFdForPath(storage.lockPath)
    // Failure injection: close the parent-owned lock descriptor behind the
    // storage object. This releases the kernel lock, like an unexpected loss.
    closeSync(lockFd)
    assert.equal(probeFlock(storage.lockPath), 0, 'the kernel lock is released when the parent descriptor closes')
    await assert.rejects(
      storage.get('governor-proposal', 'proposal-before-loss'),
      (error: unknown) =>
        error instanceof QuicksilverRefusal &&
        error.code === 'store-failure' &&
        error.message.includes('lock ownership was lost'),
    )
    assert.equal(storage.isFailClosed(), true)
    await assert.rejects(
      storage.performOperation({
        attemptId: 'attempt-after-loss',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-after-loss', fields: { value: 'must-not-write' } }],
        businessEvent: { event: 'proposal-submitted' },
      }),
      refusesCode('store-failure'),
    )
    assert.equal(
      existsSync(join(dir, 'records', 'governor', 'governor-proposal', 'proposal-after-loss.json')),
      false,
      'no record is written after lock loss',
    )
    await assert.rejects(storage.list('governor-proposal'), refusesCode('store-failure'))
    await assert.rejects(storage.readRecordForRecovery('governor-proposal', 'proposal-before-loss'), refusesCode('store-failure'))
  } finally {
    await storage.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('LK5: helper death after acquisition cannot release the parent-owned kernel lock', async () => {
  const dir = await tempDir('governor-lk5-')
  const lockPath = join(dir, 'helper-death.lock')
  const fd = openSync(lockPath, 'a', 0o600)
  try {
    // Failure injection: a helper locks the inherited parent descriptor and
    // is then killed with SIGKILL before it can exit normally.
    const killed = spawnSync('/bin/sh', ['-c', 'flock -n -x -E 42 3 || exit 42; kill -KILL $$'], {
      stdio: ['ignore', 'ignore', 'ignore', fd],
    })
    assert.equal(killed.signal, 'SIGKILL', 'the helper was terminated after applying the lock')
    assert.equal(probeFlock(lockPath), 42, 'the lock remains held after helper death because the parent descriptor owns it')
  } finally {
    closeSync(fd)
  }
  assert.equal(probeFlock(lockPath), 0, 'closing the parent descriptor releases the lock')

  const lock = await acquireGovernorProcessLock(join(dir, 'product.lock'))
  try {
    assert.ok(lock.helperPid !== undefined)
    assert.throws(
      () => process.kill(lock.helperPid!, 0),
      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
      'the flock helper has already exited while the parent still owns the lock',
    )
    assert.equal(lock.isHeld(), true)
    assert.equal(probeFlock(lock.path), 42, 'a second process cannot acquire the lock after the helper exits')
  } finally {
    await lock.release()
  }
  assert.equal(probeFlock(lock.path), 0)
  await rm(dir, { recursive: true, force: true })
})

test('LK6: a second process cannot enter the protected storage operation while the owner is active, and normal close releases the lock', async () => {
  const dir = await tempDir('governor-lk6-')
  const lockPath = join(dir, 'governor.lock')
  const owner = startStorageChild(dir)
  try {
    await owner.ready
    assert.equal(probeFlock(lockPath), 42)
    await assert.rejects(openGovernorStorage({ stateDir: dir, clock }), refusesCode('conflict'))
    owner.child.stdin?.write('close')
    const exit = await waitForExit(owner.child)
    assert.equal(exit.code, 0, 'the owner closed normally')
    const reopened = await openGovernorStorage({ stateDir: dir, clock })
    try {
      await reopened.performOperation({
        attemptId: 'attempt-after-normal-close',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-after-close', fields: { value: 'ok' } }],
        businessEvent: { event: 'proposal-submitted' },
      })
    } finally {
      await reopened.close()
    }
  } finally {
    if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})

test('LK7: a crashed owner process releases the lock so no second owner can overlap with a live one', async () => {
  const dir = await tempDir('governor-lk7-')
  const lockPath = join(dir, 'governor.lock')
  const owner = startStorageChild(dir)
  try {
    await owner.ready
    assert.equal(probeFlock(lockPath), 42)
    owner.child.kill('SIGKILL')
    const exit = await waitForExit(owner.child)
    assert.equal(exit.signal, 'SIGKILL')
    assert.equal(probeFlock(lockPath), 0, 'the kernel releases the parent descriptor lock on process crash')
    const next = await openGovernorStorage({ stateDir: dir, clock })
    try {
      await next.get('governor-proposal', 'any')
    } finally {
      await next.close()
    }
  } finally {
    if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL')
    await rm(dir, { recursive: true, force: true })
  }
})

test('LK8: replacing or deleting the lock file path is detected and storage stays fail closed', async () => {
  for (const mutation of ['replace', 'delete'] as const) {
    const dir = await tempDir(`governor-lk8-${mutation}-`)
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      await storage.performOperation({
        attemptId: 'attempt-before-path-loss',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-before-path-loss', fields: { value: 'ok' } }],
        businessEvent: { event: 'proposal-submitted' },
      })
      const lockPath = storage.lockPath
      if (mutation === 'replace') {
        // Outside mutation: unlink the lock file and create a new file at the
        // same path, with a different inode from the locked descriptor.
        await unlink(lockPath)
        await writeFile(lockPath, '', { mode: 0o600 })
        const other = await acquireGovernorProcessLock(lockPath)
        try {
          assert.equal(storage.isFailClosed(), false)
          await assert.rejects(
            storage.get('governor-proposal', 'proposal-before-path-loss'),
            (error: unknown) =>
              error instanceof QuicksilverRefusal &&
              error.code === 'store-failure' &&
              error.message.includes('lock ownership was lost'),
          )
        } finally {
          await other.release()
        }
      } else {
        await unlink(lockPath)
        await assert.rejects(
          storage.get('governor-proposal', 'proposal-before-path-loss'),
          (error: unknown) =>
            error instanceof QuicksilverRefusal &&
            error.code === 'store-failure' &&
            error.message.includes('lock ownership was lost'),
        )
      }
      assert.equal(storage.isFailClosed(), true)
      await assert.rejects(
        storage.performOperation({
          attemptId: 'attempt-after-path-loss',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-after-path-loss', fields: { value: 'must-not-write' } }],
          businessEvent: { event: 'proposal-submitted' },
        }),
        refusesCode('store-failure'),
      )
      assert.equal(
        existsSync(join(dir, 'records', 'governor', 'governor-proposal', 'proposal-after-path-loss.json')),
        false,
        'no record is written after lock path loss',
      )
      await assert.rejects(storage.list('governor-proposal'), refusesCode('store-failure'))
      await assert.rejects(
        storage.close(),
        (error: unknown) =>
          error instanceof QuicksilverRefusal &&
          error.code === 'store-failure' &&
          error.message.includes('lock ownership was lost'),
        'close does not report success when the lock file path was replaced or deleted',
      )
    } finally {
      await storage.close()
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('LK9: the process lock refuses non-Linux platforms with no fallback', async () => {
  const dir = await tempDir('governor-lk9-')
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    await assert.rejects(
      acquireGovernorProcessLock(join(dir, 'governor.lock')),
      (error: unknown) =>
        error instanceof QuicksilverRefusal &&
        error.code === 'store-failure' &&
        error.message.includes('unsupported on darwin') &&
        error.message.includes('no fallback'),
    )
    assert.equal(existsSync(join(dir, 'governor.lock')), false, 'no lock file is created on an unsupported platform')
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform)
    await rm(dir, { recursive: true, force: true })
  }
})

test('CW3: failed writes leave no temp files and retry-safe new attempt ids do not reuse an attempt', async () => {
  const dir = await tempDir('governor-cw3-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      await storage.beginAttempt({ attemptId: 'attempt-unique', actor: 'tester', plannedWrites: [] })
      await assert.rejects(
        storage.beginAttempt({ attemptId: 'attempt-unique', actor: 'tester', plannedWrites: [] }),
        refusesCode('conflict'),
      )
      await assert.rejects(
        storage.completeAttempt('attempt-unique'),
        refusesCode('conflict'),
      )
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR1: now() returns time from the storage clock used by the repository', async () => {
  const dir = await tempDir('governor-ar1-')
  const fixed = new Date('2026-12-23T10:00:00.000Z')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock: () => fixed })
    try {
      assert.equal(storage.now().toISOString(), fixed.toISOString())
      assert.equal(storage.now().toISOString(), storage.repository.now().toISOString())
      const changed = storage.now()
      changed.setUTCFullYear(1999)
      assert.equal(storage.now().toISOString(), fixed.toISOString())
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR2: appendAuditEvidence writes a hash-chained evidence entry and refuses attemptId in details', async () => {
  const dir = await tempDir('governor-ar2-')
  try {
    await withStorage(
      async (storage) => {
        const first = await storage.appendAuditEvidence({
          event: 'evidence-only',
          actor: 'tester',
          details: { reason: 'refused' },
        })
        assert.equal(first.seq, 1)
        assert.equal(first.event, 'evidence-only')
        assert.deepEqual(first.details, { reason: 'refused' })
        const second = await storage.appendAuditEvidence({ event: 'second', actor: 'tester' })
        assert.equal(second.prevHash, first.hash)
        await assert.rejects(
          storage.appendAuditEvidence({ event: 'bad', actor: 'tester', details: { attemptId: 'attempt-1' } }),
          (error: unknown) =>
            error instanceof QuicksilverRefusal && error.code === 'invalid-input' && error.message.includes('attemptId'),
        )
        assert.equal(storage.isFailClosed(), false, 'invalid evidence input does not poison storage')
        const entries = await storage.auditEntries()
        assert.equal(entries.length, 2)
        assert.equal(entries[1]?.event, 'second')
        assert.equal((await storage.verifyAudit()).valid, true)
      },
      { dir },
    )
    const audit = new GovernorAuditLog(join(dir, 'governor-audit.jsonl'), clock)
    assert.equal(audit.verify().valid, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR3: an invalid audit set fails closed as audit-integrity-invalid with a fixed-path durable failure record', async () => {
  for (const call of ['verifyAudit', 'auditEntries', 'appendAuditEvidence'] as const) {
    const dir = await tempDir(`governor-ar3-${call}-`)
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      await storage.appendAuditEvidence({ event: 'first', actor: 'tester', details: { n: 1 } })
      const auditPath = join(dir, 'governor-audit.jsonl')
      const lines = (await readFile(auditPath, 'utf8')).trim().split('\n')
      const altered = JSON.parse(lines[0]!)
      altered.details.n = 999
      await writeFile(auditPath, `${JSON.stringify(altered)}\n`, 'utf8')
      if (call === 'verifyAudit') {
        const verification = await storage.verifyAudit()
        assert.equal(verification.valid, false)
        assert.ok(verification.errors.some((error) => error.includes('altered')))
      } else if (call === 'auditEntries') {
        await assert.rejects(
          storage.auditEntries(),
          (error: unknown) =>
            error instanceof QuicksilverRefusal &&
            error.code === 'conflict' &&
            error.message.includes('audit-integrity-invalid'),
        )
      } else {
        await assert.rejects(
          storage.appendAuditEvidence({ event: 'second', actor: 'tester' }),
          (error: unknown) =>
            error instanceof QuicksilverRefusal &&
            error.code === 'conflict' &&
            error.message.includes('audit-integrity-invalid'),
        )
      }
      assert.equal(storage.isFailClosed(), true, call)
      assert.ok(storage.failClosedError()?.message.includes('audit-integrity-invalid'), call)
      const failurePath = join(dir, 'governor-audit.jsonl.integrity-failures')
      assert.equal(existsSync(failurePath), true, call)
      const failures = (await readFile(failurePath, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { at: string; errors: string[] })
      assert.equal(failures.length, 1, call)
      assert.equal(typeof failures[0]!.at, 'string')
      assert.ok(Array.isArray(failures[0]!.errors) && failures[0]!.errors.length > 0)
      assert.equal((await stat(failurePath)).mode & 0o777, 0o600)
      await storage.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  const dir = await tempDir('governor-ar3-unwritable-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.appendAuditEvidence({ event: 'first', actor: 'tester' })
    const auditPath = join(dir, 'governor-audit.jsonl')
    await writeFile(auditPath, `${await readFile(auditPath, 'utf8')}{"bad":true}\n`, 'utf8')
    await mkdir(join(dir, 'governor-audit.jsonl.integrity-failures'))
    const verification = await storage.verifyAudit()
    assert.equal(verification.valid, false)
    assert.equal(storage.isFailClosed(), true)
    assert.ok(storage.failClosedError()?.message.includes('audit-integrity-invalid'))
    assert.ok(
      storage
        .recoveryReport()
        .integrityFailures.some((message) => message.includes('could not be written')),
    )
    await storage.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR8: integrity-failure record normal path creates mode 0600 and appends to an existing mode-0600 file', { skip: process.platform !== 'linux' }, async () => {
  const dir = await tempDir('governor-ar8-')
  try {
    const auditPath = join(dir, 'governor-audit.jsonl')
    const failurePath = `${auditPath}.integrity-failures`
    const audit = new GovernorAuditLog(auditPath, clock)
    audit.append({ event: 'one', actor: 'tester' })
    const lines = (await readFile(auditPath, 'utf8')).trim().split('\n')
    const altered = JSON.parse(lines[0]!)
    altered.details.injected = true
    await writeFile(auditPath, `${JSON.stringify(altered)}\n`, 'utf8')
    assert.equal(audit.verify().valid, false)
    assert.equal((await stat(failurePath)).mode & 0o777, 0o600)
    assert.equal(audit.verify().valid, false)
    const failures = (await readFile(failurePath, 'utf8')).trim().split('\n')
    assert.equal(failures.length, 2)
    assert.equal((await stat(failurePath)).mode & 0o777, 0o600)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR9: integrity-failure record path refuses symlinks and non-regular files without writing through', { skip: process.platform !== 'linux' }, async () => {
  for (const variant of ['symlink', 'directory', 'fifo'] as const) {
    const dir = await tempDir(`governor-ar9-${variant}-`)
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      await storage.appendAuditEvidence({ event: 'first', actor: 'tester' })
      const auditPath = join(dir, 'governor-audit.jsonl')
      await writeFile(auditPath, `${await readFile(auditPath, 'utf8')}{"bad":true}\n`, 'utf8')
      const failurePath = join(dir, 'governor-audit.jsonl.integrity-failures')
      const targetPath = join(dir, 'outside-target.txt')
      if (variant === 'symlink') {
        await writeFile(targetPath, 'untouched\n', 'utf8')
        await symlink(targetPath, failurePath)
      } else if (variant === 'directory') {
        await mkdir(failurePath)
      } else {
        const made = spawnSync('mkfifo', [failurePath])
        assert.equal(made.status, 0, 'mkfifo succeeds')
      }
      const verification = await storage.verifyAudit()
      assert.equal(verification.valid, false, variant)
      assert.equal(storage.isFailClosed(), true, variant)
      assert.ok(storage.failClosedError()?.message.includes('audit-integrity-invalid'), variant)
      assert.ok(
        storage
          .recoveryReport()
          .integrityFailures.some((message) => message.includes('could not be written')),
        variant,
      )
      if (variant === 'symlink') {
        assert.equal(await readFile(targetPath, 'utf8'), 'untouched\n', 'symlink target is not written through')
      } else if (variant === 'directory') {
        assert.deepEqual(await readdir(failurePath), [], 'directory is not written into')
      }
      await storage.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('AR10: integrity-failure record path refuses loose permissions and foreign ownership', { skip: process.platform !== 'linux' }, async () => {
  {
    const dir = await tempDir('governor-ar10-mode-')
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      await storage.appendAuditEvidence({ event: 'first', actor: 'tester' })
      const auditPath = join(dir, 'governor-audit.jsonl')
      await writeFile(auditPath, `${await readFile(auditPath, 'utf8')}{"bad":true}\n`, 'utf8')
      const failurePath = join(dir, 'governor-audit.jsonl.integrity-failures')
      await writeFile(failurePath, 'existing\n', 'utf8')
      await chmod(failurePath, 0o644)
      const verification = await storage.verifyAudit()
      assert.equal(verification.valid, false)
      assert.equal(storage.isFailClosed(), true)
      assert.ok(
        storage
          .recoveryReport()
          .integrityFailures.some((message) => message.includes('unexpected permissions 0644')),
      )
      assert.equal(await readFile(failurePath, 'utf8'), 'existing\n', 'no record is appended to the loose file')
      assert.equal((await stat(failurePath)).mode & 0o777, 0o644, 'existing permissions are not changed')
      await storage.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  {
    const dir = await tempDir('governor-ar10-uid-')
    const originalEuid = Object.getOwnPropertyDescriptor(process, 'geteuid')!
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      await storage.appendAuditEvidence({ event: 'first', actor: 'tester' })
      const auditPath = join(dir, 'governor-audit.jsonl')
      await writeFile(auditPath, `${await readFile(auditPath, 'utf8')}{"bad":true}\n`, 'utf8')
      const failurePath = join(dir, 'governor-audit.jsonl.integrity-failures')
      await writeFile(failurePath, 'existing\n', { encoding: 'utf8', mode: 0o600 })
      await chmod(failurePath, 0o600)
      const expected = typeof process.geteuid === 'function' ? process.geteuid() : 0
      Object.defineProperty(process, 'geteuid', { value: () => expected + 1, configurable: true })
      try {
        const verification = await storage.verifyAudit()
        assert.equal(verification.valid, false)
        assert.equal(storage.isFailClosed(), true)
        assert.ok(
          storage
            .recoveryReport()
            .integrityFailures.some((message) => message.includes('owned by the current process user')),
        )
        assert.equal(await readFile(failurePath, 'utf8'), 'existing\n', 'no record is appended to the foreign file')
      } finally {
        Object.defineProperty(process, 'geteuid', originalEuid)
      }
      await storage.close()
    } finally {
      Object.defineProperty(process, 'geteuid', originalEuid)
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('AR11: integrity-failure record path refuses non-Linux platforms with no fallback', { skip: process.platform !== 'linux' }, async () => {
  const dir = await tempDir('governor-ar11-')
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.appendAuditEvidence({ event: 'first', actor: 'tester' })
    const auditPath = join(dir, 'governor-audit.jsonl')
    await writeFile(auditPath, `${await readFile(auditPath, 'utf8')}{"bad":true}\n`, 'utf8')
    try {
      Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
      const verification = await storage.verifyAudit()
      assert.equal(verification.valid, false)
      assert.equal(storage.isFailClosed(), true)
      assert.ok(
        storage
          .recoveryReport()
          .integrityFailures.some((message) => message.includes('supported only on linux')),
      )
      assert.equal(
        existsSync(join(dir, 'governor-audit.jsonl.integrity-failures')),
        false,
        'no failure record is created',
      )
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform)
    }
    await storage.close()
  } finally {
    Object.defineProperty(process, 'platform', originalPlatform)
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR4: operation scope keeps audit evidence and governed writes serialized and hides raw storage internals', async () => {
  const dir = await tempDir('governor-ar4-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const events: string[] = []
      let release!: () => void
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate
      })
      const scoped = storage.withOperationScope(async (scope) => {
        events.push('scope-start')
        assert.equal(Object.isFrozen(scope), true)
        assert.deepEqual(Object.keys(scope).sort(), [
          'appendAuditEvidence',
          'auditEntries',
          'beginAttempt',
          'beginAuditOnlyAttempt',
          'completeAttempt',
          'completeAuditOnlyAttempt',
          'get',
          'list',
          'now',
          'performOperation',
          'readRecordForRecovery',
          'recordBusinessCommit',
          'recordWritesApplied',
          'verifyAudit',
          'writeRecord',
        ])
        for (const hidden of [
          'repository',
          'audit',
          'recoveryLog',
          'serialize',
          'stateDir',
          'recordsDir',
          'auditPath',
          'lockPath',
          'close',
        ]) {
          assert.equal(hidden in scope, false, `scope must not expose ${hidden}`)
        }
        assert.ok(scope.now() instanceof Date)
        const evidence = scope.appendAuditEvidence({
          event: 'scope-evidence',
          actor: 'tester',
          details: { step: 1 },
        })
        assert.equal(evidence.seq, 1)
        const attempt = await scope.beginAttempt({
          attemptId: 'scope-attempt',
          actor: 'tester',
          plannedWrites: [{ type: 'governor-proposal', id: 'proposal-scope', fields: { value: 1 } }],
        })
        await scope.writeRecord(attempt.attemptId, 0, {
          id: 'proposal-scope',
          type: 'governor-proposal',
          fields: { value: 1 },
        })
        await scope.recordWritesApplied(attempt.attemptId)
        const commit = await scope.recordBusinessCommit(attempt.attemptId, {
          event: 'proposal-scoped',
          details: { n: 1 },
        })
        assert.equal(commit.businessEvent.event, 'proposal-scoped')
        await scope.completeAttempt(attempt.attemptId)
        await gate
        events.push('scope-end')
        assert.equal((await scope.get('governor-proposal', 'proposal-scope'))?.fields.value, 1)
        return 'done'
      })
      await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      const queued = storage.appendAuditEvidence({ event: 'after-scope', actor: 'tester' }).then(() => events.push('after-scope'))
      await new Promise((resolveWait) => setTimeout(resolveWait, 20))
      assert.deepEqual(events, ['scope-start'], 'the operation scope holds the serialization point while open')
      release()
      assert.equal(await scoped, 'done')
      await queued
      assert.deepEqual(events, ['scope-start', 'scope-end', 'after-scope'])
      const entries = await storage.auditEntries()
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ['scope-evidence', 'proposal-scoped', 'after-scope'],
      )
      assert.equal(entries[1]?.details.attemptId, 'scope-attempt')
      const result = await storage.withOperationScope((scope) =>
        scope.performOperation({
          attemptId: 'scope-perform',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-perform', fields: { value: 2 } }],
          businessEvent: { event: 'performed' },
        }),
      )
      assert.equal(result.records[0]?.fields.value, 2)
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR5: evidence-only audit calls go through ensureReady and fail closed after lock loss', { skip: process.platform !== 'linux' }, async () => {
  const dir = await tempDir('governor-ar5-')
  const storage = await openGovernorStorage({ stateDir: dir, clock })
  try {
    await storage.appendAuditEvidence({ event: 'before', actor: 'tester' })
    const lockFd = findOpenFdForPath(storage.lockPath)
    closeSync(lockFd)
    assert.ok(storage.now() instanceof Date)
    await assert.rejects(
      storage.appendAuditEvidence({ event: 'after', actor: 'tester' }),
      (error: unknown) =>
        error instanceof QuicksilverRefusal &&
        error.code === 'store-failure' &&
        error.message.includes('lock ownership was lost'),
    )
    assert.equal(storage.isFailClosed(), true)
    await assert.rejects(storage.verifyAudit(), refusesCode('store-failure'))
    await assert.rejects(storage.auditEntries(), refusesCode('store-failure'))
    const raw = (await readFile(join(dir, 'governor-audit.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(raw.length, 1, 'no audit entry is appended after lock loss')
    await assert.rejects(
      storage.beginAuditOnlyAttempt({ attemptId: 'audit-only-lost', actor: 'tester', purpose: 'refusal' }),
      refusesCode('store-failure'),
    )
  } finally {
    await storage.close()
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR6: a retained operation scope refuses operations after its enclosing task settles', async () => {
  const dir = await tempDir('governor-ar6-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      let retained: GovernorOperationScope | undefined
      const result = await storage.withOperationScope((scope) => {
        retained = scope
        scope.appendAuditEvidence({ event: 'inside-scope', actor: 'tester' })
        return 'settled'
      })
      assert.equal(result, 'settled')
      assert.ok(retained !== undefined)
      const scope = retained
      const auditBefore = await storage.auditEntries()
      const recoveryBefore = storage.recoveryLog.readState().entries.length
      assert.throws(() => scope.now(), scopeEndedRefusal)
      assert.throws(() => scope.appendAuditEvidence({ event: 'after-scope', actor: 'tester' }), scopeEndedRefusal)
      assert.throws(() => scope.verifyAudit(), scopeEndedRefusal)
      assert.throws(() => scope.auditEntries(), scopeEndedRefusal)
      await assert.rejects(scope.get('governor-proposal', 'proposal-1'), scopeEndedRefusal)
      await assert.rejects(scope.list('governor-proposal'), scopeEndedRefusal)
      await assert.rejects(scope.readRecordForRecovery('governor-proposal', 'proposal-1'), scopeEndedRefusal)
      await assert.rejects(
        scope.beginAttempt({ attemptId: 'retained-attempt', actor: 'tester', plannedWrites: [] }),
        scopeEndedRefusal,
      )
      await assert.rejects(
        scope.writeRecord('retained-attempt', 0, { id: 'retained-record', type: 'governor-proposal', fields: { value: 1 } }),
        scopeEndedRefusal,
      )
      await assert.rejects(scope.recordWritesApplied('retained-attempt'), scopeEndedRefusal)
      await assert.rejects(
        scope.recordBusinessCommit('retained-attempt', { event: 'retained' }),
        scopeEndedRefusal,
      )
      await assert.rejects(scope.completeAttempt('retained-attempt'), scopeEndedRefusal)
      await assert.rejects(
        scope.performOperation({
          attemptId: 'retained-perform',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'retained-record', fields: { value: 1 } }],
          businessEvent: { event: 'retained' },
        }),
        scopeEndedRefusal,
      )
      await assert.rejects(
        scope.beginAuditOnlyAttempt({ attemptId: 'retained-audit-only', actor: 'tester', purpose: 'after' }),
        scopeEndedRefusal,
      )
      await assert.rejects(
        scope.completeAuditOnlyAttempt('retained-audit-only', { outcome: 'completed', sideEffect: 'none' }),
        scopeEndedRefusal,
      )
      assert.deepEqual(await storage.auditEntries(), auditBefore)
      assert.equal(storage.recoveryLog.readState().entries.length, recoveryBefore)
      assert.equal(existsSync(recordPath(dir, 'governor-proposal', 'retained-record')), false)
      assert.equal(storage.isFailClosed(), false)
      assert.deepEqual(storage.blockedAttempts(), [])
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AR7: async scope operations started before the task settles finish inside the serialized scope boundary', async () => {
  const dir = await tempDir('governor-ar7-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const events: string[] = []
      let retained: GovernorOperationScope | undefined
      let inFlight: Promise<OperationResult> | undefined
      const scopeDone = storage.withOperationScope((scope) => {
        retained = scope
        inFlight = scope.performOperation({
          attemptId: 'in-flight',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-in-flight', fields: { value: 7 } }],
          businessEvent: { event: 'in-flight-commit' },
        })
        void inFlight.then(() => events.push('in-flight-settled'))
        events.push('task-returning')
        return 'task-settled'
      })
      const queued = storage
        .appendAuditEvidence({ event: 'queued-after-scope', actor: 'tester' })
        .then(() => events.push('queued-ran'))
      assert.equal(await scopeDone, 'task-settled')
      assert.equal((await inFlight)?.records[0]?.fields.value, 7)
      await queued
      assert.deepEqual(events, ['task-returning', 'in-flight-settled', 'queued-ran'])
      await assert.rejects(
        retained!.performOperation({
          attemptId: 'after-in-flight',
          actor: 'tester',
          writes: [{ type: 'governor-proposal', id: 'proposal-after', fields: { value: 8 } }],
        }),
        scopeEndedRefusal,
      )
      const entries = await storage.auditEntries()
      assert.deepEqual(
        entries.map((entry) => entry.event),
        ['in-flight-commit', 'queued-after-scope'],
      )
      assert.equal(existsSync(recordPath(dir, 'governor-proposal', 'proposal-after')), false)
    } finally {
      await storage.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AO1: audit-only attempt journaling records an open entry and a completion entry with zero business writes', async () => {
  const dir = await tempDir('governor-ao1-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    const open = await storage.beginAuditOnlyAttempt({
      attemptId: 'audit-only-1',
      actor: 'tester',
      purpose: 'refusal-evidence',
    })
    assert.equal(open.auditOnly, true)
    assert.equal(open.purpose, 'refusal-evidence')
    assert.deepEqual(open.plannedWrites, [])
    const evidence = await storage.appendAuditEvidence({
      event: 'evaluation-refused',
      actor: 'tester',
      details: { reason: 'status' },
    })
    assert.equal(evidence.seq, 1)
    await storage.completeAuditOnlyAttempt('audit-only-1', {
      outcome: 'completed',
      sideEffect: 'audit-evidence-appended',
    })
    await storage.beginAuditOnlyAttempt({ attemptId: 'audit-only-2', actor: 'tester', purpose: 'append-failed' })
    await storage.completeAuditOnlyAttempt('audit-only-2', { outcome: 'failed', sideEffect: 'none' })
    const log = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock)
    const entries = log.readState().entries
    const opened = entries.find((entry) => entry.kind === 'audit-only' && entry.attemptId === 'audit-only-1')
    assert.deepEqual(opened?.details, { actor: 'tester', purpose: 'refusal-evidence', plannedWrites: [] })
    const completed = entries.find((entry) => entry.kind === 'operation-completed' && entry.attemptId === 'audit-only-1')
    assert.equal(completed?.details.outcome, 'completed')
    assert.equal(completed?.details.sideEffect, 'audit-evidence-appended')
    assert.equal(completed?.details.businessWrites, 0)
    assert.equal(typeof completed?.details.completedAt, 'string')
    const failed = entries.find((entry) => entry.kind === 'operation-completed' && entry.attemptId === 'audit-only-2')
    assert.equal(failed?.details.outcome, 'failed')
    assert.equal(
      entries.some((entry) => entry.kind === 'operation-writes-applied' || entry.kind === 'operation-commit'),
      false,
    )
    await storage.close()
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.deepEqual(report.blocked, [])
      const attempt = report.attempts.find((entry) => entry.attemptId === 'audit-only-1')
      assert.equal(attempt?.auditOnly, true)
      assert.equal(attempt?.completed, true)
      assert.equal(attempt?.outcome, 'completed')
      assert.equal(attempt?.sideEffect, 'audit-evidence-appended')
      assert.equal(attempt?.businessWrites, 0)
      assert.equal(attempt?.classifications.length, 0)
      const failedAttempt = report.attempts.find((entry) => entry.attemptId === 'audit-only-2')
      assert.equal(failedAttempt?.outcome, 'failed')
      assert.equal(recovered.isFailClosed(), false)
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AO2: an open audit-only attempt with no completion recovers as operation-abandoned and is not blocked', async () => {
  const dir = await tempDir('governor-ao2-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAuditOnlyAttempt({
      attemptId: 'audit-only-open',
      actor: 'tester',
      purpose: 'refusal-evidence',
    })
    await storage.close()
    const recovered = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = recovered.recoveryReport()
      assert.deepEqual(report.blocked, [])
      const attempt = report.attempts.find((entry) => entry.attemptId === 'audit-only-open')
      assert.equal(attempt?.auditOnly, true)
      assert.equal(attempt?.completed, false)
      const latest = attempt?.classifications.at(-1)
      assert.equal(latest?.event, 'operation-abandoned')
      assert.equal(latest?.details.reason, 'audit-only attempt has no completion event')
      assert.equal(recovered.isFailClosed(), false)
      const evidence = await recovered.appendAuditEvidence({ event: 'after-recovery', actor: 'tester' })
      assert.equal(evidence.seq, 1)
    } finally {
      await recovered.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RC8: an audit-only attempt crashed before its completion entry recovers as F0 operation-abandoned with no commit evidence', async () => {
  for (const variant of ['close-before-completion', 'completion-append-failure'] as const) {
    const dir = await tempDir(`governor-rc8-${variant}-`)
    try {
      let failCompletion = variant === 'completion-append-failure'
      const storage = await openGovernorStorage({
        stateDir: dir,
        clock,
        recoveryAppendFault: (input) => {
          if (failCompletion && input.kind === 'operation-completed') {
            failCompletion = false
            return new Error('injected completion append failure')
          }
          return undefined
        },
      })
      try {
        await storage.beginAuditOnlyAttempt({
          attemptId: 'audit-only-crash',
          actor: 'tester',
          purpose: 'refusal-evidence',
        })
        await storage.appendAuditEvidence({
          event: 'refusal-evidence',
          actor: 'tester',
          details: { reason: 'not-authorized' },
        })
        if (variant === 'completion-append-failure') {
          await assert.rejects(
            storage.completeAuditOnlyAttempt('audit-only-crash', {
              outcome: 'completed',
              sideEffect: 'audit-evidence-appended',
            }),
            (error: unknown) => error instanceof Error && error.message.includes('injected completion append failure'),
          )
          assert.equal(storage.isFailClosed(), true, 'completion append failure fails closed in-process')
        }
      } finally {
        await storage.close()
      }
      const recovered = await openGovernorStorage({ stateDir: dir, clock })
      try {
        const report = recovered.recoveryReport()
        assert.deepEqual(report.blocked, [], variant)
        const attempt = report.attempts.find((entry) => entry.attemptId === 'audit-only-crash')
        assert.equal(attempt?.auditOnly, true, variant)
        assert.equal(attempt?.completed, false, variant)
        assert.equal(attempt?.classifications.at(-1)?.event, 'operation-abandoned', variant)
        assert.equal(
          attempt?.classifications.at(-1)?.details.reason,
          'audit-only attempt has no completion event',
          variant,
        )
        assert.equal(recovered.isFailClosed(), false, variant)
        const log = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock)
        const entries = log.readState().entries
        assert.equal(
          entries.some((entry) => entry.kind === 'operation-writes-applied' || entry.kind === 'operation-commit'),
          false,
          variant,
        )
        const businessAudit = new GovernorAuditLog(join(dir, 'governor-audit.jsonl'), clock).verify()
        assert.equal(businessAudit.valid, true, variant)
        assert.equal(businessAudit.entries.length, 1, variant)
        assert.equal(businessAudit.entries[0]?.event, 'refusal-evidence', variant)
        assert.equal('attemptId' in businessAudit.entries[0]!.details, false, variant)
      } finally {
        await recovered.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})

test('RC9: a valid audit-only completion is terminal during recovery and does not expect a receipt or commit marker', async () => {
  const dir = await tempDir('governor-rc9-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAuditOnlyAttempt({
      attemptId: 'audit-only-terminal',
      actor: 'tester',
      purpose: 'refusal-evidence',
    })
    await storage.appendAuditEvidence({ event: 'refusal-evidence', actor: 'tester' })
    await storage.completeAuditOnlyAttempt('audit-only-terminal', {
      outcome: 'completed',
      sideEffect: 'audit-evidence-appended',
    })
    await storage.close()
    const logPath = join(dir, 'recovery-log.jsonl')
    const entriesBefore = new GovernorRecoveryLog(logPath, clock).readState().entries
    const first = await openGovernorStorage({ stateDir: dir, clock })
    try {
      const report = first.recoveryReport()
      assert.equal(first.isFailClosed(), false)
      assert.deepEqual(report.blocked, [])
      const attempt = report.attempts.find((entry) => entry.attemptId === 'audit-only-terminal')
      assert.equal(attempt?.auditOnly, true)
      assert.equal(attempt?.completed, true)
      assert.equal(attempt?.outcome, 'completed')
      assert.equal(attempt?.sideEffect, 'audit-evidence-appended')
      assert.equal(attempt?.businessWrites, 0)
      assert.deepEqual(attempt?.classifications, [])
      assert.equal(attempt?.receipt, undefined)
      assert.equal(attempt?.commit, undefined)
      const entries = new GovernorRecoveryLog(logPath, clock).readState().entries
      assert.equal(entries.length, entriesBefore.length, 'recovery adds no classification or completion for a terminal audit-only attempt')
      assert.equal(
        entries.some((entry) => entry.kind === 'operation-writes-applied' || entry.kind === 'operation-commit'),
        false,
      )
    } finally {
      await first.close()
    }
    const second = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(second.isFailClosed(), false)
      assert.equal(new GovernorRecoveryLog(logPath, clock).readState().entries.length, entriesBefore.length)
    } finally {
      await second.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RC10: open with invalid audit fails closed before recording, records one failure, and a repeat open stays fail-closed', async () => {
  const dir = await tempDir('governor-rc10-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.appendAuditEvidence({ event: 'first', actor: 'tester', details: { n: 1 } })
    await storage.close()
    const auditPath = join(dir, 'governor-audit.jsonl')
    const entry = JSON.parse((await readFile(auditPath, 'utf8')).trim())
    entry.details.n = 999
    await writeFile(auditPath, `${JSON.stringify(entry)}\n`, 'utf8')
    const failurePath = join(dir, 'governor-audit.jsonl.integrity-failures')

    const first = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(first.isFailClosed(), true)
      assert.ok(first.failClosedError()?.message.includes('audit-integrity-invalid'))
      const report = first.recoveryReport()
      assert.equal(report.auditValid, false)
      assert.equal(report.failClosed, true)
      assert.ok(report.integrityFailures.some((message) => message.includes('altered')))
      assert.deepEqual(report.blocked, [])
      const failures = (await readFile(failurePath, 'utf8')).trim().split('\n')
      assert.equal(failures.length, 1)
      assert.equal((await stat(failurePath)).mode & 0o777, 0o600)
      const auditOnly = report.attempts.filter((attempt) => attempt.auditOnly === true)
      assert.equal(auditOnly.length, 1)
      assert.equal(auditOnly[0]?.completed, true)
      assert.equal(auditOnly[0]?.outcome, 'failed')
      assert.equal(auditOnly[0]?.sideEffect, 'audit-integrity-failure-recorded')
      assert.equal(auditOnly[0]?.businessWrites, 0)
      assert.equal(typeof auditOnly[0]?.completedAt, 'string')
      await assert.rejects(first.list('governor-proposal'), refusesCode('store-failure'))
      await assert.rejects(first.verifyAudit(), refusesCode('store-failure'))
      await assert.rejects(first.auditEntries(), refusesCode('store-failure'))
    } finally {
      await first.close()
    }

    const second = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(second.isFailClosed(), true)
      assert.ok(second.failClosedError()?.message.includes('audit-integrity-invalid'))
      const report = second.recoveryReport()
      assert.equal(report.auditValid, false)
      assert.equal(report.failClosed, true)
      assert.deepEqual(report.blocked, [])
      const failures = (await readFile(failurePath, 'utf8')).trim().split('\n')
      assert.equal(failures.length, 2, 'the repeat open verifies again and records one more failure')
      const auditOnly = report.attempts.filter((attempt) => attempt.auditOnly === true)
      assert.equal(auditOnly.length, 2)
      assert.equal(auditOnly.every((attempt) => attempt.completed === true && attempt.outcome === 'failed'), true)
      assert.equal(auditOnly.every((attempt) => attempt.classifications.length === 0), true)
      const entries = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock).readState().entries
      assert.equal(entries.filter((entry) => entry.kind === 'audit-only').length, 2)
      assert.equal(entries.filter((entry) => entry.kind === 'operation-completed').length, 2)
      assert.equal(entries.some((entry) => entry.kind === 'classification'), false)
      await assert.rejects(second.auditEntries(), refusesCode('store-failure'))
    } finally {
      await second.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('RC11: a failed open failure-record write keeps storage fail-closed; the next open classifies the old attempt abandoned and retries under a new attempt', async () => {
  const dir = await tempDir('governor-rc11-')
  try {
    const storage = await openGovernorStorage({ stateDir: dir, clock })
    await storage.beginAuditOnlyAttempt({
      attemptId: 'audit-only-old',
      actor: 'tester',
      purpose: 'refusal-evidence',
    })
    await storage.close()
    const auditPath = join(dir, 'governor-audit.jsonl')
    const failurePath = join(dir, 'governor-audit.jsonl.integrity-failures')
    // No business entry exists, so tamper by adding a corrupt line.
    await writeFile(auditPath, '{"bad":true}\n', 'utf8')
    await mkdir(failurePath)

    const first = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(first.isFailClosed(), true)
      assert.ok(first.failClosedError()?.message.includes('audit-integrity-invalid'))
      const report = first.recoveryReport()
      assert.equal(report.auditValid, false)
      assert.equal(report.failClosed, true)
      assert.deepEqual(report.blocked, [])
      assert.ok(
        report.integrityFailures.some((message) => message.includes('could not be written')),
        'the failure-record write failure is reported',
      )
      const old = report.attempts.find((attempt) => attempt.attemptId === 'audit-only-old')
      assert.equal(old?.classifications.at(-1)?.event, 'operation-abandoned')
      assert.equal(old?.classifications.at(-1)?.details.reason, 'audit-only attempt has no completion event')
      const auditOnly = report.attempts.filter((attempt) => attempt.auditOnly === true)
      assert.equal(auditOnly.length, 2, 'the old attempt plus the failed open attempt')
      const failedOpenAttempt = auditOnly.find((attempt) => attempt.attemptId !== 'audit-only-old')
      assert.equal(failedOpenAttempt?.completed, false, 'a failed failure-record write leaves the open attempt uncompleted')
      assert.deepEqual(await readdir(failurePath), [], 'the refused failure path is not written')
      await assert.rejects(first.list('governor-proposal'), refusesCode('store-failure'))
      await assert.rejects(first.verifyAudit(), refusesCode('store-failure'))
      assert.equal(first.isFailClosed(), true)
    } finally {
      await first.close()
    }

    await rm(failurePath, { recursive: true, force: true })
    const second = await openGovernorStorage({ stateDir: dir, clock })
    try {
      assert.equal(second.isFailClosed(), true, 'fail-closed state is not cleared by reopening')
      assert.ok(second.failClosedError()?.message.includes('audit-integrity-invalid'))
      const report = second.recoveryReport()
      assert.equal(report.auditValid, false)
      assert.equal(report.failClosed, true)
      assert.deepEqual(report.blocked, [])
      const auditOnly = report.attempts.filter((attempt) => attempt.auditOnly === true)
      assert.equal(auditOnly.length, 3, 'old attempt, the abandoned failed-open attempt, and the new retry attempt')
      const old = report.attempts.find((attempt) => attempt.attemptId === 'audit-only-old')
      assert.equal(old?.classifications.length, 1, 'an already abandoned attempt is not classified again')
      const abandoned = auditOnly.filter(
        (attempt) =>
          attempt.attemptId !== 'audit-only-old' &&
          attempt.completed === false &&
          attempt.classifications.at(-1)?.event === 'operation-abandoned',
      )
      assert.equal(abandoned.length, 1, 'the old failed-open attempt is classified abandoned on the next open')
      const retry = auditOnly.find((attempt) => attempt.completed === true)
      assert.equal(retry?.outcome, 'failed')
      assert.equal(retry?.sideEffect, 'audit-integrity-failure-recorded')
      assert.equal(retry?.businessWrites, 0)
      const failures = (await readFile(failurePath, 'utf8')).trim().split('\n')
      assert.equal(failures.length, 1, 'the next open retries the failure-record write')
      assert.equal((await stat(failurePath)).mode & 0o777, 0o600)
      await assert.rejects(second.list('governor-proposal'), refusesCode('store-failure'))
      await assert.rejects(second.auditEntries(), refusesCode('store-failure'))
      await assert.rejects(
        second.beginAuditOnlyAttempt({ attemptId: 'audit-only-refused', actor: 'tester', purpose: 'after' }),
        refusesCode('store-failure'),
      )
    } finally {
      await second.close()
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('AO3: duplicate or conflicting audit-only completions fail closed', async () => {
  const liveDir = await tempDir('governor-ao3-live-')
  try {
    const storage = await openGovernorStorage({ stateDir: liveDir, clock })
    try {
      await storage.beginAuditOnlyAttempt({ attemptId: 'audit-only-live', actor: 'tester', purpose: 'refusal-evidence' })
      await storage.completeAuditOnlyAttempt('audit-only-live', { outcome: 'completed', sideEffect: 'none' })
      await assert.rejects(
        storage.completeAuditOnlyAttempt('audit-only-live', { outcome: 'failed', sideEffect: 'none' }),
        refusesCode('conflict'),
      )
      await storage.beginAttempt({ attemptId: 'normal-attempt', actor: 'tester', plannedWrites: [] })
      await assert.rejects(
        storage.completeAuditOnlyAttempt('normal-attempt', { outcome: 'completed', sideEffect: 'none' }),
        refusesCode('invalid-input'),
      )
    } finally {
      await storage.close()
    }
  } finally {
    await rm(liveDir, { recursive: true, force: true })
  }

  for (const variant of ['duplicate-completion', 'malformed-completion', 'conflicting-writes', 'completion-without-open'] as const) {
    const dir = await tempDir(`governor-ao3-${variant}-`)
    try {
      const storage = await openGovernorStorage({ stateDir: dir, clock })
      if (variant !== 'completion-without-open') {
        await storage.beginAuditOnlyAttempt({ attemptId: 'audit-only-1', actor: 'tester', purpose: 'refusal-evidence' })
      }
      await storage.close()
      const log = new GovernorRecoveryLog(join(dir, 'recovery-log.jsonl'), clock)
      const completion = {
        outcome: 'completed',
        sideEffect: 'none',
        businessWrites: 0,
        completedAt: AT.toISOString(),
      }
      if (variant === 'duplicate-completion') {
        log.append({ kind: 'operation-completed', attemptId: 'audit-only-1', details: completion })
        log.append({ kind: 'operation-completed', attemptId: 'audit-only-1', details: { ...completion, outcome: 'failed' } })
      } else if (variant === 'malformed-completion') {
        log.append({
          kind: 'operation-completed',
          attemptId: 'audit-only-1',
          details: { outcome: 'completed', sideEffect: 'none', businessWrites: 1, completedAt: AT.toISOString() },
        })
      } else if (variant === 'conflicting-writes') {
        log.append({ kind: 'operation-writes-applied', attemptId: 'audit-only-1', details: { writes: [] } })
      } else {
        log.append({ kind: 'operation-completed', attemptId: 'audit-only-1', details: completion })
      }
      const recovered = await openGovernorStorage({ stateDir: dir, clock })
      try {
        assert.equal(recovered.isFailClosed(), true, variant)
        const failures = recovered.recoveryReport().integrityFailures.join(' ')
        if (variant === 'duplicate-completion') assert.ok(failures.includes('more than one completion'))
        else if (variant === 'malformed-completion') assert.ok(failures.includes('malformed audit-only completion'))
        else if (variant === 'conflicting-writes') assert.ok(failures.includes('cannot have a writes-applied receipt'))
        else assert.ok(failures.includes('unknown attempt'))
        await assert.rejects(recovered.auditEntries(), refusesCode('store-failure'))
      } finally {
        await recovered.close()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
})
