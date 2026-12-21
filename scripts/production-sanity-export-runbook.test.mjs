import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The production Sanity export runbook is a list of shell commands an operator
// pastes by hand. A renamed script, flag or output file can break the runbook
// while every tool test still passes. These tests extract the runbook's shell
// blocks and run them verbatim against the checked-in fixture, temporary local
// files and a local HTTP asset server. Only the two Sanity CLI calls and the
// repository git fetch are replaced with stubs; no Sanity credential or
// production data is used. A change to a command, flag or file name makes this
// test fail.

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const RUNBOOK = path.join(ROOT, 'docs/platform/production-sanity-export-rehearsal-runbook.md')
const FIXTURE = path.join(ROOT, 'scripts/fixtures/legacy-sanity-export.jsonl')
const FIXTURE_ASSETS = {
  'image-legacy-rehearsal-cnc2': Buffer.from('legacy-rehearsal-cnc2-image-bytes'),
  'file-legacy-rehearsal-report': Buffer.from('legacy-rehearsal-report-file-bytes'),
}
const SKIP = process.platform === 'win32' ? 'the runbook blocks require a POSIX shell' : false

const temp = mkdtempSync(path.join(tmpdir(), 'production-runbook-'))
after(() => rmSync(temp, { recursive: true, force: true }))

function shellBlocks(markdown) {
  return [...markdown.matchAll(/```sh\r?\n([\s\S]*?)```/g)].map((match) => match[1])
}

function findBlock(blocks, name, predicate) {
  const matches = blocks.filter(predicate)
  assert.equal(matches.length, 1, `runbook needs exactly one ${name} shell block; found ${matches.length}`)
  return matches[0]
}

function runBlock(name, code, env) {
  const result = spawnSync('bash', ['-c', code], { cwd: ROOT, env, encoding: 'utf8' })
  assert.equal(result.error, undefined, `${name} could not start: ${result.error?.message ?? 'unknown error'}`)
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  assert.equal(result.status, 0, `${name} shell block exited ${result.status}:\n${output}`)
  return { ...result, output }
}

function assertExitLabel(output, label) {
  const match = new RegExp(`^${label}=(\\d+)$`, 'm').exec(output)
  assert.ok(match, `runbook block printed no ${label} line:\n${output}`)
  assert.equal(Number(match[1]), 0, `${label} left a nonzero status:\n${output}`)
}

function writeJsonl(file, records) {
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    )
  }
  return value
}

function recordDigest(record) {
  return createHash('sha256').update(JSON.stringify(canonical(record))).digest('hex')
}

function writeExecutable(file, body) {
  writeFileSync(file, body)
  chmodSync(file, 0o755)
}

const fakeGit = `#!/bin/sh
case "$1" in
  fetch) exit 0 ;;
  rev-parse)
    shift
    for arg in "$@"; do printf '%040d\\n' 0; done
    exit 0
    ;;
  *)
    echo "fake git: unexpected command: $*" >&2
    exit 1
    ;;
esac
`

const fakeNpx = `#!/usr/bin/env node
const { readFileSync } = require('node:fs')
const { spawnSync } = require('node:child_process')
const path = require('node:path')
const args = process.argv.slice(2)

function fail(message) {
  console.error('fake npx: ' + message)
  process.exit(1)
}

function option(name) {
  const index = args.indexOf(name)
  if (index === -1 || args[index + 1] === undefined || args[index + 1].startsWith('--')) {
    fail('missing option ' + name)
  }
  return args[index + 1]
}

function readOnlyToken() {
  if (process.env.SANITY_WRITE_TOKEN !== undefined) fail('SANITY_WRITE_TOKEN must be unset')
  if (process.env.SANITY_AUTH_TOKEN !== process.env.SANITY_READ_TOKEN) {
    fail('SANITY_AUTH_TOKEN must carry the read token')
  }
}

if (args[0] !== 'sanity') fail('expected a sanity command: ' + args.join(' '))

if (args[1] === 'datasets' && args[2] === 'export') {
  readOnlyToken()
  if (args[3] !== process.env.SANITY_DATASET) fail('dataset argument does not match SANITY_DATASET')
  if (option('--project-id') !== process.env.SANITY_PROJECT_ID) fail('project id does not match SANITY_PROJECT_ID')
  if (!args.includes('--raw')) fail('export must request --raw')
  if (!args.includes('--overwrite')) fail('export must request --overwrite')
  const output = args[4]
  if (output === undefined || output.startsWith('--')) fail('export needs an output path')
  const staged = process.env.QS_TEST_EXPORT_DOCUMENTS
  if (!staged) fail('QS_TEST_EXPORT_DOCUMENTS is missing')
  const tar = spawnSync('tar', ['-czf', output, '-C', path.dirname(staged), path.basename(staged)], {
    stdio: 'inherit',
  })
  if (tar.status !== 0) fail('could not create the local export archive')
  process.exit(0)
}

if (args[1] === 'documents' && args[2] === 'query') {
  readOnlyToken()
  if (option('--project-id') !== process.env.SANITY_PROJECT_ID) fail('project id does not match SANITY_PROJECT_ID')
  if (option('--dataset') !== process.env.SANITY_DATASET) fail('dataset does not match SANITY_DATASET')
  if (option('--api-version') !== process.env.SANITY_API_VERSION) fail('api version does not match SANITY_API_VERSION')
  if (!args[3] || !args[3].includes('sanity.imageAsset') || !args[3].includes('sanity.fileAsset')) {
    fail('asset query must select sanity.imageAsset and sanity.fileAsset')
  }
  const documents = process.env.QS_TEST_ASSET_DOCUMENTS
  if (!documents) fail('QS_TEST_ASSET_DOCUMENTS is missing')
  process.stdout.write(readFileSync(documents, 'utf8'))
  process.exit(0)
}

fail('unexpected command: ' + args.join(' '))
`

const serverCode = [
  "const http = require('node:http')",
  'const token = process.env.QS_TEST_ASSET_TOKEN',
  'const files = JSON.parse(process.env.QS_TEST_ASSET_FILES)',
  'const server = http.createServer((request, response) => {',
  "  if (request.headers.authorization !== `Bearer ${token}`) {",
  '    response.writeHead(401)',
  '    response.end()',
  '    return',
  '  }',
  '  const bytes = files[request.url] === undefined ? null : Buffer.from(files[request.url], "base64")',
  '  if (bytes === null) {',
  '    response.writeHead(404)',
  '    response.end()',
  '    return',
  '  }',
  "  response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) })",
  '  response.end(bytes)',
  '})',
  "server.listen(0, '127.0.0.1', () => console.log(server.address().port))",
  "process.on('SIGTERM', () => server.close(() => process.exit(0)))",
].join('\n')

async function startAssetServer(token, files) {
  const child = spawn(process.execPath, ['-e', serverCode], {
    env: {
      ...process.env,
      QS_TEST_ASSET_TOKEN: token,
      QS_TEST_ASSET_FILES: JSON.stringify(
        Object.fromEntries(Object.entries(files).map(([id, bytes]) => [`/${id}`, bytes.toString('base64')])),
      ),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const port = await new Promise((resolve, reject) => {
    let output = ''
    const timer = setTimeout(() => reject(new Error('local asset server did not report a port')), 5000)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      output += chunk
      const match = /^(\d+)\r?\n/.exec(output)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`local asset server exited ${code}: ${output}`))
    })
  })
  return { child, port }
}

async function stopAssetServer(server) {
  if (server.child.exitCode !== null) return
  server.child.kill('SIGTERM')
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      server.child.kill('SIGKILL')
      resolve()
    }, 1000)
    timer.unref()
    server.child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

test(
  'the production export runbook commands run end to end against fixture and local files',
  { skip: SKIP, timeout: 60000 },
  async () => {
    const blocks = shellBlocks(readFileSync(RUNBOOK, 'utf8'))
    assert.equal(blocks.length, 9, 'every runbook shell block must be covered by this test')
    const setupBlock = findBlock(blocks, 'setup', (block) => block.includes('install -d') && block.includes('QS_REHEARSAL_DIR'))
    const exportBlock = findBlock(blocks, 'export and unpack', (block) => block.includes('datasets export') && block.includes('tar -xzf'))
    const filterBlock = findBlock(
      blocks,
      'type filter',
      (block) => block.includes('counts-by-type.json') && block.includes('const keep = new Set(['),
    )
    const rehearsalBlock = findBlock(blocks, 'legacy rehearsal', (block) => block.includes('rehearsal-run1.log'))
    const queryBlock = findBlock(blocks, 'asset query', (block) => block.includes('documents query'))
    const downloadBlock = findBlock(blocks, 'asset download', (block) => block.includes('asset-documents.json') && block.includes('fetch('))
    const manifestBlock = findBlock(blocks, 'asset manifest', (block) => block.includes('native-cms-asset-manifest.mjs'))
    const emptyEvidenceBlock = findBlock(blocks, 'empty tombstone evidence setup', (block) => block.includes('for file in deletions.jsonl'))
    const reconcileBlock = findBlock(blocks, 'tombstone reconcile', (block) => block.includes('native-cms-tombstone-reconcile.mjs'))

    const rehearsalDir = path.join(temp, 'rehearsal')
    const stubDir = path.join(temp, 'bin')
    const stageDir = path.join(temp, 'export-source')
    mkdirSync(stubDir, { recursive: true })
    mkdirSync(stageDir, { recursive: true })
    writeExecutable(path.join(stubDir, 'git'), fakeGit)
    writeExecutable(path.join(stubDir, 'npx'), fakeNpx)
    const stagedFixture = path.join(stageDir, 'data.jsonl')
    copyFileSync(FIXTURE, stagedFixture)

    const readToken = 'local-runbook-read-token'
    const fixtureDocs = readFileSync(FIXTURE, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
    const fixtureAssetDocs = fixtureDocs.filter((doc) => doc._type === 'sanity.imageAsset' || doc._type === 'sanity.fileAsset')
    const assetDocumentsPath = path.join(temp, 'asset-documents-source.json')
    const server = await startAssetServer(readToken, FIXTURE_ASSETS)
    try {
      writeFileSync(
        assetDocumentsPath,
        JSON.stringify(
          fixtureAssetDocs.map((doc) => ({
            ...doc,
            url: `http://127.0.0.1:${server.port}/${doc._id}`,
          })),
        ),
      )

      const env = {
        ...process.env,
        PATH: `${stubDir}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
        QS_REHEARSAL_DIR: rehearsalDir,
        SANITY_PROJECT_ID: 'project-runbook-test',
        SANITY_DATASET: 'production',
        SANITY_API_VERSION: '2024-01-01',
        SANITY_READ_TOKEN: readToken,
        QS_TENANT: 'tenant-rehearsal',
        QS_TEST_EXPORT_DOCUMENTS: stagedFixture,
        QS_TEST_ASSET_DOCUMENTS: assetDocumentsPath,
      }
      delete env.SANITY_WRITE_TOKEN
      delete env.SANITY_AUTH_TOKEN
      delete env.QUICKSILVER_CONTENT_SOURCE

      // 0. Validate the environment, create the private directory layout, and
      // record the commit and Node version through the stubbed git commands.
      runBlock('setup', setupBlock, env)
      assert.equal(existsSync(path.join(rehearsalDir, 'commit-sha.txt')), true)
      assert.equal(existsSync(path.join(rehearsalDir, 'node-version.txt')), true)
      assert.equal(readFileSync(path.join(rehearsalDir, 'commit-sha.txt'), 'utf8').trim().split('\n').length, 2)

      // 1-3. Export through the stubbed Sanity CLI, unpack the archive, filter
      // the supported document types, and keep the raw snapshot copy intact.
      runBlock('export and unpack', exportBlock, env)
      assert.equal(existsSync(path.join(rehearsalDir, 'content/source-raw.tar.gz')), true)
      const rawCopy = path.join(rehearsalDir, 'content/source-raw.jsonl')
      assert.equal(readFileSync(rawCopy, 'utf8'), readFileSync(FIXTURE, 'utf8'))
      assert.equal(existsSync(path.join(rehearsalDir, 'content/sha256.txt')), true)
      assert.equal(existsSync(path.join(rehearsalDir, 'content/line-count.txt')), true)
      runBlock('type filter', filterBlock, env)
      const counts = JSON.parse(readFileSync(path.join(rehearsalDir, 'content/counts-by-type.json'), 'utf8'))
      assert.equal(counts.total, 69)
      assert.equal(counts.kept, 67)
      assert.equal(counts.byType.decision, 3)
      assert.equal(counts.byType.entity, 19)
      assert.equal(counts.byType.contact, 3)
      assert.equal(counts.byType['sanity.imageAsset'], 1)
      assert.equal(counts.byType['sanity.fileAsset'], 1)
      const supported = readFileSync(path.join(rehearsalDir, 'content/content-supported.jsonl'), 'utf8').trim().split('\n')
      assert.equal(supported.length, 67)

      // 4. Run the rehearsal twice through the runbook command. The second run
      // follows the runbook's instruction to use the same root and a new log.
      const firstRehearsal = runBlock('legacy rehearsal run 1', rehearsalBlock, env)
      assertExitLabel(firstRehearsal.output, 'run1_exit')
      const log1Path = path.join(rehearsalDir, 'rehearsal-run1.log')
      const log1 = readFileSync(log1Path, 'utf8')
      assert.match(log1, /^import: 67 writes, 0 already matched, 0 drifted$/m)
      assert.match(
        log1,
        /^production cases: 2 drafts \(2 stored separately, 2 published pairs\), 6 asset references \(0 retained in native fields\), deletion\/restoration evidence on 1 record\(s\) \(1 preserved\)$/m,
      )
      assert.match(log1, /^LEGACY SANITY REHEARSAL OK: 21 domains, 80 records, digest sha256:[0-9a-f]{64}, absent fields: 0\.$/m)
      assert.equal(
        existsSync(path.join(rehearsalDir, 'native-store', env.QS_TENANT, 'decision', 'decision-cnc2-param.json')),
        true,
        'the runbook rehearsal must write under the approved tenant root',
      )

      const replayBlock = rehearsalBlock.replaceAll('rehearsal-run1.log', 'rehearsal-run2.log')
      assert.notEqual(replayBlock, rehearsalBlock, 'the runbook rehearsal block must name rehearsal-run1.log')
      const secondRehearsal = runBlock('legacy rehearsal run 2', replayBlock, env)
      assertExitLabel(secondRehearsal.output, 'run1_exit')
      const log2Path = path.join(rehearsalDir, 'rehearsal-run2.log')
      assert.equal(existsSync(log2Path), true)
      const log2 = readFileSync(log2Path, 'utf8')
      assert.match(log2, /^import: 0 writes, 67 already matched, 0 drifted$/m)
      const reportLines = (text) =>
        text
          .split(/\r?\n/)
          .filter((line) => line.startsWith('source records: ') || line.startsWith('domain ') || line.startsWith('total: ') || line.startsWith('absent fields: '))
      assert.deepEqual(reportLines(log2), reportLines(log1), 'the replay must keep every domain count and digest')

      // 5-6. Query asset documents through the stubbed Sanity CLI, download the
      // binary from the local server with the read token, and check the path.
      runBlock('asset query', queryBlock, env)
      const assetDocuments = JSON.parse(readFileSync(path.join(rehearsalDir, 'assets/asset-documents.json'), 'utf8'))
      assert.equal(assetDocuments.length, 2)
      const download = runBlock('asset download', downloadBlock, env)
      assertExitLabel(download.output, 'download_exit')
      const assetTotalBytes = Object.values(FIXTURE_ASSETS).reduce((sum, bytes) => sum + bytes.length, 0)
      assert.deepEqual(readdirSync(path.join(rehearsalDir, 'assets/binaries')), Object.keys(FIXTURE_ASSETS).sort())
      for (const [assetId, bytes] of Object.entries(FIXTURE_ASSETS)) {
        assert.deepEqual(readFileSync(path.join(rehearsalDir, 'assets/binaries', assetId)), bytes)
      }
      assert.match(
        readFileSync(path.join(rehearsalDir, 'assets/download.log'), 'utf8'),
        new RegExp(`^downloaded 2 asset binaries, ${assetTotalBytes} bytes$`, 'm'),
      )

      // 7. Build and verify the manifest at the documented path.
      const manifest = runBlock('asset manifest', manifestBlock, env)
      assertExitLabel(manifest.output, 'build_exit')
      assertExitLabel(manifest.output, 'verify_exit')
      const manifestPath = path.join(rehearsalDir, 'assets/assets-manifest.json')
      assert.equal(existsSync(manifestPath), true)
      const built = JSON.parse(readFileSync(manifestPath, 'utf8'))
      assert.equal(built.summary.assetCount, 2)
      assert.equal(built.summary.totalBytes, assetTotalBytes)
      assert.deepEqual(built.summary.referenceCounts, { active: 6, tombstoned: 0 })
      assert.deepEqual(built.summary.byTenant, { 'tenant-rehearsal': 2 })
      assert.equal(built.summary.unresolvedTenantCount, 0)
      for (const [assetId, bytes] of Object.entries(FIXTURE_ASSETS)) {
        const entry = built.entries.find((item) => item.sanityAssetId === assetId)
        assert.ok(entry, `manifest has asset ${assetId}`)
        assert.equal(entry.sha256, createHash('sha256').update(bytes).digest('hex'))
        assert.deepEqual(entry.tenantIds, ['tenant-rehearsal'])
      }
      assert.match(readFileSync(path.join(rehearsalDir, 'assets/build.log'), 'utf8'), /^ASSET MANIFEST OK: 2 assets, \d+ bytes, digest sha256:[0-9a-f]{64}\.$/m)
      assert.match(readFileSync(path.join(rehearsalDir, 'assets/verify.log'), 'utf8'), /^ASSET MANIFEST VERIFY OK: 2 assets, digest sha256:[0-9a-f]{64}\.$/m)

      // 8. Seed the tombstone inputs from the checked-in fixture's restored
      // contact and evidence, then let the runbook create only the missing
      // evidence files as empty files and reconcile the restore flow.
      const tombstones = path.join(rehearsalDir, 'tombstones')
      const restored = fixtureDocs.find((doc) => doc._id === 'contact-legacy-rehearsal-restored')
      assert.ok(restored, 'fixture has the restored contact')
      const deletion = restored.deletionEvidence
      const restoration = restored.restorationEvidence
      assert.ok(deletion && restoration, 'fixture has deletion and restoration evidence')
      assert.equal(restored.tenantId, env.QS_TENANT)

      const baseline = structuredClone(restored)
      baseline._rev = deletion.preDeleteRev
      baseline._updatedAt = deletion.deletedAt
      delete baseline.deletedAt
      delete baseline.deletedBy
      delete baseline.deletionEvidence
      delete baseline.restoredAt
      delete baseline.restoredBy
      delete baseline.restorationEvidence
      assert.equal(recordDigest(baseline), deletion.preDeleteDigest)
      assert.equal(
        deletion.tombstoneDigest,
        recordDigest({
          documentId: deletion.documentId,
          tenantId: deletion.tenantId,
          preDeleteDigest: deletion.preDeleteDigest,
          deletedAt: deletion.deletedAt,
          deletedBy: deletion.deletedBy,
          reason: deletion.reason,
          source: deletion.source,
        }),
      )

      const currentDigest = recordDigest(restored)
      const deletedEvent = {
        tombstoneId: 'tombstone-legacy-rehearsal-contact-restored-deleted',
        tenantId: deletion.tenantId,
        documentId: deletion.documentId,
        documentType: deletion.documentType,
        state: 'deleted',
        deletedAt: deletion.deletedAt,
        deletedBy: deletion.deletedBy,
        deletionReason: deletion.reason,
        deletionSource: deletion.source,
        preDeleteRev: deletion.preDeleteRev,
        preDeleteDigest: deletion.preDeleteDigest,
        tombstoneDigest: deletion.tombstoneDigest,
        previousEventDigest: null,
      }
      const restoredEvent = {
        ...deletedEvent,
        tombstoneId: 'tombstone-legacy-rehearsal-contact-restored-restored',
        state: 'restored',
        tombstoneDigest: recordDigest({
          documentId: deletion.documentId,
          tenantId: deletion.tenantId,
          previousEventDigest: deletion.tombstoneDigest,
          approvalId: restoration.approvalId,
          restoredAt: restoration.restoredAt,
          restoredBy: restoration.restoredBy,
        }),
        previousEventDigest: deletion.tombstoneDigest,
        restoredAt: restoration.restoredAt,
        restoredBy: restoration.restoredBy,
        approvalId: restoration.approvalId,
      }
      const correlationId = `correlation-${restored._id}`
      const auditBase = {
        tenantId: deletion.tenantId,
        documentId: deletion.documentId,
        documentType: deletion.documentType,
        actorKind: 'human',
        correlationId,
      }
      const audit = [
        {
          ...auditBase,
          eventId: 'audit-legacy-rehearsal-contact-restored-delete',
          event: 'content.delete.applied',
          occurredAt: deletion.deletedAt,
          actor: deletion.deletedBy,
          beforeDigest: deletion.preDeleteDigest,
          afterDigest: deletion.tombstoneDigest,
          tombstoneId: deletedEvent.tombstoneId,
          tombstoneDigest: deletion.tombstoneDigest,
        },
        {
          ...auditBase,
          eventId: 'audit-legacy-rehearsal-contact-restored-request',
          event: restoration.requestEvent,
          occurredAt: restoration.requestedAt,
          actor: restoration.restoredBy,
          beforeDigest: deletion.tombstoneDigest,
          afterDigest: currentDigest,
          approvalId: restoration.approvalId,
        },
        {
          ...auditBase,
          eventId: 'audit-legacy-rehearsal-contact-restored-applied',
          event: restoration.appliedEvent,
          occurredAt: restoration.restoredAt,
          actor: restoration.restoredBy,
          beforeDigest: deletion.tombstoneDigest,
          afterDigest: currentDigest,
          approvalId: restoration.approvalId,
        },
      ]
      const seededEvidence = {
        'deletions.jsonl': [deletion],
        'native-tombstones.jsonl': [deletedEvent, restoredEvent],
        'audit.jsonl': audit,
      }
      writeJsonl(path.join(tombstones, 'baseline.jsonl'), [baseline])
      writeJsonl(path.join(tombstones, 'current.jsonl'), [restored])
      for (const [name, records] of Object.entries(seededEvidence)) {
        writeJsonl(path.join(tombstones, name), records)
      }
      const scope = {
        projectId: env.SANITY_PROJECT_ID,
        dataset: env.SANITY_DATASET,
        draftPolicy: 'include',
        scopeTypes: [restored._type],
        exportStartedAt: '2026-05-01T00:00:00.000Z',
      }
      writeFileSync(path.join(tombstones, 'baseline-scope.json'), JSON.stringify(scope, null, 2))
      writeFileSync(path.join(tombstones, 'current-scope.json'), JSON.stringify(scope, null, 2))

      runBlock('empty tombstone evidence setup', emptyEvidenceBlock, env)
      for (const [name, records] of Object.entries(seededEvidence)) {
        const file = path.join(tombstones, name)
        assert.equal(existsSync(file), true, `the runbook must keep ${name}`)
        assert.equal(
          readFileSync(file, 'utf8'),
          records.map((record) => JSON.stringify(record)).join('\n') + '\n',
          `the runbook must keep seeded ${name}`,
        )
      }
      const creationsFile = path.join(tombstones, 'creations.jsonl')
      assert.equal(existsSync(creationsFile), true, 'the runbook must create creations.jsonl')
      assert.equal(statSync(creationsFile).size, 0, 'the runbook must create creations.jsonl empty')

      const reconcile = runBlock('tombstone reconcile', reconcileBlock, env)
      assertExitLabel(reconcile.output, 'reconcile_exit')
      const reconciled = JSON.parse(readFileSync(path.join(tombstones, 'reconcile.json'), 'utf8'))
      assert.equal(reconciled.ok, true)
      assert.equal(reconciled.blockerTotal, 0)
      assert.equal(reconciled.baselineCount, 1)
      assert.equal(reconciled.currentCount, 1)
      assert.equal(reconciled.counts.restored, 1)
      assert.equal(reconciled.counts.active, 0)
      assert.equal(reconciled.counts.deleted, 0)
      assert.equal(reconciled.deletions.eligible, 1)
      assert.equal(reconciled.tombstoneEvents, 2)
      assert.equal(reconciled.tombstoneGroups, 1)
      assert.deepEqual(reconciled.latestTombstones, { deleted: 0, restored: 1 })
    } finally {
      await stopAssetServer(server)
    }
  },
)
