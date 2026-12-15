import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

// The rehearsal is the cutover's content audit. These cases run the real
// script against a real fresh directory, then run it again unchanged and with a
// rogue record to prove the report is stable and actually detects divergence.

const script = path.resolve('scripts/native-migration-rehearsal-native.ts')
const temp = mkdtempSync(path.join(tmpdir(), 'native-corpus-rehearsal-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0
function root() {
  const dir = path.join(temp, `store-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const run = (...args) => spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--no-warnings', script, ...args],
  { encoding: 'utf8', cwd: process.cwd() },
)

const runWith = (env, ...args) => spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--no-warnings', script, ...args],
  { encoding: 'utf8', cwd: process.cwd(), env: { ...process.env, ...env } },
)

function tree(dir) {
  if (!existsSync(dir)) return null
  const files = {}
  const walk = (current, relative = '') => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = path.join(current, entry.name)
      const key = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) walk(next, key)
      else files[key] = readFileSync(next, 'utf8')
    }
  }
  walk(dir)
  return files
}

function domainLines(output) {
  return [
    ...output.matchAll(
      /^domain (\S+): source (\d+), rehearsal (\d+), digest (sha256:[0-9a-f]{64}) (=|!=) source (sha256:[0-9a-f]{64})$/gm,
    ),
  ].map((match) => ({
    domain: match[1],
    sourceCount: Number(match[2]),
    count: Number(match[3]),
    digest: match[4],
    relation: match[5],
    sourceDigest: match[6],
  }))
}

function totalDigest(output) {
  return /^total: (\d+) records, digest (sha256:[0-9a-f]{64})$/m.exec(output)?.slice(1)
}

test('the seed and operator corpus lands natively with counts and per-domain digests', () => {
  const store = root()
  const result = run('--root', store)
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  const domains = domainLines(result.stdout)
  assert.equal(domains.length, 20, 'expected every ontology, artifact, process, operator and shadow store')
  assert.deepEqual(domains.map((row) => row.domain), [
    'organization',
    'capabilities',
    'policies',
    'entities',
    'departments',
    'objectives',
    'workflows',
    'evidence',
    'decisions',
    'decision.policy-snapshots',
    'decision.approvals',
    'decision.audit',
    'decision.rollbacks',
    'decision.process-definitions',
    'operator.commitments',
    'operator.scheduled-items',
    'operator.reviews',
    'operator.metrics',
    'operator.experiments',
    'host.shadow',
  ])
  assert.equal(domains.reduce((sum, row) => sum + row.sourceCount, 0), 77)
  for (const row of domains) {
    assert.match(row.digest, /^sha256:[0-9a-f]{64}$/)
    // Every source row landed: same count, same digest, no field absent.
    assert.equal(row.count, row.sourceCount, `${row.domain} rehearsal count equals the source count`)
    assert.equal(row.digest, row.sourceDigest, `${row.domain} rehearsal digest equals the source digest`)
    assert.equal(row.relation, '=', `${row.domain} reports a match`)
  }
  assert.match(result.stdout, /^absent fields: none across 20 domains$/m)
  assert.match(result.stdout, /corpus: 77 source records in 20 domains/)
  assert.match(result.stdout, /^first import: 62 writes, 0 already matched, 0 drifted$/m)
  assert.match(result.stdout, /second run: identical counts and digests \(idempotent, no duplicates\); 0 writes, 62 already matched, 0 drifted/)
  assert.match(result.stdout, /tenant isolation: second tenant matches under namespaced ids, primary unchanged; third tenant empty/)
  assert.match(result.stdout, /sanity: no Sanity client, GROQ or write token in the rehearsal or seed path/)
  assert.match(result.stdout, /NATIVE CORPUS REHEARSAL OK: 20 domains, 77 records/)

  // The derived decision artifacts and the shadow log are audited as stores.
  const shadows = domains.find((row) => row.domain === 'host.shadow')
  assert.equal(shadows.sourceCount, 1)
  assert.equal(shadows.digest, shadows.sourceDigest)
  const snapshots = domains.find((row) => row.domain === 'decision.policy-snapshots')
  assert.equal(snapshots.sourceCount, 3, 'the seed decision carries two policy checks and the lifecycle fixture one snapshot')
  assert.equal(snapshots.digest, snapshots.sourceDigest)
  // The deterministic lifecycle fixture gives these stores real rows: two
  // approvals (the decision and its rollback), nine audit entries (six on the
  // parent, three on the rollback) and one executed rollback.
  const approvals = domains.find((row) => row.domain === 'decision.approvals')
  assert.equal(approvals.sourceCount, 2)
  assert.equal(approvals.digest, approvals.sourceDigest)
  const audits = domains.find((row) => row.domain === 'decision.audit')
  assert.equal(audits.sourceCount, 9)
  assert.equal(audits.digest, audits.sourceDigest)
  const rollbacks = domains.find((row) => row.domain === 'decision.rollbacks')
  assert.equal(rollbacks.sourceCount, 1)
  assert.equal(rollbacks.digest, rollbacks.sourceDigest)
  const process = domains.find((row) => row.domain === 'decision.process-definitions')
  assert.equal(process.sourceCount, 1, 'the decision lifecycle definition is one stored record')
  assert.equal(process.count, 1)
  assert.equal(process.digest, process.sourceDigest)
  assert.equal(process.relation, '=')
})

test('the lifecycle fixture really approves, executes, observes the deviation and executes the rollback', () => {
  const store = root()
  const tenant = 'tenant-rehearsal'
  const result = run('--root', store, '--tenant', tenant)
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)

  const parent = JSON.parse(
    readFileSync(path.join(store, tenant, 'decision', 'decision-rehearsal-lifecycle.json'), 'utf8'),
  )
  const rollback = JSON.parse(
    readFileSync(path.join(store, tenant, 'decision', 'rollback-decision-rehearsal-lifecycle.json'), 'utf8'),
  )
  const fields = parent.fields
  const rollbackFields = rollback.fields

  // Final states: the rollback closed the parent. A digest match alone cannot
  // prove the lifecycle reached these states.
  assert.equal(fields.status, 'rolled-back')
  assert.equal(rollbackFields.status, 'executed')

  // A human approved it, and the approval is bound to the reviewed fingerprint.
  assert.equal(fields.approvedBy, 'entity-marcus-webb')
  assert.equal(fields.approval.approvedBy, 'entity-marcus-webb')
  assert.equal(fields.approvalRecord.supervisorId, 'entity-marcus-webb')
  assert.match(fields.approvalRecord.actionFingerprint, /^sha256:[0-9a-f]{64}$/)

  // A human executed it, and the execution audit records the outcome.
  assert.equal(fields.executedBy, 'entity-lisa-park')
  assert.equal(fields.executionAudit.executorId, 'entity-lisa-park')
  assert.equal(fields.executionAudit.outcome, 'succeeded')
  assert.equal(fields.executionAudit.completedAt, fields.executedAt)

  // A human observed the deviation after execution.
  assert.ok(Array.isArray(fields.observations), 'observations must be a list')
  assert.equal(fields.observations.length, 1)
  assert.equal(fields.observations[0].observedBy, 'entity-tom-bradley')
  assert.equal(fields.observations[0].deviation, true)

  // A different human proposed the rollback against the deviation, another
  // human approved it, and a human executed it to close the parent.
  assert.equal(rollbackFields.kind, 'rollback')
  assert.equal(rollbackFields.rollbackOf, parent.id)
  assert.equal(rollbackFields.proposedBy, 'entity-diego-ruiz')
  assert.equal(rollbackFields.deviation.detected, true)
  assert.match(rollbackFields.description, /deviation/i)
  assert.equal(rollbackFields.approvedBy, 'entity-marcus-webb')
  assert.equal(rollbackFields.approvalRecord.approvedBy, undefined)
  assert.equal(rollbackFields.approvalRecord.supervisorId, 'entity-marcus-webb')
  assert.match(rollbackFields.approvalRecord.actionFingerprint, /^sha256:[0-9a-f]{64}$/)
  assert.equal(rollbackFields.executedBy, 'entity-lisa-park')
  assert.equal(rollbackFields.executionAudit.executorId, 'entity-lisa-park')
  assert.equal(rollbackFields.executionAudit.outcome, 'succeeded')
  assert.equal(rollbackFields.executionAudit.completedAt, rollbackFields.executedAt)

  // The audit trail names every step, in order. A skipped approval, execution,
  // observation, rollback, rollback approval or rollback execution changes this
  // list even when both digests agree.
  assert.deepEqual(fields.audit.map((entry) => entry.event), [
    'proposed',
    'approved',
    'executed',
    'deviation-observed',
    'rollback-proposed',
    'rolled-back',
  ])
  assert.equal(fields.audit.find((entry) => entry.event === 'approved').actorId, 'entity-marcus-webb')
  assert.equal(fields.audit.find((entry) => entry.event === 'executed').actorId, 'entity-lisa-park')
  assert.equal(fields.audit.find((entry) => entry.event === 'deviation-observed').actorId, 'entity-tom-bradley')
  const proposedRollback = fields.audit.find((entry) => entry.event === 'rollback-proposed')
  assert.equal(proposedRollback.actorId, 'entity-diego-ruiz')
  assert.equal(proposedRollback.detail, rollback.id)
  const rolledBack = fields.audit.find((entry) => entry.event === 'rolled-back')
  assert.equal(rolledBack.actorId, 'entity-lisa-park')
  assert.equal(rolledBack.detail, rollback.id)
  assert.equal(fields.rolledBackAt, '2026-06-01T09:00:00.000Z')

  assert.deepEqual(rollbackFields.audit.map((entry) => entry.event), [
    'rollback-proposed',
    'approved',
    'executed',
  ])
  assert.equal(rollbackFields.audit[0].actorId, 'entity-diego-ruiz')
  assert.equal(rollbackFields.audit[1].actorId, 'entity-marcus-webb')
  assert.equal(rollbackFields.audit[2].actorId, 'entity-lisa-park')

  // Every entry comes from the fixed clock, so the fixture cannot depend on wall time.
  for (const entry of [...fields.audit, ...rollbackFields.audit]) {
    assert.equal(entry.at, '2026-06-01T09:00:00.000Z')
  }
  assert.equal(rollbackFields.executedAt, '2026-06-01T09:00:00.000Z')
})

test('a second invocation over the same store reports the identical digest', () => {
  const store = root()
  const first = run('--root', store)
  assert.equal(first.status, 0, first.stderr)
  // Nothing is rewritten: a stored record's bytes, timestamps included, stay put.
  const storedFile = path.join(store, 'tenant-rehearsal', 'decision', 'decision-cnc2-param.json')
  const before = readFileSync(storedFile, 'utf8')
  const second = run('--root', store)
  assert.equal(second.status, 0, second.stderr)
  assert.equal(readFileSync(storedFile, 'utf8'), before, 'a replay rewrites no record')
  assert.match(second.stdout, /0 writes, 62 already matched, 0 drifted/)
  assert.deepEqual(totalDigest(second.stdout), totalDigest(first.stdout))
  assert.deepEqual(domainLines(second.stdout), domainLines(first.stdout))
})

test('a changed field with the same count fails the digest audit and is not overwritten', () => {
  const store = root()
  const tenant = 'tenant-rehearsal'
  assert.equal(run('--root', store, '--tenant', tenant).status, 0)
  const file = path.join(store, tenant, 'entity', 'entity-cnc-2.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.fields.name = 'CNC 2 (edited outside the corpus)'
  writeFileSync(file, JSON.stringify(stored))

  const result = run('--root', store, '--tenant', tenant)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^domain entities: source 18, rehearsal 18, digest sha256:[0-9a-f]{64} != source sha256:[0-9a-f]{64}$/m)
  assert.match(result.stdout, /first import: \d+ writes, \d+ already matched, 1 drifted/)
  assert.match(result.stdout, /stored record\(s\) differ from the source corpus/)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
  // The rehearsal reports the drift; it does not quietly repair it.
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).fields.name, 'CNC 2 (edited outside the corpus)')
})

test('a changed process definition fails the audit and is not overwritten', () => {
  const store = root()
  const tenant = 'tenant-rehearsal'
  assert.equal(run('--root', store, '--tenant', tenant).status, 0)
  const file = path.join(store, tenant, 'workflow', 'process-decision-lifecycle.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.fields.name = 'Decision Lifecycle (edited outside the corpus)'
  writeFileSync(file, JSON.stringify(stored))

  const result = run('--root', store, '--tenant', tenant)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^domain decision.process-definitions: source 1, rehearsal 1, digest sha256:[0-9a-f]{64} != source sha256:[0-9a-f]{64}$/m)
  assert.match(result.stdout, /stored record\(s\) differ from the source corpus/)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
  // Reported, never repaired: the edited definition is still on disk.
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).fields.name, 'Decision Lifecycle (edited outside the corpus)')
})

test('a changed lifecycle decision fails the audit and is not overwritten', () => {
  const store = root()
  const tenant = 'tenant-rehearsal'
  assert.equal(run('--root', store, '--tenant', tenant).status, 0)
  const file = path.join(store, tenant, 'decision', 'decision-rehearsal-lifecycle.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.fields.title = 'Changed outside the corpus'
  writeFileSync(file, JSON.stringify(stored))

  const result = run('--root', store, '--tenant', tenant)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /^domain decisions: source 3, rehearsal 3, digest sha256:[0-9a-f]{64} != source sha256:[0-9a-f]{64}$/m)
  assert.match(result.stdout, /first import: 0 writes, 61 already matched, 1 drifted/)
  assert.match(result.stdout, /stored record\(s\) differ from the source corpus/)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
  // Reported, never repaired: the edited decision is still on disk.
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).fields.title, 'Changed outside the corpus')
})

test('changed shadow source or overlay content fails the audit and is not overwritten', () => {
  const tenant = 'tenant-rehearsal'
  const cases = [
    ['source', (snapshot) => { snapshot.tables.qs_shadow_recommendations[0].description = 'Changed outside the corpus' }, 'description'],
    ['overlay', (snapshot) => { snapshot.tables.qs_shadow_overlays[0].note = 'Changed outside the corpus' }, 'note'],
  ]
  for (const [label, mutate, field] of cases) {
    const store = root()
    assert.equal(run('--root', store, '--tenant', tenant).status, 0)
    const file = path.join(store, 'host-shadow', 'snapshot.json')
    const snapshot = JSON.parse(readFileSync(file, 'utf8'))
    mutate(snapshot)
    writeFileSync(file, JSON.stringify(snapshot))

    const result = run('--root', store, '--tenant', tenant)
    assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /^domain host\.shadow: source 1, rehearsal 1, digest sha256:[0-9a-f]{64} != source sha256:[0-9a-f]{64}$/m)
    assert.match(result.stdout, /first import: 0 writes, 61 already matched, 1 drifted/)
    assert.match(result.stdout, /stored record\(s\) differ from the source corpus/)
    assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
    const after = JSON.parse(readFileSync(file, 'utf8'))
    const rows = label === 'source' ? after.tables.qs_shadow_recommendations : after.tables.qs_shadow_overlays
    assert.equal(rows[0][field], 'Changed outside the corpus', `${label}: drift is reported, never repaired`)
  }
})

test('a rogue record in the tenant fails the count and digest audit', () => {
  const store = root()
  const tenant = 'tenant-rehearsal'
  const seeded = run('--root', store, '--tenant', tenant)
  assert.equal(seeded.status, 0, seeded.stderr)
  const at = new Date('2026-06-01T00:00:00.000Z').toISOString()
  mkdirSync(path.join(store, tenant, 'decision'), { recursive: true })
  writeFileSync(
    path.join(store, tenant, 'decision', 'decision-rogue.json'),
    JSON.stringify({
      id: 'decision-rogue',
      type: 'decision',
      tenantId: tenant,
      fields: { title: 'A record that is not in the corpus' },
      createdAt: at,
      updatedAt: at,
    }),
  )
  const result = run('--root', store, '--tenant', tenant)
  assert.equal(result.status, 1)
  assert.match(result.stdout, /decisions: 4 rehearsal records for 3 source records/)
  assert.match(result.stdout, /NATIVE CORPUS REHEARSAL FAILED/)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
})

test('the passing audit writes a deterministic report for every tracked domain', () => {
  const store = root()
  const reports = path.join(temp, 'reports-deterministic')
  const first = run('--root', store, '--report', reports)
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`)
  const tenantDir = path.join(reports, 'rehearsal-reports', 'tenant-rehearsal')
  const files = readdirSync(tenantDir)
  assert.equal(files.length, 1, 'one passing audit writes one report')
  const id = files[0].replace(/\.json$/, '')
  assert.match(id, /^rehearsal-[0-9a-f]{16}$/)
  assert.match(first.stdout, new RegExp(`^report: ${id} written for tenant-rehearsal$`, 'm'))

  const bytes = readFileSync(path.join(tenantDir, files[0]), 'utf8')
  const artifact = JSON.parse(bytes)
  assert.equal(artifact.version, 1)
  assert.equal(artifact.tenantId, 'tenant-rehearsal')
  assert.deepEqual(artifact.domains.map((row) => row.domain), domainLines(first.stdout).map((row) => row.domain))
  assert.equal(artifact.domains.length, 20, 'every tracked domain is in the report')
  assert.deepEqual(artifact.absentFields, [])
  const [totalCount, totalDigestValue] = totalDigest(first.stdout)
  assert.equal(artifact.total.count, Number(totalCount))
  assert.equal(artifact.total.digest, totalDigestValue)
  for (const row of artifact.domains) {
    const printed = domainLines(first.stdout).find((line) => line.domain === row.domain)
    assert.equal(row.count, printed.count, `${row.domain} count matches the printed audit`)
    assert.equal(row.count, row.sourceCount)
    assert.equal(row.digest, printed.digest)
    assert.equal(row.digest, row.sourceDigest)
  }

  // The same data writes the same file and the same bytes.
  const second = run('--root', store, '--report', reports)
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(readdirSync(tenantDir), files)
  assert.equal(readFileSync(path.join(tenantDir, files[0]), 'utf8'), bytes)
})

test('a failing audit writes no report', () => {
  const store = root()
  const reports = path.join(temp, 'reports-failing')
  const tenant = 'tenant-rehearsal'
  assert.equal(run('--root', store, '--tenant', tenant).status, 0)
  mkdirSync(path.join(store, tenant, 'decision'), { recursive: true })
  writeFileSync(
    path.join(store, tenant, 'decision', 'decision-rogue.json'),
    JSON.stringify({ id: 'decision-rogue', type: 'decision', tenantId: tenant, fields: { title: 'rogue' }, createdAt: '2026-06-01T00:00:00.000Z', updatedAt: '2026-06-01T00:00:00.000Z' }),
  )
  const failed = run('--root', store, '--tenant', tenant, '--report', reports)
  assert.equal(failed.status, 1)
  assert.equal(existsSync(path.join(reports, 'rehearsal-reports')), false, 'a failed audit publishes nothing')
})

test('a read-only audit of populated storage reports identical counts and digests without changing a byte', () => {
  const store = root()
  const tenant = 'tenant-rehearsal'
  assert.equal(run('--root', store, '--tenant', tenant).status, 0)
  const before = tree(store)

  for (const flag of ['--read-only', '--dry-run']) {
    const result = run('--root', store, '--tenant', tenant, flag)
    assert.equal(result.status, 0, `${flag}: ${result.stdout}${result.stderr}`)
    assert.match(result.stdout, /^mode: read-only \(no writes, no directory creation\)$/m)
    assert.match(result.stdout, /^read-only repeat: identical counts and digests \(stable, 0 writes\); 0 writes, written storage untouched$/m)
    assert.match(result.stdout, /NATIVE CORPUS REHEARSAL OK: 20 domains, 77 records/)
    const domains = domainLines(result.stdout)
    assert.equal(domains.length, 20)
    for (const row of domains) {
      assert.equal(row.count, row.sourceCount)
      assert.equal(row.digest, row.sourceDigest)
      assert.equal(row.relation, '=')
    }
    assert.deepEqual(tree(store), before, `${flag} must not create, remove or rewrite any record`)
  }
})

test('a read-only audit of an absent root reports empty counts and never creates the directory', () => {
  const missing = path.join(temp, 'read-only-missing-store')
  const result = run('--root', missing, '--read-only')
  assert.equal(result.status, 1)
  assert.equal(existsSync(missing), false, 'read-only must not create its store root')
  assert.match(result.stdout, /^mode: read-only \(no writes, no directory creation\)$/m)
  assert.match(result.stdout, /read-only audit: store root does not exist/)
  assert.match(result.stdout, /^domain organization: source 1, rehearsal 0, digest sha256:[0-9a-f]{64} != source /m)
  assert.match(result.stdout, /^total: 0 records, digest sha256:[0-9a-f]{64}$/m)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
  assert.match(result.stdout, /This is not a pass/)
})

test('read-only refuses --report before creating a store or a report directory', () => {
  const store = path.join(temp, 'read-only-report-store')
  const reports = path.join(temp, 'read-only-report-out')
  const result = run('--root', store, '--read-only', '--report', reports)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /--report writes a file, so it cannot be used with --read-only/)
  assert.equal(existsSync(store), false)
  assert.equal(existsSync(reports), false)
})

test('legacy Sanity selectors are refused before touching storage or writing a report', () => {
  const selectors = [
    'QUICKSILVER_ENTITY_SOURCE',
    'QUICKSILVER_DECISION_SOURCE',
    'QUICKSILVER_OPERATOR_STORE',
    ['QUICKSILVER', 'SHADOW', 'STORE'].join('_'),
    'QUICKSILVER_SEED_SOURCE',
    'QUICKSILVER_CONTENT_SOURCE',
    'QUICKSILVER_CMS_STORE',
  ]
  for (const name of selectors) {
    const store = path.join(temp, `refused-${name}`)
    const reports = path.join(temp, `refused-report-${name}`)
    const result = runWith({ [name]: 'sanity' }, '--root', store, '--report', reports)
    assert.equal(result.status, 2, `${name}: ${result.stdout}${result.stderr}`)
    assert.match(result.stderr, new RegExp(`${name}=sanity is retired`))
    assert.match(result.stderr, /This is not a pass/)
    assert.equal(existsSync(store), false, `${name} must be refused before the root is created`)
    assert.equal(existsSync(reports), false, `${name} must not write a report`)
  }
})

test('a legacy selector leaves an already populated native store untouched', () => {
  const store = root()
  assert.equal(run('--root', store).status, 0)
  const before = tree(store)
  const result = runWith({ QUICKSILVER_CMS_SOURCE: 'sanity' }, '--root', store)
  assert.equal(result.status, 2)
  assert.match(result.stderr, /QUICKSILVER_CMS_SOURCE=sanity is retired/)
  assert.deepEqual(tree(store), before)
})

test('a missing root is invalid input, not a pass', () => {
  const result = run()
  assert.equal(result.status, 2)
  assert.match(result.stderr, /needs --root/)
  assert.match(result.stderr, /This is not a pass/)
})

test('a root that cannot be opened as a store fails closed', () => {
  const notADirectory = path.join(temp, 'not-a-store')
  writeFileSync(notADirectory, 'not a store directory')

  const result = run('--root', notADirectory)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /NATIVE CORPUS REHEARSAL FAILED \(store\)/)
  assert.match(result.stderr, /This is not a pass/)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)

  const readOnly = run('--root', notADirectory, '--read-only')
  assert.equal(readOnly.status, 1)
  assert.match(readOnly.stderr, /--root is not a directory/)
  assert.doesNotMatch(readOnly.stdout, /NATIVE CORPUS REHEARSAL OK/)
})
