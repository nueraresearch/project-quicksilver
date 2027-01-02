/**
 * Gate 1 step 5 focused tests: host startup wiring and shutdown.
 *
 * Startup opens the real GovernorStorage only after the Step 3 migration
 * classification passes. Refusals happen before any governor storage open or
 * lock acquisition.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { QuicksilverRefusal } from '../utils/refusal.ts'
import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { createNativeHost } from '../host/server.ts'
import { digestToken } from '../host/config.ts'
import { mintAuthorityAssertion } from '../host/authority-assertion.ts'
import { GovernorAuditLog } from './audit.ts'
import { JUSTIFICATION, charterInput } from './fixtures.ts'
import {
  inspectGovernorMigrationState,
  migrateGovernorState,
  resolveGovernorStoragePaths,
} from './migration.ts'
import { openGovernorStorage } from './storage.ts'
import { GOVERNOR_PRINCIPALS, GOVERNOR_TENANT_ID } from './types.ts'

const AT = new Date('2027-01-01T12:00:00.000Z')
const ROLE_ASSIGNMENTS = [
  { principalId: GOVERNOR_PRINCIPALS.authority, role: 'authority' },
  { principalId: GOVERNOR_PRINCIPALS.executor, role: 'executor' },
  { principalId: GOVERNOR_PRINCIPALS.verifier, role: 'verifier' },
]
const EXECUTOR_TOKEN = `step5-executor-${'e'.repeat(24)}`
const VERIFIER_TOKEN = `step5-verifier-${'v'.repeat(24)}`
const OTHER_TOKEN = `step5-other-${'o'.repeat(24)}`
const ASSERTION_KEY = `step5-host-assertion-key-${'k'.repeat(32)}`
const REPLAY_HMAC_KEY = `step5-replay-hmac-key-${'r'.repeat(40)}`
const AUTHORITY_KEY_ID = 'step5-authority-key-1'
const AUTHORITY_PAIR = generateKeyPairSync('ed25519')
const AUTHORITY_PRIVATE_KEY = AUTHORITY_PAIR.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const AUTHORITY_PUBLIC_KEY = AUTHORITY_PAIR.publicKey.export({ type: 'spki', format: 'pem' }).toString()

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function hostConfig(dataDir: string, operatorDataDir?: string) {
  return {
    dataDir,
    ...(operatorDataDir === undefined ? {} : { operatorDataDir }),
    tokens: [
      {
        digest: digestToken(EXECUTOR_TOKEN),
        tenantId: GOVERNOR_TENANT_ID,
        principalId: GOVERNOR_PRINCIPALS.executor,
        governorRole: 'executor',
      },
      {
        digest: digestToken(VERIFIER_TOKEN),
        tenantId: GOVERNOR_TENANT_ID,
        principalId: GOVERNOR_PRINCIPALS.verifier,
        governorRole: 'verifier',
      },
      { digest: digestToken(OTHER_TOKEN), tenantId: 'default', principalId: 'entity-ordinary', human: true },
    ],
    assertionKey: ASSERTION_KEY,
    governor: {
      roleAssignments: ROLE_ASSIGNMENTS,
      authorityAssertionKeys: [{ keyId: AUTHORITY_KEY_ID, publicKey: AUTHORITY_PUBLIC_KEY, status: 'active' }],
      replayKeyId: 'step5-replay-key-1',
      replayHmacKey: REPLAY_HMAC_KEY,
    },
  }
}

async function tempRoot(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix))
}

async function writeSourceRecord(dataDir: string, type: string, id: string, fields: Record<string, unknown>): Promise<void> {
  const dir = join(dataDir, 'governor', type)
  await mkdir(dir, { recursive: true })
  const record = {
    id,
    type,
    tenantId: GOVERNOR_TENANT_ID,
    fields,
    createdAt: AT.toISOString(),
    updatedAt: AT.toISOString(),
    recordRev: 1,
  }
  await writeFile(join(dir, `${id}.json`), `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

function migrationConfigFor(config: { dataDir: string; operatorDataDir?: string }) {
  return {
    dataDir: config.dataDir,
    ...(config.operatorDataDir === undefined ? {} : { operatorDataDir: config.operatorDataDir }),
  }
}

async function writeDeclaration(config: { dataDir: string; operatorDataDir?: string }): Promise<void> {
  const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
  await mkdir(paths.stateDir, { recursive: true })
  await writeFile(
    paths.inputPath,
    `${JSON.stringify({
      schema: 'gate1-migration-input-v1',
      sourceAudit: { kind: 'default', path: null },
      quiescence: { mode: 'stopped-writer', stoppedAt: AT.toISOString() },
    }, null, 2)}\n`,
    'utf8',
  )
}

async function migrateEmpty(config: { dataDir: string; operatorDataDir?: string }): Promise<void> {
  await writeDeclaration(config)
  await migrateGovernorState({ config: migrationConfigFor(config) })
}

async function migrateSeeded(config: { dataDir: string; operatorDataDir?: string }, withAudit = false): Promise<void> {
  await writeSourceRecord(config.dataDir, 'charter', 'charter-head', { version: 1 })
  if (withAudit) {
    const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
    const log = new GovernorAuditLog(paths.defaultSourceAuditPath, () => AT)
    log.append({ event: 'charter-bootstrapped', actor: 'jeremy-bebe', details: { version: 1 } })
    log.append({ event: 'proposal-submitted', actor: 'governor-executor', details: { proposalId: 'proposal-1' } })
  }
  await writeDeclaration(config)
  await migrateGovernorState({ config: migrationConfigFor(config) })
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = join(dir, entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        out[`${relative}/`] = 'dir'
        await walk(full, relative)
      } else {
        out[relative] = readFileSync(full).toString('base64')
      }
    }
  }
  await walk(root, '')
  return out
}

const BOOTSTRAP_BODY = JSON.stringify({
  action: 'bootstrap-charter',
  charter: charterInput(),
  justification: JUSTIFICATION,
})

function authorityAssertion(body: string): string {
  return mintAuthorityAssertion({
    privateKey: AUTHORITY_PRIVATE_KEY,
    keyId: AUTHORITY_KEY_ID,
    tenantId: GOVERNOR_TENANT_ID,
    principalId: GOVERNOR_PRINCIPALS.authority,
    human: true,
    method: 'POST',
    path: '/api/governor/actions',
    body,
  })
}

async function bootstrapThroughHost(url: string): Promise<Response> {
  return fetch(`${url}/api/governor/actions`, {
    method: 'POST',
    headers: { ...bearer(authorityAssertion(BOOTSTRAP_BODY)), 'content-type': 'application/json' },
    body: BOOTSTRAP_BODY,
  })
}

test('S5-1: host starts cleanly against a migrated state and opens real governor storage', async () => {
  const root = await tempRoot('governor-s5-clean-')
  const dataDir = join(root, 'data')
  const operatorDataDir = join(root, 'operator')
  try {
    const config = hostConfig(dataDir, operatorDataDir)
    const migrationConfig = migrationConfigFor(config)
    const paths = resolveGovernorStoragePaths(migrationConfig)
    await migrateEmpty(config)
    assert.equal(inspectGovernorMigrationState({ config: migrationConfig }).state, 'migrated')

    const host = createNativeHost({ config, repository: new TenantRepository(new MemoryStore()) })
    const { url } = await host.listen(0)
    try {
      assert.equal((await fetch(`${url}/healthz`)).status, 200)
      const status = await fetch(`${url}/api/governor/actions`, {
        method: 'POST',
        headers: { ...bearer(VERIFIER_TOKEN), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'status' }),
      })
      assert.equal(status.status, 200)
      const statusBody = (await status.json()) as { result: { charter?: unknown } }
      assert.equal(statusBody.result.charter ?? null, null)
      assert.equal(existsSync(paths.lockPath), true, 'startup holds the governor process lock')
    } finally {
      await host.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S5-2: host startup refuses every bad migration state before opening storage or writing', async () => {
  const cases: Array<{
    name: string
    expected: string
    setup: (config: { dataDir: string; operatorDataDir?: string }) => Promise<void>
  }> = [
    {
      name: 'fresh (no receipt)',
      expected: 'migration state is fresh',
      setup: async () => undefined,
    },
    {
      name: 'unmigrated',
      expected: 'migration state is unmigrated',
      setup: async (config) => {
        await writeSourceRecord(config.dataDir, 'charter', 'charter-head', { version: 1 })
      },
    },
    {
      name: 'in progress',
      expected: 'migration state is ambiguous',
      setup: async (config) => {
        await migrateEmpty(config)
        const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
        const receipt = JSON.parse(await readFile(paths.receiptPath, 'utf8')) as Record<string, unknown>
        receipt.status = 'in-progress'
        await writeFile(paths.receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8')
      },
    },
    {
      name: 'mismatched target',
      expected: 'does not match the receipt',
      setup: async (config) => {
        await migrateSeeded(config)
        const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
        const recordPath = join(paths.recordsDir, 'governor', 'charter', 'charter-head.json')
        const record = JSON.parse(await readFile(recordPath, 'utf8')) as { fields: { version: number } }
        record.fields.version = 999
        await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
      },
    },
    {
      name: 'invalid audit',
      expected: 'Target audit verification failed',
      setup: async (config) => {
        await migrateSeeded(config, true)
        const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
        await writeFile(paths.auditPath, '{"broken":true}\n', 'utf8')
      },
    },
  ]

  for (const item of cases) {
    const root = await tempRoot('governor-s5-bad-')
    try {
      const dataDir = join(root, 'data')
      const operatorDataDir = join(root, 'operator')
      const config = hostConfig(dataDir, operatorDataDir)
      const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
      await item.setup(config)
      const before = await snapshotTree(root)
      const host = createNativeHost({ config, repository: new TenantRepository(new MemoryStore()) })
      await assert.rejects(
        () => host.listen(0),
        (error: unknown) =>
          error instanceof QuicksilverRefusal &&
          error.code === 'conflict' &&
          error.message.includes(item.expected),
        item.name,
      )
      assert.deepEqual(await snapshotTree(root), before, `${item.name}: startup refusal writes nothing`)
      assert.equal(existsSync(paths.lockPath), false, `${item.name}: no governor lock is acquired`)
      assert.equal(existsSync(paths.recoveryLogPath), false, `${item.name}: no recovery log is opened`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }
})

test('S5-3: the host gateway uses the real narrow storage port instead of the transitional port', async () => {
  const root = await tempRoot('governor-s5-port-')
  const dataDir = join(root, 'data')
  const operatorDataDir = join(root, 'operator')
  try {
    const config = hostConfig(dataDir, operatorDataDir)
    const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
    await migrateEmpty(config)

    const serverSource = readFileSync(new URL('../host/server.ts', import.meta.url), 'utf8')
    assert.doesNotMatch(serverSource, /createTransitionalGovernorOperationPort|transitional-port/)
    assert.match(serverSource, /createGovernorOperationPort\(storage\)/)

    const repository = new TenantRepository(new MemoryStore(), { now: () => AT })
    const host = createNativeHost({ config, repository })
    const { url } = await host.listen(0)
    let bootstrapped: Response
    try {
      bootstrapped = await bootstrapThroughHost(url)
      assert.equal(bootstrapped.status, 200)
      assert.equal(((await bootstrapped.json()) as { result: { version: number } }).result.version, 1)
    } finally {
      await host.close()
    }

    // The charter is in governor storage, not in the generic host repository.
    const charterInMemory = await repository.get(
      { tenantId: GOVERNOR_TENANT_ID, principalId: GOVERNOR_PRINCIPALS.lifecycle },
      'charter',
      'charter-v1',
    )
    assert.equal(charterInMemory, undefined, 'the transitional repository-backed port is not used')
    const recordPath = join(paths.recordsDir, 'governor', 'charter', 'charter-v1.json')
    assert.equal(existsSync(recordPath), true, 'the charter was written under governor-state/records')
    assert.equal(existsSync(paths.recoveryLogPath), true, 'governed storage wrote its recovery log')
    assert.equal(existsSync(paths.auditPath), true, 'governed storage wrote its audit log')
    const persisted = JSON.parse(await readFile(recordPath, 'utf8')) as { fields: { version: number } }
    assert.equal(persisted.fields.version, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S5-4: closing the host closes storage and releases the governor lock', async () => {
  const root = await tempRoot('governor-s5-release-')
  const dataDir = join(root, 'data')
  try {
    const config = hostConfig(dataDir)
    const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
    await migrateEmpty(config)
    const host = createNativeHost({ config, repository: new TenantRepository(new MemoryStore()) })
    await host.listen(0)
    await host.close()

    const reopened = await openGovernorStorage({ stateDir: paths.stateDir })
    try {
      assert.equal(reopened.isFailClosed(), false)
    } finally {
      await reopened.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S5-5: a second host process is refused while the first host holds the governor lock', async () => {
  const root = await tempRoot('governor-s5-lock-')
  const dataDir = join(root, 'data')
  try {
    const config = hostConfig(dataDir)
    await migrateEmpty(config)
    const host = createNativeHost({ config, repository: new TenantRepository(new MemoryStore()) })
    await host.listen(0)
    try {
      const configPath = join(root, 'host.json')
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
      const mainPath = fileURLToPath(new URL('../host/main.ts', import.meta.url))
      const child = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', mainPath], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          QUICKSILVER_NATIVE_CONFIG: configPath,
          QUICKSILVER_NATIVE_PORT: '0',
        },
        encoding: 'utf8',
        timeout: 15_000,
      })
      assert.notEqual(child.status, 0, 'the second host process must refuse to start')
      assert.match(child.stderr, /already locked by another process|Could not start the native host/i)
      assert.equal(child.stdout.includes('listening on'), false, 'the second host must not serve')
    } finally {
      await host.close()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S5-6: shutdown stops new work, lets an in-flight operation finish, then closes storage', async () => {
  const root = await tempRoot('governor-s5-shutdown-')
  const dataDir = join(root, 'data')
  try {
    const config = hostConfig(dataDir)
    await migrateEmpty(config)
    const host = createNativeHost({ config, repository: new TenantRepository(new MemoryStore()) })
    const { url } = await host.listen(0)
    const target = new URL(url)
    const body = JSON.stringify({ action: 'status' })
    const splitAt = Math.floor(body.length / 2)
    let inFlightRequest: ReturnType<typeof httpRequest> | undefined
    let requestStartedResolve: (() => void) | undefined
    const requestStarted = new Promise<void>((resolve) => {
      requestStartedResolve = resolve
    })
    const responsePromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: target.hostname,
          port: Number(target.port),
          path: '/api/governor/actions',
          method: 'POST',
          headers: {
            authorization: `Bearer ${VERIFIER_TOKEN}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            connection: 'close',
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        },
      )
      req.on('error', reject)
      req.write(body.slice(0, splitAt))
      inFlightRequest = req
      requestStartedResolve?.()
    })
    await requestStarted
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))

    let closeSettled = false
    const closing = host.close().then(
      () => {
        closeSettled = true
      },
      (error: unknown) => {
        closeSettled = true
        throw error
      },
    )
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
    assert.equal(closeSettled, false, 'shutdown waits for the in-flight operation')

    // New connections and new listen attempts are refused while closing.
    const newWork = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(500) }).then(
      async (response) => ({ status: response.status, body: await response.text() }),
      () => null,
    )
    if (newWork !== null) {
      assert.equal(newWork.status, 503)
      assert.match(newWork.body, /shutting-down/)
    }
    await assert.rejects(() => host.listen(0), refusesCode('conflict'))

    inFlightRequest?.end(body.slice(splitAt))
    const response = await responsePromise
    assert.equal(response.status, 200, 'the accepted in-flight request finishes before storage closes')
    await closing
    assert.equal(closeSettled, true)
    await assert.rejects(() => fetch(`${url}/healthz`), 'the closed host no longer accepts work')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('S5-7: a failed storage close is reported as a shutdown failure, not a clean close', async () => {
  const root = await tempRoot('governor-s5-close-fail-')
  const dataDir = join(root, 'data')
  try {
    const config = hostConfig(dataDir)
    const paths = resolveGovernorStoragePaths(migrationConfigFor(config))
    await migrateEmpty(config)
    const host = createNativeHost({ config, repository: new TenantRepository(new MemoryStore()) })
    await host.listen(0)
    await unlink(paths.lockPath)
    await assert.rejects(() => host.close(), refusesCode('store-failure'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
