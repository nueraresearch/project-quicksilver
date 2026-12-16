import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, test } from 'node:test'

// Tombstone reconciliation is the §5.6 cutover gate. These cases run the real
// CLI against synthetic evidence and prove the pass classifications, every
// blocker family, the restore audit chain and fail-closed input handling.

const script = path.resolve('scripts/native-cms-tombstone-reconcile.mjs')
const temp = mkdtempSync(path.join(tmpdir(), 'native-tombstone-reconcile-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0
function workspace() {
  const dir = path.join(temp, `case-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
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

function doc(id, tenantId = 'tenant-a', extra = {}) {
  return { _id: id, _type: 'entity', tenantId, title: `title-${id}`, ...extra }
}

function writeJsonl(dir, name, records) {
  const file = path.join(dir, name)
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : ''))
  return file
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name)
  writeFileSync(file, JSON.stringify(value, null, 2))
  return file
}

function runRaw(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function reconcile({
  baseline,
  current,
  deletions = [],
  tombstones = [],
  creations,
  audit,
  scope,
  currentScope,
  env = {},
  json = true,
}) {
  const dir = workspace()
  const args = [
    'reconcile',
    '--baseline',
    writeJsonl(dir, 'baseline.jsonl', baseline),
    '--current',
    writeJsonl(dir, 'current.jsonl', current),
    '--deletions',
    writeJsonl(dir, 'deletions.jsonl', deletions),
    '--tombstones',
    writeJsonl(dir, 'tombstones.jsonl', tombstones),
  ]
  if (creations !== undefined) args.push('--creations', writeJsonl(dir, 'creations.jsonl', creations))
  if (audit !== undefined) args.push('--audit', writeJsonl(dir, 'audit.jsonl', audit))
  if (scope !== undefined) args.push('--scope', writeJson(dir, 'scope.json', scope))
  if (currentScope !== undefined) args.push('--current-scope', writeJson(dir, 'current-scope.json', currentScope))
  if (json) args.push('--json')
  const result = runRaw(args, env)
  let output = null
  if (json) {
    try {
      output = JSON.parse(result.stdout)
    } catch {
      output = null
    }
  }
  return { result, output, args, dir }
}

function evidenceTombstoneDigest(evidence) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        canonical({
          documentId: evidence.documentId,
          tenantId: evidence.tenantId,
          preDeleteDigest: evidence.preDeleteDigest,
          deletedAt: evidence.deletedAt,
          deletedBy: evidence.deletedBy,
          reason: evidence.reason,
          source: evidence.source,
        }),
      ),
    )
    .digest('hex')
}

function deletionFor(record, overrides = {}) {
  const { tombstoneDigest: explicitTombstoneDigest, ...rest } = overrides
  const evidence = {
    deletionId: `del-${record._id}`,
    documentId: record._id,
    documentType: record._type,
    tenantId: record.tenantId,
    deletedAt: '2026-12-01T00:00:00.000Z',
    deletedBy: 'operator-1',
    source: 'sanity-history',
    preDeleteRev: 'rev-1',
    preDeleteDigest: digest(record),
    reason: 'owner requested',
    evidenceRef: 'sanity-history:1',
    recordedAt: '2026-12-01T00:01:00.000Z',
    recordedBy: 'operator-1',
    ...rest,
  }
  evidence.tombstoneDigest = explicitTombstoneDigest ?? evidenceTombstoneDigest(evidence)
  return evidence
}

function deletedTombstone(evidence, overrides = {}) {
  return {
    tombstoneId: `tomb-${evidence.deletionId}`,
    tenantId: evidence.tenantId,
    documentId: evidence.documentId,
    documentType: evidence.documentType,
    state: 'deleted',
    deletedAt: evidence.deletedAt,
    deletedBy: evidence.deletedBy,
    deletionReason: evidence.reason,
    deletionSource: evidence.source,
    preDeleteRev: evidence.preDeleteRev,
    preDeleteDigest: evidence.preDeleteDigest,
    tombstoneDigest: evidence.tombstoneDigest,
    previousEventDigest: null,
    ...overrides,
  }
}

function creationFor({
  creationId,
  documentId,
  documentType = 'entity',
  tenantId = 'tenant-a',
  createdAt = '2026-12-02T00:00:00.000Z',
  initialDigest,
  source = 'sanity-history',
}) {
  return { creationId, documentId, documentType, tenantId, createdAt, initialDigest, source }
}

const SCOPE = {
  projectId: 'project-quicksilver',
  dataset: 'production',
  draftPolicy: 'published',
  scopeTypes: ['entity'],
  exportStartedAt: '2026-11-01T00:00:00.000Z',
}

test('active, deleted, created and pre-baseline scope-excluded records reconcile cleanly', () => {
  const active = doc('doc-active')
  const deleted = doc('doc-deleted')
  const created = doc('doc-created')
  const evidence = deletionFor(deleted, {
    deletedAt: '2026-12-03T00:00:00.000Z',
    recordedAt: '2026-12-03T00:01:00.000Z',
  })
  const preBaseline = deletionFor(deleted, {
    deletionId: 'del-old',
    documentId: 'doc-old',
    deletedAt: '2026-10-01T00:00:00.000Z',
    recordedAt: '2026-10-01T00:01:00.000Z',
    preDeleteDigest: 'b'.repeat(64),
  })
  const { result, output } = reconcile({
    baseline: [active, deleted],
    current: [active, created],
    deletions: [evidence, preBaseline],
    tombstones: [deletedTombstone(evidence)],
    creations: [
      creationFor({
        creationId: 'create-1',
        documentId: created._id,
        initialDigest: digest(created),
      }),
    ],
    scope: SCOPE,
    currentScope: SCOPE,
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(output.ok, true)
  assert.equal(output.counts.active, 1)
  assert.equal(output.counts.deleted, 1)
  assert.equal(output.counts.created, 1)
  assert.equal(output.counts.preBaseline, 1)
  assert.equal(output.counts.scopeExcluded, 0)
  assert.equal(output.blockerTotal, 0)
  assert.deepEqual(output.latestTombstones, { deleted: 1, restored: 0 })

  const human = reconcile({
    baseline: [active, deleted],
    current: [active, created],
    deletions: [evidence],
    tombstones: [deletedTombstone(evidence)],
    creations: [
      creationFor({
        creationId: 'create-1',
        documentId: created._id,
        initialDigest: digest(created),
      }),
    ],
    json: false,
  })
  assert.equal(human.result.status, 0, human.result.stdout + human.result.stderr)
  assert.match(human.result.stdout, /TOMBSTONE RECONCILIATION OK: 3 classified record\(s\), 0 blockers\./)
})

test('a created-then-deleted record passes only when creation, evidence and tombstone digests agree', () => {
  const active = doc('doc-active')
  const initialDigest = digest(doc('doc-temp'))
  const creation = creationFor({ creationId: 'create-temp', documentId: 'doc-temp', initialDigest })
  const evidence = deletionFor(doc('doc-active'), {
    deletionId: 'del-temp',
    documentId: 'doc-temp',
    preDeleteDigest: initialDigest,
    deletedAt: '2026-12-03T00:00:00.000Z',
  })
  const { result, output } = reconcile({
    baseline: [active],
    current: [active],
    creations: [creation],
    deletions: [evidence],
    tombstones: [deletedTombstone(evidence)],
  })
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(output.counts.createdThenDeleted, 1)
  assert.equal(output.blockerTotal, 0)

  const mismatched = reconcile({
    baseline: [active],
    current: [active],
    creations: [creation],
    deletions: [evidence],
    tombstones: [deletedTombstone(evidence, { tombstoneDigest: 'f'.repeat(64) })],
  })
  assert.equal(mismatched.result.status, 1, mismatched.result.stdout + mismatched.result.stderr)
  assert.equal(mismatched.output.counts.tombstoneMismatches, 1)
  assert.equal(mismatched.output.counts.createdThenDeleted, 0)
})

test('an absent baseline record without matching evidence is an unexplained missing blocker', () => {
  const active = doc('doc-active')
  const { result, output } = reconcile({
    baseline: [active, doc('doc-gone')],
    current: [active],
  })
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(output.ok, false)
  assert.equal(output.counts.unexplainedMissing, 1)
  assert.equal(output.blockerTotal, 1)
})

test('tombstone digest mismatch, repeated state and broken chain fail reconciliation', () => {
  const active = doc('doc-active')
  const deleted = doc('doc-deleted')
  const evidence = deletionFor(deleted)
  const mismatch = reconcile({
    baseline: [active, deleted],
    current: [active],
    deletions: [evidence],
    tombstones: [deletedTombstone(evidence, { tombstoneDigest: 'f'.repeat(64) })],
  })
  assert.equal(mismatch.result.status, 1, mismatch.result.stdout + mismatch.result.stderr)
  assert.equal(mismatch.output.counts.tombstoneMismatches, 1)

  const internalEvidence = deletionFor(deleted, { tombstoneDigest: '8'.repeat(64) })
  const internal = reconcile({
    baseline: [active, deleted],
    current: [active],
    deletions: [internalEvidence],
    tombstones: [deletedTombstone(internalEvidence)],
  })
  assert.equal(internal.result.status, 1, internal.result.stdout + internal.result.stderr)
  assert.equal(internal.output.counts.tombstoneMismatches, 1)
  assert.equal(internal.output.counts.deleted, 0)

  const duplicate = reconcile({
    baseline: [active, deleted],
    current: [active],
    deletions: [evidence],
    tombstones: [
      deletedTombstone(evidence),
      deletedTombstone(evidence, {
        tombstoneId: 'tomb-repeat',
        previousEventDigest: evidence.tombstoneDigest,
      }),
    ],
  })
  assert.equal(duplicate.result.status, 1, duplicate.result.stdout + duplicate.result.stderr)
  assert.equal(duplicate.output.counts.duplicateTombstones, 1)

  const brokenChain = reconcile({
    baseline: [active, deleted],
    current: [active],
    deletions: [evidence],
    tombstones: [
      deletedTombstone(evidence),
      deletedTombstone(evidence, {
        tombstoneId: 'tomb-next',
        deletedAt: '2026-12-02T00:00:00.000Z',
        previousEventDigest: '9'.repeat(64),
      }),
    ],
  })
  assert.equal(brokenChain.result.status, 1, brokenChain.result.stdout + brokenChain.result.stderr)
  assert.ok(brokenChain.output.counts.tombstoneMismatches >= 1)
})

test('a resurrected record and deletion evidence for an active record fail', () => {
  const active = doc('doc-active')
  const resurrectedEvidence = deletionFor(active)
  const resurrected = reconcile({
    baseline: [active],
    current: [active],
    deletions: [resurrectedEvidence],
    tombstones: [deletedTombstone(resurrectedEvidence)],
  })
  assert.equal(resurrected.result.status, 1, resurrected.result.stdout + resurrected.result.stderr)
  assert.equal(resurrected.output.counts.resurrected, 1)

  const unexpected = reconcile({
    baseline: [active],
    current: [active],
    deletions: [deletionFor(active)],
  })
  assert.equal(unexpected.result.status, 1, unexpected.result.stdout + unexpected.result.stderr)
  assert.equal(unexpected.output.counts.unexpectedDeletions, 1)
})

test('restored records pass with a matching append-only audit and fail when it is missing or mismatched', () => {
  const before = doc('doc-restored', 'tenant-a', { title: 'before' })
  const after = doc('doc-restored', 'tenant-a', { title: 'after' })
  const evidence = deletionFor(before)
  const deletedEvent = deletedTombstone(evidence)
  const restoredEvent = {
    ...deletedEvent,
    tombstoneId: 'tomb-restored',
    state: 'restored',
    tombstoneDigest: 'b'.repeat(64),
    previousEventDigest: evidence.tombstoneDigest,
    restoredAt: '2026-12-02T00:00:00.000Z',
    restoredBy: 'operator-1',
    approvalId: 'approval-1',
  }
  const baseAudit = [
    {
      eventId: 'audit-1',
      event: 'content.delete.applied',
      tenantId: 'tenant-a',
      documentId: before._id,
      documentType: 'entity',
      occurredAt: evidence.deletedAt,
      actor: 'operator-1',
      actorKind: 'human',
      correlationId: 'corr-1',
      beforeDigest: digest(before),
      afterDigest: evidence.tombstoneDigest,
      tombstoneId: deletedEvent.tombstoneId,
      tombstoneDigest: deletedEvent.tombstoneDigest,
    },
    {
      eventId: 'audit-2',
      event: 'content.restore.requested',
      tenantId: 'tenant-a',
      documentId: before._id,
      documentType: 'entity',
      occurredAt: '2026-12-01T12:00:00.000Z',
      actor: 'operator-1',
      actorKind: 'human',
      correlationId: 'corr-1',
      beforeDigest: evidence.tombstoneDigest,
      afterDigest: digest(after),
      approvalId: 'approval-1',
    },
    {
      eventId: 'audit-3',
      event: 'content.restored',
      tenantId: 'tenant-a',
      documentId: before._id,
      documentType: 'entity',
      occurredAt: restoredEvent.restoredAt,
      actor: 'operator-1',
      actorKind: 'human',
      correlationId: 'corr-1',
      beforeDigest: evidence.tombstoneDigest,
      afterDigest: digest(after),
      approvalId: 'approval-1',
    },
  ]
  const common = {
    baseline: [before],
    current: [after],
    deletions: [evidence],
    tombstones: [deletedEvent, restoredEvent],
  }

  const pass = reconcile({ ...common, audit: baseAudit })
  assert.equal(pass.result.status, 0, pass.result.stdout + pass.result.stderr)
  assert.equal(pass.output.counts.restored, 1)
  assert.equal(pass.output.counts.active, 0)
  assert.equal(pass.output.blockerTotal, 0)

  const missing = reconcile({ ...common, audit: baseAudit.slice(0, 2) })
  assert.equal(missing.result.status, 1, missing.result.stdout + missing.result.stderr)
  assert.equal(missing.output.counts.restoreAuditMismatches, 1)

  const mismatched = reconcile({
    ...common,
    audit: baseAudit.map((event) => (event.event === 'content.restored' ? { ...event, actor: 'operator-2' } : event)),
  })
  assert.equal(mismatched.result.status, 1, mismatched.result.stdout + mismatched.result.stderr)
  assert.equal(mismatched.output.counts.restoreAuditMismatches, 1)
})

test('a restored tombstone whose record is absent is a restored missing blocker', () => {
  const active = doc('doc-active')
  const before = doc('doc-restored')
  const evidence = deletionFor(before)
  const deletedEvent = deletedTombstone(evidence)
  const restoredEvent = {
    ...deletedEvent,
    tombstoneId: 'tomb-restored',
    state: 'restored',
    tombstoneDigest: 'b'.repeat(64),
    previousEventDigest: evidence.tombstoneDigest,
    restoredAt: '2026-12-02T00:00:00.000Z',
    restoredBy: 'operator-1',
    approvalId: 'approval-1',
  }
  const { result, output } = reconcile({
    baseline: [active, before],
    current: [active],
    deletions: [evidence],
    tombstones: [deletedEvent, restoredEvent],
  })
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.equal(output.counts.restoredMissing, 1)
})

test('changed records, unexplained extras and creation gaps each block', () => {
  const changed = reconcile({
    baseline: [doc('doc-1', 'tenant-a', { title: 'before' })],
    current: [doc('doc-1', 'tenant-a', { title: 'after' })],
  })
  assert.equal(changed.result.status, 1, changed.result.stdout + changed.result.stderr)
  assert.equal(changed.output.counts.changed, 1)

  const extra = reconcile({
    baseline: [doc('doc-1')],
    current: [doc('doc-1'), doc('doc-extra')],
  })
  assert.equal(extra.result.status, 1, extra.result.stdout + extra.result.stderr)
  assert.equal(extra.output.counts.unexplainedExtras, 1)

  const gap = reconcile({
    baseline: [doc('doc-1')],
    current: [doc('doc-1')],
    creations: [
      creationFor({
        creationId: 'create-gap',
        documentId: 'doc-missing',
        initialDigest: digest(doc('doc-missing')),
      }),
    ],
  })
  assert.equal(gap.result.status, 1, gap.result.stdout + gap.result.stderr)
  assert.equal(gap.output.counts.creationGaps, 1)
})

test('scope mismatch and cross-tenant tombstones block', () => {
  const active = doc('doc-active')
  const scopeMismatch = reconcile({
    baseline: [active],
    current: [active],
    scope: SCOPE,
    currentScope: { ...SCOPE, dataset: 'staging' },
  })
  assert.equal(scopeMismatch.result.status, 1, scopeMismatch.result.stdout + scopeMismatch.result.stderr)
  assert.equal(scopeMismatch.output.counts.scopeExcluded, 1)

  const crossTenant = reconcile({
    baseline: [active],
    current: [active],
    tombstones: [
      deletedTombstone(deletionFor(active, { tenantId: 'tenant-b' }), {
        tombstoneId: 'tomb-cross',
      }),
    ],
  })
  assert.equal(crossTenant.result.status, 1, crossTenant.result.stdout + crossTenant.result.stderr)
  assert.equal(crossTenant.output.counts.crossTenant, 1)
  assert.ok(crossTenant.output.blockerTotal >= 1)
})

test('invalid evidence, malformed input, legacy selectors and duplicate tombstone IDs exit 2', () => {
  const active = doc('doc-active')
  const evidence = deletionFor(active)
  const badSourceEvidence = reconcile({
    baseline: [active],
    current: [active],
    deletions: [{ ...evidence, source: 'export-diff' }],
    tombstones: [deletedTombstone(evidence)],
    json: false,
  })
  assert.equal(badSourceEvidence.result.status, 2, badSourceEvidence.result.stdout + badSourceEvidence.result.stderr)
  assert.match(badSourceEvidence.result.stderr, /export-diff and self-asserted diffs are not evidence/)

  const dir = workspace()
  const baseline = writeJsonl(dir, 'baseline.jsonl', [active])
  writeFileSync(path.join(dir, 'current.jsonl'), '{bad json\n')
  const malformed = runRaw([
    'reconcile',
    '--baseline',
    baseline,
    '--current',
    path.join(dir, 'current.jsonl'),
    '--deletions',
    writeJsonl(dir, 'deletions.jsonl', []),
    '--tombstones',
    writeJsonl(dir, 'tombstones.jsonl', []),
  ])
  assert.equal(malformed.status, 2, malformed.stdout + malformed.stderr)
  assert.match(malformed.stderr, /TOMBSTONE RECONCILIATION FAILED \(input\)/)

  const legacy = reconcile({
    baseline: [active],
    current: [active],
    json: false,
    env: { QUICKSILVER_CONTENT_SOURCE: 'sanity' },
  })
  assert.equal(legacy.result.status, 2, legacy.result.stdout + legacy.result.stderr)
  assert.match(legacy.result.stderr, /QUICKSILVER_CONTENT_SOURCE=sanity is retired/)

  const duplicate = reconcile({
    baseline: [active],
    current: [active],
    tombstones: [
      deletedTombstone(evidence, { tombstoneId: 'same' }),
      deletedTombstone(evidence, { tombstoneId: 'same', previousEventDigest: evidence.tombstoneDigest }),
    ],
  })
  assert.equal(duplicate.result.status, 2, duplicate.result.stdout + duplicate.result.stderr)
  assert.match(duplicate.result.stderr, /repeat tombstoneId same/)
})
