import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { PASS_LINE, rehearseLegacy } from './native-legacy-rehearsal-verify.mjs'

// The legacy rehearsal proves parity between the checked-in legacy Sanity JSONL
// fixture and the native stores. These cases run the real script against real
// fresh directories, then prove replay stability, drift detection in both
// directions, fail-closed input handling and the verify entry.

const script = path.resolve('scripts/native-legacy-migration-rehearsal.ts')
const fixture = path.resolve('scripts/fixtures/legacy-sanity-export.jsonl')
const temp = mkdtempSync(path.join(tmpdir(), 'native-legacy-rehearsal-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0
function root() {
  const dir = path.join(temp, `store-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function run(args, extraEnv = {}) {
  return spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], {
    encoding: 'utf8',
    cwd: process.cwd(),
    env: { ...process.env, ...extraEnv },
  })
}

function domainLines(output) {
  return [
    ...output.matchAll(
      /^domain (\S+): legacy (\d+), native (\d+), digest (sha256:[0-9a-f]{64}) (=|!=) legacy (sha256:[0-9a-f]{64})$/gm,
    ),
  ].map((match) => ({
    domain: match[1],
    legacyCount: Number(match[2]),
    nativeCount: Number(match[3]),
    digest: match[4],
    relation: match[5],
    legacyDigest: match[6],
  }))
}

function totalLine(output) {
  const match = /^total: (\d+) records, digest (sha256:[0-9a-f]{64})$/m.exec(output)
  assert.ok(match, `no total line in ${output}`)
  return { count: Number(match[1]), digest: match[2] }
}

function writeJsonl(name, docs) {
  const file = path.join(temp, name)
  writeFileSync(file, `${docs.map((doc) => JSON.stringify(doc)).join('\n')}\n`)
  return file
}

test('the checked-in legacy Sanity export fixture matches every native store', () => {
  const store = root()
  const result = run(['--root', store])
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  const domains = domainLines(result.stdout)
  assert.equal(domains.length, 21)
  assert.deepEqual(domains.map((row) => row.domain), [
    'decisions',
    'decision.policy-snapshots',
    'decision.approvals',
    'decision.audit',
    'decision.rollbacks',
    'decision.process-definitions',
    'entities',
    'content.seed.organization',
    'content.seed.capabilities',
    'content.seed.policies',
    'content.seed.departments',
    'content.seed.objectives',
    'content.seed.workflows',
    'content.seed.evidence',
    'content.records.contacts',
    'content.records.commitments',
    'content.records.scheduled-items',
    'content.records.reviews',
    'content.records.metrics',
    'content.records.content-reviews',
    'host.shadow',
  ])
  assert.equal(domains.reduce((sum, row) => sum + row.legacyCount, 0), 80)
  assert.equal(domains.reduce((sum, row) => sum + row.nativeCount, 0), 80)
  for (const row of domains) {
    assert.match(row.digest, /^sha256:[0-9a-f]{64}$/)
    assert.equal(row.legacyCount, row.nativeCount, `${row.domain} count matches`)
    assert.equal(row.digest, row.legacyDigest, `${row.domain} digest matches`)
    assert.equal(row.relation, '=', `${row.domain} reports a match`)
  }
  const byDomain = new Map(domains.map((row) => [row.domain, row]))
  assert.equal(byDomain.get('decisions')?.nativeCount, 3)
  assert.equal(byDomain.get('decision.policy-snapshots')?.nativeCount, 4)
  assert.equal(byDomain.get('decision.approvals')?.nativeCount, 2)
  assert.equal(byDomain.get('decision.audit')?.nativeCount, 6)
  assert.equal(byDomain.get('decision.rollbacks')?.nativeCount, 1)
  assert.equal(byDomain.get('decision.process-definitions')?.nativeCount, 1)
  assert.equal(byDomain.get('entities')?.nativeCount, 19)
  assert.equal(byDomain.get('content.records.contacts')?.nativeCount, 3)
  assert.equal(byDomain.get('host.shadow')?.nativeCount, 2)
  assert.match(result.stdout, /^source records: 67 documents in 21 domains$/m)
  assert.match(result.stdout, /^asset documents excluded: 2$/m)
  assert.match(result.stdout, /^import: 67 writes, 0 already matched, 0 drifted$/m)
  assert.match(result.stdout, /^absent fields: none across 21 domains$/m)
  assert.match(result.stdout, PASS_LINE)
  assert.equal(totalLine(result.stdout).count, 80)
})

test('the fixture production cases cover asset references, drafts and deletion or restore evidence', () => {
  const store = root()
  const result = run(['--root', store])
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /^asset documents excluded: 2$/m)
  assert.match(
    result.stdout,
    /^production cases: 2 drafts \(2 stored separately, 2 published pairs\), 6 asset references \(0 retained in native fields\), deletion\/restoration evidence on 1 record\(s\) \(1 preserved\)$/m,
  )

  const docs = readFileSync(fixture, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(docs.length, 69, '67 content documents and 2 asset documents')
  const draftEntity = docs.find((doc) => doc._id === 'drafts.entity-cnc-2')
  const draftContact = docs.find((doc) => doc._id === 'drafts.contact-legacy-rehearsal-ops')
  const restoredContact = docs.find((doc) => doc._id === 'contact-legacy-rehearsal-restored')
  assert.ok(draftEntity && draftContact && restoredContact)
  assert.ok(docs.some((doc) => doc._id === 'image-legacy-rehearsal-cnc2' && doc._type === 'sanity.imageAsset'))
  assert.ok(docs.some((doc) => doc._id === 'file-legacy-rehearsal-report' && doc._type === 'sanity.fileAsset'))

  const published = JSON.parse(readFileSync(path.join(store, 'tenant-rehearsal', 'entity', 'entity-cnc-2.json'), 'utf8'))
  const draft = JSON.parse(
    readFileSync(path.join(store, 'tenant-rehearsal', 'entity', 'drafts.entity-cnc-2.json'), 'utf8'),
  )
  assert.equal(published.fields.name, 'CNC Machine 2')
  assert.equal(draft.fields.name, draftEntity.name, 'the draft is stored separately from its published record')
  assert.equal(published.fields.image, undefined, 'a raw Sanity image reference is not kept in native fields')
  assert.equal(draft.fields.image, undefined, 'a draft raw image reference is not kept in native fields')
  assert.equal(draft.fields.draftNote, undefined)

  const snapshot = JSON.parse(readFileSync(path.join(store, 'snapshot.json'), 'utf8'))
  const contacts = snapshot.tables.qs_contacts
  assert.equal(contacts.length, 3)
  const storedDraftContact = contacts.find((row) => row.id === 'drafts.contact-legacy-rehearsal-ops')
  assert.equal(storedDraftContact.email, draftContact.email, 'the draft contact is a distinct row')
  assert.equal(storedDraftContact.avatar, undefined)
  const storedRestored = contacts.find((row) => row.id === 'contact-legacy-rehearsal-restored')
  assert.equal(storedRestored.deletedAt, restoredContact.deletedAt)
  assert.equal(storedRestored.deletedBy, restoredContact.deletedBy)
  assert.deepEqual(storedRestored.deletionEvidence, restoredContact.deletionEvidence)
  assert.match(storedRestored.deletionEvidence.preDeleteDigest, /^[0-9a-f]{64}$/)
  assert.match(storedRestored.deletionEvidence.tombstoneDigest, /^[0-9a-f]{64}$/)
  assert.equal(storedRestored.deletionEvidence.documentId, restoredContact._id)
  assert.equal(storedRestored.deletionEvidence.tenantId, restoredContact.tenantId)
  assert.equal(storedRestored.restoredAt, restoredContact.restoredAt)
  assert.equal(storedRestored.restoredBy, restoredContact.restoredBy)
  assert.deepEqual(storedRestored.restorationEvidence, restoredContact.restorationEvidence)
  const commitment = snapshot.tables.qs_commitments.find((row) => row.id === 'commitment-legacy-rehearsal-plan')
  assert.deepEqual(
    commitment.processHistory.map((entry) => entry.transition),
    ['created', 'deleted', 'restored'],
    'deletion and restoration history stays on the native commitment',
  )
})

test('a second invocation over the same store writes nothing and keeps every digest', () => {
  const store = root()
  const first = run(['--root', store])
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`)
  const storedFile = path.join(store, 'tenant-rehearsal', 'decision', 'decision-cnc2-param.json')
  const before = readFileSync(storedFile, 'utf8')
  const second = run(['--root', store])
  assert.equal(second.status, 0, `${second.stdout}${second.stderr}`)
  assert.equal(readFileSync(storedFile, 'utf8'), before, 'a replay rewrites no record')
  assert.match(second.stdout, /^import: 0 writes, 67 already matched, 0 drifted$/m)
  assert.deepEqual(domainLines(second.stdout), domainLines(first.stdout))
  assert.deepEqual(totalLine(second.stdout), totalLine(first.stdout))
})

test('a changed native entity or decision fails the digest audit and is not overwritten', () => {
  const cases = [
    {
      label: 'entity',
      file: ['tenant-rehearsal', 'entity', 'entity-cnc-2.json'],
      domain: 'entities',
      mutate: (record) => { record.fields.name = 'CNC 2 (edited outside the fixture)' },
      field: 'name',
      value: 'CNC 2 (edited outside the fixture)',
    },
    {
      label: 'decision',
      file: ['tenant-rehearsal', 'decision', 'decision-cnc2-param.json'],
      domain: 'decisions',
      mutate: (record) => { record.fields.title = 'Changed outside the fixture' },
      field: 'title',
      value: 'Changed outside the fixture',
    },
  ]
  for (const item of cases) {
    const store = root()
    assert.equal(run(['--root', store]).status, 0)
    const file = path.join(store, ...item.file)
    const stored = JSON.parse(readFileSync(file, 'utf8'))
    item.mutate(stored)
    writeFileSync(file, JSON.stringify(stored))
    const result = run(['--root', store])
    assert.equal(result.status, 1, `${item.label}: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, new RegExp(`^domain ${item.domain}: legacy \\d+, native \\d+, digest sha256:[0-9a-f]{64} != legacy `, 'm'))
    assert.match(result.stdout, /^import: 0 writes, 66 already matched, 1 drifted$/m)
    assert.match(result.stdout, /stored record\(s\) differ from the legacy Sanity export/)
    assert.doesNotMatch(result.stdout, /LEGACY SANITY REHEARSAL OK/)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).fields[item.field], item.value, 'drift is reported, never repaired')
  }
})

test('a changed native shadow overlay fails the digest audit and is not overwritten', () => {
  const store = root()
  assert.equal(run(['--root', store]).status, 0)
  const file = path.join(store, 'host-shadow', 'snapshot.json')
  const snapshot = JSON.parse(readFileSync(file, 'utf8'))
  snapshot.tables.qs_shadow_overlays[0].note = 'Changed outside the fixture'
  writeFileSync(file, JSON.stringify(snapshot))
  const result = run(['--root', store])
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^domain host\.shadow: legacy 2, native 2, digest sha256:[0-9a-f]{64} != legacy /m)
  assert.match(result.stdout, /^import: 0 writes, 66 already matched, 1 drifted$/m)
  assert.doesNotMatch(result.stdout, /LEGACY SANITY REHEARSAL OK/)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).tables.qs_shadow_overlays[0].note, 'Changed outside the fixture')
})

test('a changed legacy fixture fails against a populated store and is not repaired', () => {
  const store = root()
  assert.equal(run(['--root', store]).status, 0)
  const storedFile = path.join(store, 'tenant-rehearsal', 'entity', 'entity-cnc-2.json')
  const originalName = JSON.parse(readFileSync(storedFile, 'utf8')).fields.name
  const docs = readFileSync(fixture, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  const entity = docs.find((doc) => doc._id === 'entity-cnc-2')
  assert.ok(entity, 'fixture has entity-cnc-2')
  entity.name = 'CNC 2 (changed in the legacy export)'
  const changed = writeJsonl('changed-legacy-export.jsonl', docs)
  const result = run(['--root', store, '--source', changed])
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^domain entities: legacy 19, native 19, digest sha256:[0-9a-f]{64} != legacy /m)
  assert.match(result.stdout, /^import: 0 writes, 66 already matched, 1 drifted$/m)
  assert.doesNotMatch(result.stdout, /LEGACY SANITY REHEARSAL OK/)
  const stored = JSON.parse(readFileSync(storedFile, 'utf8'))
  assert.equal(stored.fields.name, originalName, 'the stored record is not silently overwritten')
})

test('a supplied --source fixture path runs without any Sanity credential', () => {
  const store = root()
  const result = run(['--root', store, '--source', fixture])
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  assert.match(result.stdout, /^legacy export: .*legacy-sanity-export\.jsonl$/m)
  assert.match(result.stdout, PASS_LINE)
})

test('a missing legacy export path is reported precisely and creates no store', () => {
  const store = path.join(temp, 'missing-source-store')
  const missing = path.join(temp, 'missing-legacy-export.jsonl')
  const result = run(['--root', store, '--source', missing])
  assert.equal(result.status, 2)
  assert.match(result.stderr, new RegExp(`legacy Sanity export not found: ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(result.stderr, /--source <path> to a Sanity JSONL export/)
  assert.match(result.stderr, /This is not a pass/)
  assert.equal(existsSync(store), false, 'no store is created when the input is missing')
})

test('malformed, duplicate and unsupported legacy documents are invalid input', () => {
  const store = root()
  const malformed = path.join(temp, 'malformed.jsonl')
  writeFileSync(malformed, '{"_id":"a",\n')
  const broken = run(['--root', store, '--source', malformed])
  assert.equal(broken.status, 2)
  assert.match(broken.stderr, /is not valid JSON/)

  const duplicate = writeJsonl('duplicate.jsonl', [
    { _id: 'dup-1', _type: 'entity', name: 'One' },
    { _id: 'dup-1', _type: 'entity', name: 'Two' },
  ])
  const dupe = run(['--root', store, '--source', duplicate])
  assert.equal(dupe.status, 2)
  assert.match(dupe.stderr, /repeats _id dup-1/)

  const noType = writeJsonl('no-type.jsonl', [{ _id: 'no-type', name: 'Missing type' }])
  const untyped = run(['--root', store, '--source', noType])
  assert.equal(untyped.status, 2)
  assert.match(untyped.stderr, /has no non-empty _type/)

  const unsupported = writeJsonl('unsupported.jsonl', [{ _id: 'doc-1', _type: 'mysteryDocument' }])
  const unknown = run(['--root', store, '--source', unsupported])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /unsupported legacy Sanity document type "mysteryDocument" on doc-1/)

  const empty = path.join(temp, 'empty.jsonl')
  writeFileSync(empty, '\n')
  const emptyResult = run(['--root', store, '--source', empty])
  assert.equal(emptyResult.status, 2)
  assert.match(emptyResult.stderr, /legacy Sanity export is empty/)
})

test('legacy selectors are refused before touching storage', () => {
  const store = path.join(temp, 'selector-refused')
  const result = run(['--root', store], { QUICKSILVER_CONTENT_SOURCE: 'sanity' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /QUICKSILVER_CONTENT_SOURCE=sanity is retired/)
  assert.match(result.stderr, /This is not a pass/)
  assert.equal(existsSync(store), false)
})

test('a missing root is invalid input', () => {
  const result = run([])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /needs --root <dir>/)
  assert.match(result.stderr, /This is not a pass/)
})

test('the verify entry runs the real legacy rehearsal in a temporary root and removes it', () => {
  const before = new Set(readdirSync(tmpdir()))
  const result = rehearseLegacy()
  assert.equal(result.status, 0, result.output)
  assert.equal(result.ok, true, result.output)
  assert.match(result.output, PASS_LINE)
  assert.match(result.output, /^domain decisions: legacy 3, native 3, digest sha256:[0-9a-f]{64} = legacy /m)
  assert.match(result.output, /^domain host\.shadow: legacy 2, native 2, digest sha256:[0-9a-f]{64} = legacy /m)
  assert.match(result.output, /^domain content\.seed\.workflows: legacy 2, native 2, digest sha256:[0-9a-f]{64} = legacy /m)
  const left = readdirSync(tmpdir()).filter((name) => name.startsWith('qs-native-legacy-rehearsal-') && !before.has(name))
  assert.deepEqual(left, [], 'a verify run removes the temporary store it created')
})

test('the verify entry refuses a zero exit without its pass line', () => {
  const result = rehearseLegacy({ spawn: () => ({ status: 0, stdout: 'nothing ran\n', stderr: '' }) })
  assert.equal(result.status, 0)
  assert.equal(result.ok, false)
})
