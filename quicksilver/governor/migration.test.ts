/**
 * Gate 1 storage migration tests (step 3).
 *
 * Every test uses temporary directories. Source fixtures are built with the
 * existing governor record shape and `GovernorAuditLog`; migration only reads
 * them. Fault and source-change injection use `MigrationOptions.fault`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { QuicksilverRefusal } from '../utils/refusal.ts'
import { GovernorAuditLog } from './audit.ts'
import {
  GATE1_MIGRATION_BASELINE,
  inspectGovernorMigrationState,
  migrateGovernorState,
  resolveGovernorStoragePaths,
  type GovernorMigrationConfig,
  type MigrationFaultInput,
  type MigrationReceipt,
} from './migration.ts'
import { openGovernorStorage } from './storage.ts'

const AT = new Date('2027-01-01T12:00:00.000Z')
let clockTick = 0
const clock = (): Date => new Date(AT.getTime() + clockTick++ * 1000)

function refuses(error: unknown): boolean {
  return error instanceof QuicksilverRefusal
}

function sha256Bytes(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex')
}

async function tempRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

function configFor(root: string, overrides: Partial<GovernorMigrationConfig> = {}): GovernorMigrationConfig {
  return {
    dataDir: join(root, 'data'),
    operatorDataDir: join(root, 'operator'),
    ...overrides,
  }
}

async function writeSourceRecord(
  dataDir: string,
  type: string,
  id: string,
  fields: Record<string, unknown>,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const dir = join(dataDir, 'governor', type)
  await mkdir(dir, { recursive: true })
  const record = {
    id,
    type,
    tenantId: 'governor',
    fields,
    createdAt: AT.toISOString(),
    updatedAt: AT.toISOString(),
    recordRev: 1,
    ...extra,
  }
  await writeFile(join(dir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

async function writeAudit(auditPath: string, events: Array<{ event: string; actor: string; details?: Record<string, unknown> }>): Promise<void> {
  const log = new GovernorAuditLog(auditPath, clock)
  for (const event of events) log.append(event)
}

async function writeDeclaration(config: GovernorMigrationConfig, value: unknown): Promise<string> {
  const paths = resolveGovernorStoragePaths(config)
  await mkdir(paths.stateDir, { recursive: true })
  await writeFile(paths.inputPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  return paths.inputPath
}

function declarationDefault(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 'gate1-migration-input-v1',
    sourceAudit: { kind: 'default', path: null },
    quiescence: { mode: 'stopped-writer', stoppedAt: AT.toISOString() },
    ...overrides,
  }
}

async function seedSource(root: string, config: GovernorMigrationConfig): Promise<void> {
  await writeSourceRecord(config.dataDir, 'charter', 'charter-head', { version: 1 })
  await writeSourceRecord(config.dataDir, 'governor-proposal', 'proposal-1', { status: 'PROPOSED' })
  await writeSourceRecord(config.dataDir, 'policy', 'policy-1', { name: 'seeded' })
  const auditPath = resolveGovernorStoragePaths(config).defaultSourceAuditPath
  await writeAudit(auditPath, [
    { event: 'charter-bootstrapped', actor: 'jeremy-bebe', details: { version: 1 } },
    { event: 'proposal-submitted', actor: 'governor-executor', details: { proposalId: 'proposal-1' } },
  ])
  await writeFile(`${auditPath}.integrity-failures`, '{"at":"2026-12-20T00:00:00.000Z","errors":["old failure"]}\n', 'utf8')
  void root
}

async function snapshotFiles(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        out[rel] = sha256Bytes(await readFile(full))
      } else {
        out[rel] = 'other'
      }
    }
  }
  try {
    await walk(root, '')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return out
}

async function assertNoTarget(paths: ReturnType<typeof resolveGovernorStoragePaths>): Promise<void> {
  assert.equal(existsSync(paths.receiptPath), false, 'no receipt is written')
  assert.equal(existsSync(paths.recordsDir), false, 'no target records are published')
  assert.equal(existsSync(paths.auditPath), false, 'no target audit log is published')
  assert.equal(existsSync(paths.headPath), false, 'no target audit head is published')
  assert.equal(existsSync(paths.failurePath), false, 'no target failure file is published')
}

async function stagingRunDirs(paths: ReturnType<typeof resolveGovernorStoragePaths>): Promise<string[]> {
  try {
    return await readdir(paths.stagingRoot)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

test('MG1: default source migrates byte-for-byte, writes a complete receipt, opens cleanly, and reruns as no-op', async () => {
  const root = await tempRoot('governor-mg1-')
  try {
    const config = configFor(root)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(root, config)
    await writeDeclaration(config, declarationDefault())
    const sourceBefore = await snapshotFiles(paths.dataDir)
    const auditBefore = await snapshotFiles(paths.operatorDataDir)

    const result = await migrateGovernorState({ config, clock })
    assert.equal(result.status, 'migrated')
    assert.equal(result.wrote, true)
    assert.equal(result.receiptPath, paths.receiptPath)
    const receipt = result.receipt
    assert.equal(receipt.markerVersion, 'gate1-migration-receipt-v1')
    assert.equal(receipt.status, 'complete')
    assert.equal(receipt.baselineCommit, GATE1_MIGRATION_BASELINE)
    assert.equal(receipt.counts.charter, 1)
    assert.equal(receipt.counts['governor-proposal'], 1)
    assert.equal(receipt.counts.policy, 1)
    assert.equal(receipt.records.length, 3)
    assert.equal(receipt.sourceAudit.state, 'present')
    assert.equal(receipt.sourceAudit.entryCount, 2)
    assert.equal(receipt.sourceAudit.headSequence, 2)
    assert.equal(receipt.sourceAudit.headHash, new GovernorAuditLog(paths.defaultSourceAuditPath, clock).inspect().entries.at(-1)?.hash)
    assert.equal(receipt.targetAudit.logSha256, receipt.sourceAudit.logSha256)
    assert.equal(receipt.targetAudit.failureSha256, receipt.sourceAudit.failureSha256)
    assert.equal(receipt.sourceQuiescence.mode, 'stopped-writer')
    assert.equal(receipt.auditConfig.sourceKind, 'default')
    assert.equal(receipt.auditConfig.declaredSourcePath, null)
    assert.equal(receipt.auditConfig.resolvedSourcePath, paths.defaultSourceAuditPath)
    assert.equal(receipt.readOnlyVerification.source.valid, true)
    assert.equal(receipt.readOnlyVerification.staged.valid, true)
    assert.equal(typeof receipt.sourceManifestSha256, 'string')

    // Target bytes are identical to the source bytes.
    const sourceRecordBytes = await readFile(join(paths.sourceRecordsRoot, 'charter', 'charter-head.json'))
    const targetRecordBytes = await readFile(join(paths.recordsDir, 'governor', 'charter', 'charter-head.json'))
    assert.deepEqual(targetRecordBytes, sourceRecordBytes)
    assert.deepEqual(await readFile(paths.auditPath), await readFile(paths.defaultSourceAuditPath))
    assert.deepEqual(await readFile(paths.headPath), await readFile(`${paths.defaultSourceAuditPath}.head`))
    assert.deepEqual(
      await readFile(paths.failurePath),
      await readFile(`${paths.defaultSourceAuditPath}.integrity-failures`),
    )
    assert.equal((await stat(paths.failurePath)).mode & 0o777, 0o600)

    // Originals are untouched.
    assert.deepEqual(await snapshotFiles(paths.dataDir), sourceBefore)
    assert.deepEqual(
      await snapshotFiles(paths.operatorDataDir).then((s) =>
        Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('governor-state/'))),
      ),
      Object.fromEntries(Object.entries(auditBefore).filter(([k]) => !k.startsWith('governor-state/'))),
    )

    // Migration state is migrated and storage opens without fail-closed.
    assert.equal(inspectGovernorMigrationState({ config }).state, 'migrated')
    const storage = await openGovernorStorage({ stateDir: paths.stateDir, clock })
    try {
      assert.equal(storage.isFailClosed(), false)
      assert.equal(storage.recoveryReport().auditValid, true)
      assert.equal((await storage.get('charter', 'charter-head'))?.fields.version, 1)
      assert.equal((await storage.auditEntries()).length, 2)
    } finally {
      await storage.close()
    }

    // A second migration run returns already-migrated and writes nothing new.
    const runsBefore = await stagingRunDirs(paths)
    const receiptBefore = await readFile(paths.receiptPath)
    const rerun = await migrateGovernorState({ config, clock })
    assert.equal(rerun.status, 'already-migrated')
    assert.equal(rerun.wrote, false)
    assert.deepEqual(await stagingRunDirs(paths), runsBefore)
    assert.deepEqual(await readFile(paths.receiptPath), receiptBefore)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MG2: external source keeps original path and resolved path distinct in the receipt; target opens cleanly', async () => {
  const root = await tempRoot('governor-mg2-')
  try {
    const config = configFor(root)
    const paths = resolveGovernorStoragePaths(config)
    const externalAudit = join(root, 'legacy-external', 'governor-audit.jsonl')
    await mkdir(join(root, 'legacy-external'), { recursive: true })
    await writeSourceRecord(config.dataDir, 'charter', 'charter-head', { version: 1 })
    await writeAudit(externalAudit, [
      { event: 'proposal-submitted', actor: 'governor-executor', details: { proposalId: 'p1' } },
    ])
    // Config points to the accepted target path; the declaration names the old external source.
    const configured: GovernorMigrationConfig = {
      ...config,
      governor: { auditPath: paths.auditPath },
    }
    await writeDeclaration(configured, {
      schema: 'gate1-migration-input-v1',
      sourceAudit: { kind: 'external', path: externalAudit },
      quiescence: { mode: 'exclusive-snapshot', snapshotId: 'snapshot-2027-01-01' },
    })
    const result = await migrateGovernorState({ config: configured, clock })
    assert.equal(result.status, 'migrated')
    const receipt = result.receipt
    assert.equal(receipt.auditConfig.sourceKind, 'external')
    assert.equal(receipt.auditConfig.declaredSourcePath, externalAudit)
    assert.equal(receipt.auditConfig.resolvedSourcePath, resolve(externalAudit))
    assert.equal(receipt.auditConfig.acceptedTargetPath, paths.auditPath)
    assert.equal(receipt.auditConfig.configuredPathAtMigration, paths.auditPath)
    assert.equal(receipt.sourceQuiescence.mode, 'exclusive-snapshot')
    assert.equal(receipt.sourceAudit.logPath, resolve(externalAudit))
    assert.equal(receipt.targetAudit.logPath, paths.auditPath)
    assert.deepEqual(await readFile(paths.auditPath), await readFile(externalAudit))
    assert.equal(inspectGovernorMigrationState({ config: configured }).state, 'migrated')
    const storage = await openGovernorStorage({ stateDir: paths.stateDir, clock })
    try {
      assert.equal(storage.isFailClosed(), false)
      assert.equal((await storage.auditEntries()).length, 1)
    } finally {
      await storage.close()
    }

    // The original external path stays in the receipt after config points at the target.
    const saved = JSON.parse(await readFile(paths.receiptPath, 'utf8')) as MigrationReceipt
    assert.equal(saved.auditConfig.declaredSourcePath, externalAudit)
    assert.equal(saved.auditConfig.resolvedSourcePath, resolve(externalAudit))

    // A configuration still pointing at an external audit path is refused before copy.
    const stillExternal: GovernorMigrationConfig = {
      ...config,
      governor: { auditPath: externalAudit },
    }
    await rm(paths.receiptPath)
    await rm(paths.recordsDir, { recursive: true, force: true })
    await rm(paths.auditPath, { force: true })
    await rm(paths.headPath, { force: true })
    await assert.rejects(migrateGovernorState({ config: stillExternal, clock }), refuses)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('MG3: declaration, configuration, and source pre-check refusals happen before any target write', async () => {
  const cases: Array<{
    name: string
    setup: (root: string, config: GovernorMigrationConfig, paths: ReturnType<typeof resolveGovernorStoragePaths>) => Promise<void>
    config?: (config: GovernorMigrationConfig, paths: ReturnType<typeof resolveGovernorStoragePaths>) => GovernorMigrationConfig
  }> = [
    {
      name: 'missing declaration',
      setup: async () => undefined,
    },
    {
      name: 'malformed declaration JSON',
      setup: async (_root, config, paths) => {
        await mkdir(paths.stateDir, { recursive: true })
        await writeFile(paths.inputPath, '{ broken', 'utf8')
      },
    },
    {
      name: 'wrong schema',
      setup: async (_root, config) => {
        await writeDeclaration(config, declarationDefault({ schema: 'other-schema' }))
      },
    },
    {
      name: 'missing sourceAudit kind',
      setup: async (_root, config) => {
        await writeDeclaration(config, declarationDefault({ sourceAudit: { path: null } }))
      },
    },
    {
      name: 'unknown declaration field',
      setup: async (_root, config) => {
        await writeDeclaration(config, declarationDefault({ extra: true }))
      },
    },
    {
      name: 'missing quiescence mode',
      setup: async (_root, config) => {
        const value = declarationDefault()
        delete (value as Record<string, unknown>).quiescence
        await writeDeclaration(config, value)
      },
    },
    {
      name: 'external relative path',
      setup: async (_root, config) => {
        await writeDeclaration(config, {
          schema: 'gate1-migration-input-v1',
          sourceAudit: { kind: 'external', path: 'relative/governor-audit.jsonl' },
          quiescence: { mode: 'stopped-writer', stoppedAt: AT.toISOString() },
        })
      },
    },
    {
      name: 'external missing file',
      setup: async (root, config) => {
        await writeDeclaration(config, {
          schema: 'gate1-migration-input-v1',
          sourceAudit: { kind: 'external', path: join(root, 'missing', 'governor-audit.jsonl') },
          quiescence: { mode: 'stopped-writer', stoppedAt: AT.toISOString() },
        })
      },
    },
    {
      name: 'external symlink final path',
      setup: async (root, config) => {
        const realDir = join(root, 'real')
        await mkdir(realDir, { recursive: true })
        const realLog = join(realDir, 'governor-audit.jsonl')
        await writeAudit(realLog, [{ event: 'e', actor: 'a' }])
        const link = join(root, 'link.jsonl')
        await symlink(realLog, link)
        await writeDeclaration(config, {
          schema: 'gate1-migration-input-v1',
          sourceAudit: { kind: 'external', path: link },
          quiescence: { mode: 'stopped-writer', stoppedAt: AT.toISOString() },
        })
      },
    },
    {
      name: 'external inside stateDir',
      setup: async (_root, config, paths) => {
        const inside = join(paths.stateDir, 'external-audit.jsonl')
        await writeAudit(inside, [{ event: 'e', actor: 'a' }])
        await writeDeclaration(config, {
          schema: 'gate1-migration-input-v1',
          sourceAudit: { kind: 'external', path: inside },
          quiescence: { mode: 'stopped-writer', stoppedAt: AT.toISOString() },
        })
      },
    },
    {
      name: 'configured audit path still external',
      setup: async (root, config) => {
        const externalAudit = join(root, 'external', 'governor-audit.jsonl')
        await writeAudit(externalAudit, [{ event: 'e', actor: 'a' }])
        await writeDeclaration(config, declarationDefault())
      },
      config: (config, paths) => ({ ...config, governor: { auditPath: join(config.dataDir, 'other-audit.jsonl') } }),
    },
    {
      name: 'corrupt source audit log',
      setup: async (_root, config, paths) => {
        await writeAudit(paths.defaultSourceAuditPath, [{ event: 'e', actor: 'a', details: { n: 1 } }])
        const log = new GovernorAuditLog(paths.defaultSourceAuditPath, clock)
        const entry = log.inspect().entries[0]!
        entry.details.n = 999
        await writeFile(paths.defaultSourceAuditPath, `${JSON.stringify(entry)}\n`, 'utf8')
        await writeDeclaration(config, declarationDefault())
      },
    },
    {
      name: 'invalid source head',
      setup: async (_root, config, paths) => {
        await writeAudit(paths.defaultSourceAuditPath, [{ event: 'e', actor: 'a' }])
        await writeFile(`${paths.defaultSourceAuditPath}.head`, '{ bad', 'utf8')
        await writeDeclaration(config, declarationDefault())
      },
    },
  ]

  for (const item of cases) {
    const root = await tempRoot('governor-mg3-')
    try {
      const baseConfig = configFor(root)
      const paths = resolveGovernorStoragePaths(baseConfig)
      await item.setup(root, baseConfig, paths)
      const config = item.config === undefined ? baseConfig : item.config(baseConfig, paths)
      const before = await snapshotFiles(root)
      await assert.rejects(migrateGovernorState({ config, clock }), refuses, item.name)
      await assertNoTarget(paths)
      assert.deepEqual(await stagingRunDirs(paths), [], item.name)
      assert.deepEqual(
        await snapshotFiles(root).then((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !k.startsWith('operator/governor-state/')))),
        Object.fromEntries(Object.entries(before).filter(([k]) => !k.startsWith('operator/governor-state/'))),
        item.name,
      )
      if (item.name.includes('source audit') || item.name.includes('source head')) {
        assert.equal(existsSync(`${paths.defaultSourceAuditPath}.integrity-failures`), false, 'no source failure file is written')
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('MG4: default source absent is allowed only when log and head are absent', async () => {
  const root = await tempRoot('governor-mg4-')
  try {
    const config = configFor(root)
    const paths = resolveGovernorStoragePaths(config)
    await writeDeclaration(config, declarationDefault())
    const result = await migrateGovernorState({ config, clock })
    assert.equal(result.status, 'migrated')
    assert.equal(result.receipt.sourceAudit.state, 'absent')
    assert.equal(result.receipt.sourceAudit.logSha256, null)
    assert.equal(result.receipt.sourceAudit.headSha256, null)
    assert.equal(result.receipt.sourceAudit.entryCount, 0)
    assert.equal(result.receipt.sourceAudit.headHash, null)
    assert.equal(result.receipt.records.length, 0)
    assert.equal(existsSync(paths.auditPath), false)
    assert.equal(inspectGovernorMigrationState({ config }).state, 'migrated')
    const storage = await openGovernorStorage({ stateDir: paths.stateDir, clock })
    try {
      assert.equal(storage.isFailClosed(), false)
      assert.equal((await storage.auditEntries()).length, 0)
    } finally {
      await storage.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  // A failure file without a log or head is refused.
  const root2 = await tempRoot('governor-mg4b-')
  try {
    const config = configFor(root2)
    const paths = resolveGovernorStoragePaths(config)
    await mkdir(paths.operatorDataDir, { recursive: true })
    await writeFile(`${paths.defaultSourceAuditPath}.integrity-failures`, '{"at":"x","errors":["e"]}\n', 'utf8')
    await writeDeclaration(config, declarationDefault())
    await assert.rejects(migrateGovernorState({ config, clock }), refuses)
    await assertNoTarget(paths)
  } finally {
    await rm(root2, { recursive: true, force: true })
  }
})

test('MG5: invalid source records refuse before any target write', async () => {
  const cases: Array<{ name: string; setup: (config: GovernorMigrationConfig) => Promise<void> }> = [
    {
      name: 'malformed JSON',
      setup: async (config) => {
        const dir = join(config.dataDir, 'governor', 'charter')
        await mkdir(dir, { recursive: true })
        await writeFile(join(dir, 'charter-head.json'), '{ broken', 'utf8')
      },
    },
    {
      name: 'wrong tenant',
      setup: async (config) => {
        await writeSourceRecord(config.dataDir, 'charter', 'charter-head', { version: 1 }, { tenantId: 'other' })
      },
    },
    {
      name: 'unknown type directory',
      setup: async (config) => {
        await mkdir(join(config.dataDir, 'governor', 'not-a-type'), { recursive: true })
      },
    },
    {
      name: 'unexpected file in root',
      setup: async (config) => {
        await mkdir(join(config.dataDir, 'governor'), { recursive: true })
        await writeFile(join(config.dataDir, 'governor', 'stray.txt'), 'x', 'utf8')
      },
    },
    {
      name: 'path binding mismatch',
      setup: async (config) => {
        const dir = join(config.dataDir, 'governor', 'charter')
        await mkdir(dir, { recursive: true })
        const record = {
          id: 'charter-head',
          type: 'charter',
          tenantId: 'governor',
          fields: {},
          createdAt: AT.toISOString(),
          updatedAt: AT.toISOString(),
        }
        await writeFile(join(dir, 'other-id.json'), JSON.stringify(record), 'utf8')
      },
    },
  ]
  for (const item of cases) {
    const root = await tempRoot('governor-mg5-')
    try {
      const config = configFor(root)
      const paths = resolveGovernorStoragePaths(config)
      await writeAudit(paths.defaultSourceAuditPath, [{ event: 'e', actor: 'a' }])
      await item.setup(config)
      await writeDeclaration(config, declarationDefault())
      await assert.rejects(migrateGovernorState({ config, clock }), refuses, item.name)
      await assertNoTarget(paths)
      assert.deepEqual(await stagingRunDirs(paths), [], item.name)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('MG6: faults during copy, staged verification, publish, and receipt write leave no complete receipt and originals intact', async () => {
  type Phase = 'after-copy' | 'corrupt-staged' | 'before-publish' | 'after-publish' | 'receipt-write'
  for (const phase of ['after-copy', 'corrupt-staged', 'before-publish', 'after-publish', 'receipt-write'] as Phase[]) {
    const root = await tempRoot(`governor-mg6-${phase}-`)
    try {
      const config = configFor(root)
      const paths = resolveGovernorStoragePaths(config)
      await seedSource(root, config)
      await writeDeclaration(config, declarationDefault())
      const sourceBefore = await snapshotFiles(paths.sourceRecordsRoot)
      const auditBefore = await snapshotFiles(paths.operatorDataDir).then((s) =>
        Object.fromEntries(Object.entries(s).filter(([k]) => k !== 'governor-state/gate1-migration.input.json')),
      )
      let runDir = ''
      const fault = (input: MigrationFaultInput): void | Error => {
        runDir = input.stagingRunDir
        if (phase === 'corrupt-staged' && input.stage === 'after-copy') {
          const record = join(input.stagingRunDir, 'records', 'governor', 'charter', 'charter-head.json')
          // This fault mutates a staged file in place, then verification must fail.
          writeFileSync(record, '{"tampered":true}\n')
          return undefined
        }
        if (input.stage === phase) return new Error(`injected ${phase} failure`)
        return undefined
      }
      await assert.rejects(migrateGovernorState({ config, clock, fault }), refuses, phase)
      assert.equal(existsSync(paths.receiptPath), false, `${phase}: no complete receipt`)
      if (phase === 'after-publish' || phase === 'receipt-write') {
        assert.equal(existsSync(paths.recordsDir), true, `${phase}: partial/full target is left in place`)
      } else {
        assert.equal(existsSync(paths.recordsDir), false, `${phase}: no target publish`)
      }
      assert.equal(existsSync(paths.auditPath), phase === 'after-publish' || phase === 'receipt-write')
      // Originals are intact.
      assert.deepEqual(await snapshotFiles(paths.sourceRecordsRoot), sourceBefore, phase)
      const demoKey = Object.keys(auditBefore).find((key) => key.endsWith('governor-audit.jsonl'))!
      assert.equal(sha256Bytes(await readFile(join(paths.operatorDataDir, demoKey))), auditBefore[demoKey]!)
      // Staging is left, not cleaned.
      assert.ok(runDir !== '')
      assert.equal(existsSync(runDir), true, `${phase}: staging is left intact`)

      // Rerun without the fault refuses while staging or partial target data exists.
      await assert.rejects(migrateGovernorState({ config, clock }), refuses, `${phase}: rerun refuses`)
      assert.equal(existsSync(paths.receiptPath), false, `${phase}: rerun writes no receipt`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('MG7: source changes at manifest checkpoints abort before publish; originals change only by the injected writer', async () => {
  for (const stage of ['after-copy', 'after-staged-verify'] as const) {
    const root = await tempRoot(`governor-mg7-${stage}-`)
    try {
      const config = configFor(root)
      const paths = resolveGovernorStoragePaths(config)
      await seedSource(root, config)
      await writeDeclaration(config, declarationDefault())
      const fault = (input: MigrationFaultInput): void | Error => {
        if (input.stage === stage) {
          writeFileSync(join(paths.sourceRecordsRoot, 'charter', 'charter-head.json'), '{"injected":"writer"}\n')
        }
        return undefined
      }
      await assert.rejects(migrateGovernorState({ config, clock, fault }), refuses)
      await assertNoTarget(paths)
      const changed = await readFile(join(paths.sourceRecordsRoot, 'charter', 'charter-head.json'), 'utf8')
      assert.equal(changed, '{"injected":"writer"}\n')
      assert.ok((await stagingRunDirs(paths)).length > 0, 'staging remains')
      await assert.rejects(migrateGovernorState({ config, clock }), refuses, 'rerun refuses')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('MG8: existing target data refuses; a complete receipt with a mismatched target refuses and stays ambiguous', async () => {
  // Target data without a receipt.
  const root = await tempRoot('governor-mg8a-')
  try {
    const config = configFor(root)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(root, config)
    await writeDeclaration(config, declarationDefault())
    await mkdir(join(paths.recordsDir, 'governor', 'charter'), { recursive: true })
    await writeFile(join(paths.recordsDir, 'governor', 'charter', 'existing.json'), '{}', 'utf8')
    const before = await readFile(join(paths.recordsDir, 'governor', 'charter', 'existing.json'))
    await assert.rejects(migrateGovernorState({ config, clock }), refuses)
    assert.deepEqual(await readFile(join(paths.recordsDir, 'governor', 'charter', 'existing.json')), before)
    assert.equal(existsSync(paths.receiptPath), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }

  // Complete receipt with a mismatched target record.
  const root2 = await tempRoot('governor-mg8b-')
  try {
    const config = configFor(root2)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(root2, config)
    await writeDeclaration(config, declarationDefault())
    await migrateGovernorState({ config, clock })
    assert.equal(inspectGovernorMigrationState({ config }).state, 'migrated')
    const recordPath = join(paths.recordsDir, 'governor', 'charter', 'charter-head.json')
    const record = JSON.parse(await readFile(recordPath, 'utf8'))
    record.fields.version = 999
    await writeFile(recordPath, JSON.stringify(record), 'utf8')
    const report = inspectGovernorMigrationState({ config })
    assert.equal(report.state, 'ambiguous')
    assert.ok(report.reasons.some((reason) => reason.includes('does not match the receipt')))
    await assert.rejects(migrateGovernorState({ config, clock }), refuses)
    assert.equal(inspectGovernorMigrationState({ config }).state, 'ambiguous')
  } finally {
    await rm(root2, { recursive: true, force: true })
  }

  // A later governed write keeps the target valid: new records and audit appends are accepted.
  const root3 = await tempRoot('governor-mg8c-')
  try {
    const config = configFor(root3)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(root3, config)
    await writeDeclaration(config, declarationDefault())
    await migrateGovernorState({ config, clock })
    const storage = await openGovernorStorage({ stateDir: paths.stateDir, clock })
    try {
      await storage.performOperation({
        attemptId: 'attempt-after-migration',
        actor: 'tester',
        writes: [{ type: 'governor-proposal', id: 'proposal-new', fields: { status: 'PROPOSED' } }],
        businessEvent: { event: 'proposal-submitted', details: { proposalId: 'proposal-new' } },
      })
    } finally {
      await storage.close()
    }
    assert.equal(inspectGovernorMigrationState({ config }).state, 'migrated')
  } finally {
    await rm(root3, { recursive: true, force: true })
  }
})

test('MG9: startup classification distinguishes fresh, unmigrated, staging, in-progress, migrated, and mismatched states', async () => {
  // Fresh.
  const freshRoot = await tempRoot('governor-mg9-fresh-')
  try {
    const config = configFor(freshRoot)
    assert.equal(inspectGovernorMigrationState({ config }).state, 'fresh')
  } finally {
    await rm(freshRoot, { recursive: true, force: true })
  }

  // Unmigrated: source exists, no target data.
  const unmigratedRoot = await tempRoot('governor-mg9-unmigrated-')
  try {
    const config = configFor(unmigratedRoot)
    await seedSource(unmigratedRoot, config)
    const report = inspectGovernorMigrationState({ config })
    assert.equal(report.state, 'unmigrated')
  } finally {
    await rm(unmigratedRoot, { recursive: true, force: true })
  }

  // Staging present without receipt.
  const stagingRoot = await tempRoot('governor-mg9-staging-')
  try {
    const config = configFor(stagingRoot)
    const paths = resolveGovernorStoragePaths(config)
    await mkdir(join(paths.stagingRoot, 'run-1'), { recursive: true })
    assert.equal(inspectGovernorMigrationState({ config }).state, 'ambiguous')
  } finally {
    await rm(stagingRoot, { recursive: true, force: true })
  }

  // In-progress receipt.
  const inProgressRoot = await tempRoot('governor-mg9-inprogress-')
  try {
    const config = configFor(inProgressRoot)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(inProgressRoot, config)
    await writeDeclaration(config, declarationDefault())
    await migrateGovernorState({ config, clock })
    const receipt = JSON.parse(await readFile(paths.receiptPath, 'utf8'))
    receipt.status = 'in-progress'
    await writeFile(paths.receiptPath, JSON.stringify(receipt), 'utf8')
    assert.equal(inspectGovernorMigrationState({ config }).state, 'ambiguous')
  } finally {
    await rm(inProgressRoot, { recursive: true, force: true })
  }

  // Both original source and validated target stay intact; target is authoritative.
  const bothRoot = await tempRoot('governor-mg9-both-')
  try {
    const config = configFor(bothRoot)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(bothRoot, config)
    await writeDeclaration(config, declarationDefault())
    await migrateGovernorState({ config, clock })
    const sourceBefore = await snapshotFiles(paths.sourceRecordsRoot)
    const report = inspectGovernorMigrationState({ config })
    assert.equal(report.state, 'migrated')
    assert.deepEqual(await snapshotFiles(paths.sourceRecordsRoot), sourceBefore)
  } finally {
    await rm(bothRoot, { recursive: true, force: true })
  }
})

test('MG10: a changed declaration after migration refuses and a missing declaration refuses even with a valid receipt', async () => {
  const root = await tempRoot('governor-mg10-')
  try {
    const config = configFor(root)
    const paths = resolveGovernorStoragePaths(config)
    await seedSource(root, config)
    await writeDeclaration(config, declarationDefault())
    await migrateGovernorState({ config, clock })
    await writeDeclaration(config, {
      schema: 'gate1-migration-input-v1',
      sourceAudit: { kind: 'default', path: null },
      quiescence: { mode: 'stopped-writer', stoppedAt: '2027-01-02T00:00:00.000Z' },
    })
    await assert.rejects(migrateGovernorState({ config, clock }), refuses)
    await rm(paths.inputPath)
    await assert.rejects(migrateGovernorState({ config, clock }), refuses)
    // Startup classification only reads the receipt and target, not the input file.
    assert.equal(inspectGovernorMigrationState({ config }).state, 'migrated')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

