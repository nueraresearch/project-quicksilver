import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

// The legacy rehearsal, asset manifest and tombstone reconciliation meet at the
// exported content records, tenant ids and digests. Each tool has its own tests;
// these cases run all three against one synthetic corpus and also feed the
// checked-in fixture's deletion and restoration evidence through the tombstone
// reconciler. No Sanity export, credential or network is used.

const FIXTURE = path.resolve('scripts/fixtures/legacy-sanity-export.jsonl')
const LEGACY = path.resolve('scripts/native-legacy-migration-rehearsal.ts')
const ASSETS = path.resolve('scripts/native-cms-asset-manifest.mjs')
const TOMBSTONES = path.resolve('scripts/native-cms-tombstone-reconcile.mjs')

const TENANT = 'tenant-handoff'
const OTHER_TENANT = 'tenant-other'
const ASSET_ID = 'image-handoff'
const ASSET_BYTES = Buffer.from('handoff-asset-fixture-bytes')

const temp = mkdtempSync(path.join(tmpdir(), 'native-rehearsal-handoffs-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0

function cleanEnv() {
  const env = { ...process.env, NODE_TEST_CONTEXT: '1' }
  delete env.QUICKSILVER_CONTENT_SOURCE
  return env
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

const digest = (record) => createHash('sha256').update(JSON.stringify(canonical(record))).digest('hex')

function runNode(args) {
  return spawnSync(process.execPath, args, { encoding: 'utf8', env: cleanEnv() })
}

function runLegacy(root, source) {
  return runNode([
    '--experimental-strip-types',
    '--no-warnings',
    LEGACY,
    '--root',
    root,
    '--source',
    source,
    '--tenant',
    TENANT,
  ])
}

function runManifest(mode, args) {
  return runNode([ASSETS, mode, ...args])
}

function runReconcile(args) {
  return runNode([TOMBSTONES, 'reconcile', ...args])
}

function writeJsonl(file, records) {
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

function createHandoffFixture() {
  const dir = path.join(temp, `case-${++counter}`)
  mkdirSync(dir, { recursive: true })
  const binaries = path.join(dir, 'binaries')
  mkdirSync(binaries, { recursive: true })

  const active = {
    _id: 'entity-handoff-active',
    _type: 'entity',
    tenantId: TENANT,
    name: 'Active handoff entity',
    entityType: 'human',
    image: { _type: 'reference', _ref: ASSET_ID },
  }
  const deleted = {
    _id: 'entity-handoff-deleted',
    _type: 'entity',
    tenantId: TENANT,
    name: 'Deleted handoff entity',
    entityType: 'human',
    image: { _type: 'reference', _ref: ASSET_ID },
  }
  const created = {
    _id: 'entity-handoff-created',
    _type: 'entity',
    tenantId: TENANT,
    name: 'Created handoff entity',
    entityType: 'human',
    image: { _type: 'reference', _ref: ASSET_ID },
  }

  const deletedAt = '2026-12-03T00:00:00.000Z'
  const evidenceFields = {
    documentId: deleted._id,
    tenantId: TENANT,
    preDeleteDigest: digest(deleted),
    deletedAt,
    deletedBy: 'operator-handoff',
    reason: 'owner requested',
    source: 'sanity-history',
  }
  const tombstoneDigest = digest(evidenceFields)
  const deletion = {
    deletionId: 'delete-handoff',
    documentId: deleted._id,
    documentType: 'entity',
    tenantId: TENANT,
    deletedAt,
    deletedBy: evidenceFields.deletedBy,
    source: evidenceFields.source,
    preDeleteRev: 'rev-1',
    preDeleteDigest: evidenceFields.preDeleteDigest,
    tombstoneDigest,
    reason: evidenceFields.reason,
    evidenceRef: 'sanity-history:handoff',
    recordedAt: '2026-12-03T00:01:00.000Z',
    recordedBy: 'operator-handoff',
  }
  const tombstone = {
    tombstoneId: 'tombstone-handoff',
    tenantId: TENANT,
    documentId: deleted._id,
    documentType: 'entity',
    state: 'deleted',
    deletedAt,
    deletedBy: deletion.deletedBy,
    deletionReason: deletion.reason,
    deletionSource: deletion.source,
    preDeleteRev: deletion.preDeleteRev,
    preDeleteDigest: deletion.preDeleteDigest,
    tombstoneDigest,
    previousEventDigest: null,
  }
  const creation = {
    creationId: 'create-handoff',
    documentId: created._id,
    documentType: 'entity',
    tenantId: TENANT,
    createdAt: '2026-12-02T00:00:00.000Z',
    initialDigest: digest(created),
    source: 'sanity-history',
  }
  const scope = {
    projectId: 'project-handoff',
    dataset: 'production',
    draftPolicy: 'published',
    scopeTypes: ['entity'],
    exportStartedAt: '2026-12-01T00:00:00.000Z',
  }

  const paths = {
    dir,
    baseline: path.join(dir, 'baseline.jsonl'),
    current: path.join(dir, 'current.jsonl'),
    deletions: path.join(dir, 'deletions.jsonl'),
    tombstones: path.join(dir, 'native-tombstones.jsonl'),
    creations: path.join(dir, 'creations.jsonl'),
    audit: path.join(dir, 'audit.jsonl'),
    scope: path.join(dir, 'baseline-scope.json'),
    currentScope: path.join(dir, 'current-scope.json'),
    assetDocuments: path.join(dir, 'asset-documents.json'),
    binaries,
    manifest: path.join(dir, 'assets-manifest.json'),
    legacyRoot: path.join(dir, 'native-store'),
  }

  writeJsonl(paths.baseline, [active, deleted])
  writeJsonl(paths.current, [active, created])
  writeJsonl(paths.deletions, [deletion])
  writeJsonl(paths.tombstones, [tombstone])
  writeJsonl(paths.creations, [creation])
  writeFileSync(paths.audit, '')
  writeJson(paths.scope, scope)
  writeJson(paths.currentScope, scope)
  writeJson(paths.assetDocuments, [
    {
      _id: ASSET_ID,
      _type: 'sanity.imageAsset',
      mimeType: 'image/png',
      originalFilename: 'handoff.png',
      size: ASSET_BYTES.length,
      sha256: createHash('sha256').update(ASSET_BYTES).digest('hex'),
      url: 'https://example.test/image-handoff.png',
    },
  ])
  writeFileSync(path.join(binaries, ASSET_ID), ASSET_BYTES)

  return { paths, active, deleted, created, deletion, tombstone, creation }
}

test('legacy rehearsal, asset manifest and tombstone reconciliation share one synthetic export cleanly', () => {
  const fixture = createHandoffFixture()
  const { paths } = fixture

  // 1. Legacy rehearsal imports the current synthetic content snapshot into the
  // native stores under the same tenant the other tools use.
  const legacy = runLegacy(paths.legacyRoot, paths.current)
  const legacyOutput = `${legacy.stdout}${legacy.stderr}`
  assert.equal(legacy.status, 0, legacyOutput)
  assert.match(legacyOutput, /^source records: 2 documents in 21 domains$/m)
  assert.match(legacyOutput, /^import: 2 writes, 0 already matched, 0 drifted$/m)
  assert.match(legacyOutput, /^domain entities: legacy 2, native 2, digest sha256:[0-9a-f]{64} = legacy sha256:[0-9a-f]{64}$/m)
  assert.match(
    legacyOutput,
    /^LEGACY SANITY REHEARSAL OK: 21 domains, 2 records, digest sha256:[0-9a-f]{64}, absent fields: 0\.$/m,
  )
  const stored = JSON.parse(readFileSync(path.join(paths.legacyRoot, TENANT, 'entity', 'entity-handoff-active.json'), 'utf8'))
  assert.equal(stored.fields.name, fixture.active.name)
  assert.equal(stored.fields.image, undefined, 'the asset reference stays in the export, not the native entity fields')

  // 2. The asset manifest reads the same current snapshot and proves both active
  // records resolve to the one asset and tenant.
  const build = runManifest('build', [
    '--assets',
    paths.assetDocuments,
    '--content',
    paths.current,
    '--binaries',
    paths.binaries,
    '--out',
    paths.manifest,
  ])
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`)
  assert.match(build.stdout, /^ASSET MANIFEST OK: 1 assets, \d+ bytes, digest sha256:[0-9a-f]{64}\.$/m)
  const verify = runManifest('verify', [
    '--manifest',
    paths.manifest,
    '--binaries',
    paths.binaries,
    '--content',
    paths.current,
  ])
  assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr}`)
  assert.match(verify.stdout, /^ASSET MANIFEST VERIFY OK: 1 assets, digest sha256:[0-9a-f]{64}\.$/m)
  const manifest = JSON.parse(readFileSync(paths.manifest, 'utf8'))
  assert.equal(manifest.summary.assetCount, 1)
  assert.deepEqual(manifest.summary.referenceCounts, { active: 2, tombstoned: 0 })
  assert.deepEqual(manifest.summary.byTenant, { [TENANT]: 1 }, 'one asset is owned by one tenant across two references')
  assert.equal(manifest.summary.unresolvedTenantCount, 0)
  assert.equal(manifest.summary.unresolvedCount, 0)
  assert.deepEqual(manifest.entries[0].tenantIds, [TENANT])
  assert.deepEqual(manifest.entries[0].referenceCount, { active: 2, tombstoned: 0 })

  // 3. Tombstone reconciliation compares the baseline and current snapshots from
  // the same corpus and proves the deleted and created records have evidence.
  const reconcile = runReconcile([
    '--baseline',
    paths.baseline,
    '--current',
    paths.current,
    '--deletions',
    paths.deletions,
    '--tombstones',
    paths.tombstones,
    '--creations',
    paths.creations,
    '--audit',
    paths.audit,
    '--scope',
    paths.scope,
    '--current-scope',
    paths.currentScope,
    '--json',
  ])
  assert.equal(reconcile.status, 0, `${reconcile.stdout}${reconcile.stderr}`)
  const result = JSON.parse(reconcile.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.blockerTotal, 0)
  assert.equal(result.baselineCount, 2)
  assert.equal(result.currentCount, 2)
  assert.equal(result.counts.active, 1)
  assert.equal(result.counts.created, 1)
  assert.equal(result.counts.deleted, 1)
  assert.equal(result.latestTombstones.deleted, 1)
  assert.equal(result.deletions.eligible, 1)
  assert.equal(result.creationCount, 1)
})

test('the checked-in fixture deletion and restoration evidence reconciles through the tombstone CLI', () => {
  const docs = readFileSync(FIXTURE, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const restored = docs.find((doc) => doc._id === 'contact-legacy-rehearsal-restored')
  assert.ok(restored, 'fixture has the restored contact')
  const deletion = restored.deletionEvidence
  const restoration = restored.restorationEvidence
  assert.ok(deletion && restoration, 'fixture has deletion and restoration evidence')

  // Rebuild the pre-delete revision with the same fields the fixture used, and
  // prove the fixture digests and tombstone evidence agree before reconciling.
  const baseline = structuredClone(restored)
  baseline._rev = deletion.preDeleteRev
  baseline._updatedAt = deletion.deletedAt
  delete baseline.deletedAt
  delete baseline.deletedBy
  delete baseline.deletionEvidence
  delete baseline.restoredAt
  delete baseline.restoredBy
  delete baseline.restorationEvidence
  assert.equal(digest(baseline), deletion.preDeleteDigest, 'fixture preDeleteDigest matches the pre-delete record')
  assert.equal(
    deletion.tombstoneDigest,
    digest({
      documentId: deletion.documentId,
      tenantId: deletion.tenantId,
      preDeleteDigest: deletion.preDeleteDigest,
      deletedAt: deletion.deletedAt,
      deletedBy: deletion.deletedBy,
      reason: deletion.reason,
      source: deletion.source,
    }),
    'fixture tombstoneDigest matches its canonical evidence fields',
  )

  const current = restored
  const currentDigest = digest(current)
  const dir = path.join(temp, `checked-in-restored-${++counter}`)
  mkdirSync(dir, { recursive: true })
  const paths = {
    baseline: path.join(dir, 'baseline.jsonl'),
    current: path.join(dir, 'current.jsonl'),
    deletions: path.join(dir, 'deletions.jsonl'),
    tombstones: path.join(dir, 'native-tombstones.jsonl'),
    creations: path.join(dir, 'creations.jsonl'),
    audit: path.join(dir, 'audit.jsonl'),
    scope: path.join(dir, 'baseline-scope.json'),
    currentScope: path.join(dir, 'current-scope.json'),
  }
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
    tombstoneDigest: digest({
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
  const scope = {
    projectId: 'project-legacy-rehearsal',
    dataset: 'production',
    draftPolicy: 'include',
    scopeTypes: [restored._type],
    exportStartedAt: '2026-05-01T00:00:00.000Z',
  }

  writeJsonl(paths.baseline, [baseline])
  writeJsonl(paths.current, [current])
  writeJsonl(paths.deletions, [deletion])
  writeJsonl(paths.tombstones, [deletedEvent, restoredEvent])
  writeFileSync(paths.creations, '')
  writeJsonl(paths.audit, audit)
  writeJson(paths.scope, scope)
  writeJson(paths.currentScope, scope)

  const reconcile = runReconcile([
    '--baseline',
    paths.baseline,
    '--current',
    paths.current,
    '--deletions',
    paths.deletions,
    '--tombstones',
    paths.tombstones,
    '--creations',
    paths.creations,
    '--audit',
    paths.audit,
    '--scope',
    paths.scope,
    '--current-scope',
    paths.currentScope,
    '--json',
  ])
  assert.equal(reconcile.status, 0, `${reconcile.stdout}${reconcile.stderr}`)
  const result = JSON.parse(reconcile.stdout)
  assert.equal(result.ok, true)
  assert.equal(result.blockerTotal, 0)
  assert.equal(result.baselineCount, 1)
  assert.equal(result.currentCount, 1)
  assert.equal(result.counts.restored, 1)
  assert.equal(result.counts.active, 0)
  assert.equal(result.counts.deleted, 0)
  assert.equal(result.deletions.eligible, 1)
  assert.equal(result.tombstoneEvents, 2)
  assert.equal(result.tombstoneGroups, 1)
  assert.deepEqual(result.latestTombstones, { deleted: 0, restored: 1 })
})

test('a tenant mismatch between the shared baseline and tombstone evidence fails reconciliation', () => {
  const fixture = createHandoffFixture()
  const { paths } = fixture
  writeJsonl(paths.tombstones, [{ ...fixture.tombstone, tenantId: OTHER_TENANT }])

  const reconcile = runReconcile([
    '--baseline',
    paths.baseline,
    '--current',
    paths.current,
    '--deletions',
    paths.deletions,
    '--tombstones',
    paths.tombstones,
    '--creations',
    paths.creations,
    '--audit',
    paths.audit,
    '--scope',
    paths.scope,
    '--current-scope',
    paths.currentScope,
    '--json',
  ])
  assert.equal(reconcile.status, 1, `${reconcile.stdout}${reconcile.stderr}`)
  const result = JSON.parse(reconcile.stdout)
  assert.equal(result.ok, false)
  assert.ok(result.blockerTotal >= 1)
  assert.ok(result.counts.crossTenant >= 1, `a cross-tenant tombstone must block: ${reconcile.stdout}`)
})
