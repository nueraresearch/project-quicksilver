import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

// The backup command is the native replacement for a Sanity export. These cases
// run it against a store seeded by the real rehearsal, then prove the counts and
// digests reconcile, a second run is identical, restore is idempotent and
// tenant-scoped, and a tampered or unreadable file fails instead of passing.

const backupScript = path.resolve('scripts/native-backup.ts')
const rehearsalScript = path.resolve('scripts/native-migration-rehearsal-native.ts')
const temp = mkdtempSync(path.join(tmpdir(), 'native-backup-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0
function workspace() {
  const dir = path.join(temp, `case-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const node = (script, args) =>
  spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', script, ...args], {
    encoding: 'utf8',
    cwd: process.cwd(),
  })

function seed(store) {
  const result = node(rehearsalScript, ['--root', store])
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`)
  return store
}

function total(output) {
  const match = /^total: (\d+) records, digest (sha256:[0-9a-f]{64})$/m.exec(output)
  assert.ok(match, `no total line in ${output}`)
  return { count: Number(match[1]), digest: match[2] }
}

test('a backup prints per-domain counts and digests that verify', () => {
  const dir = workspace()
  const store = seed(path.join(dir, 'store'))
  const out = path.join(dir, 'backup.json')

  const backup = node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal', '--out', out])
  assert.equal(backup.status, 0, `${backup.stdout}${backup.stderr}`)
  assert.match(backup.stdout, /^domains: 68$/m)
  assert.match(backup.stdout, /^domain entity: 18 records, digest sha256:[0-9a-f]{64}$/m)
  assert.match(backup.stdout, /^domain decision: 3 records, digest sha256:[0-9a-f]{64}$/m)
  // Audit and revision rows are part of the backup, not skipped.
  assert.match(backup.stdout, /^domain qs_content_revisions: 5 records, digest sha256:[0-9a-f]{64}$/m)
  assert.match(backup.stdout, /^empty domains: 53 with 0 records each$/m)
  assert.equal(total(backup.stdout).count, 66)
  assert.match(backup.stdout, /NATIVE CMS BACKUP OK: 68 domains, 66 records/)

  // Every C1 table is listed in the file, including the ones that hold no rows.
  const file = JSON.parse(readFileSync(out, 'utf8'))
  const domains = new Set(file.domains.map((domain) => domain.domain))
  for (const table of ['qs_authorization_decision_audits', 'qs_decision_events', 'qs_content_revisions', 'qs_money_entries']) {
    assert.ok(domains.has(table), `the backup lists ${table}`)
  }

  const verify = node(backupScript, ['verify', '--backup', out])
  assert.equal(verify.status, 0, `${verify.stdout}${verify.stderr}`)
  assert.deepEqual(total(verify.stdout), total(backup.stdout))
})

test('a second backup of the same store is byte-identical', () => {
  const dir = workspace()
  const store = seed(path.join(dir, 'store'))
  const first = path.join(dir, 'first.json')
  const second = path.join(dir, 'second.json')

  assert.equal(node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal', '--out', first]).status, 0)
  assert.equal(node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal', '--out', second]).status, 0)
  assert.equal(readFileSync(second, 'utf8'), readFileSync(first, 'utf8'), 'the backup file carries no clock or ordering drift')
})

test('restore lands every row in a fresh store and is idempotent', () => {
  const dir = workspace()
  const store = seed(path.join(dir, 'store'))
  const out = path.join(dir, 'backup.json')
  const backup = node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal', '--out', out])
  assert.equal(backup.status, 0, backup.stderr)

  const target = path.join(dir, 'restored')
  const first = node(backupScript, ['restore', '--root', target, '--backup', out])
  assert.equal(first.status, 0, `${first.stdout}${first.stderr}`)
  assert.match(first.stdout, /^written: 66 record\(s\); already present: 0$/m)
  assert.deepEqual(total(first.stdout), total(backup.stdout))

  const again = node(backupScript, ['restore', '--root', target, '--backup', out])
  assert.equal(again.status, 0, `${again.stdout}${again.stderr}`)
  assert.match(again.stdout, /^written: 0 record\(s\); already present: 66$/m)
  assert.deepEqual(total(again.stdout), total(backup.stdout))

  // A backup of the restored store equals the original backup.
  const roundTrip = path.join(dir, 'round-trip.json')
  const rebackup = node(backupScript, ['backup', '--root', target, '--tenant', 'tenant-rehearsal', '--out', roundTrip])
  assert.equal(rebackup.status, 0, rebackup.stderr)
  assert.deepEqual(total(rebackup.stdout), total(backup.stdout))
  assert.equal(readFileSync(roundTrip, 'utf8'), readFileSync(out, 'utf8'))
})

test('a backup stays inside one tenant and a foreign restore target is refused', () => {
  const dir = workspace()
  const store = seed(path.join(dir, 'store'))
  const out = path.join(dir, 'backup.json')
  const backup = node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal', '--out', out])
  assert.equal(backup.status, 0, backup.stderr)

  // The rehearsal also seeds tenant-rehearsal-other under namespaced ids.
  assert.doesNotMatch(readFileSync(out, 'utf8'), /-isolation/)

  const other = node(backupScript, ['restore', '--root', path.join(dir, 'restored'), '--backup', out, '--tenant', 'tenant-other'])
  assert.equal(other.status, 2)
  assert.match(other.stderr, /belongs to tenant-rehearsal, not tenant-other/)

  // The empty third tenant backs up as zero records, not as another tenant's rows.
  const empty = node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal-empty', '--out', path.join(dir, 'empty.json')])
  assert.equal(empty.status, 0, empty.stderr)
  assert.equal(total(empty.stdout).count, 0)
})

test('a tampered backup fails verification and restore', () => {
  const dir = workspace()
  const store = seed(path.join(dir, 'store'))
  const out = path.join(dir, 'backup.json')
  assert.equal(node(backupScript, ['backup', '--root', store, '--tenant', 'tenant-rehearsal', '--out', out]).status, 0)

  const file = JSON.parse(readFileSync(out, 'utf8'))
  const domain = file.domains.find((entry) => entry.domain === 'entity')
  domain.records[0].content.name = 'Tampered name'
  writeFileSync(out, JSON.stringify(file, null, 2))

  const verify = node(backupScript, ['verify', '--backup', out])
  assert.equal(verify.status, 1)
  assert.match(verify.stdout, /entity: the file digest does not match its records/)
  assert.match(verify.stdout, /This is not a pass/)

  const restore = node(backupScript, ['restore', '--root', path.join(dir, 'restored'), '--backup', out])
  assert.equal(restore.status, 1)
  assert.match(restore.stdout, /NATIVE CMS RESTORE FAILED/)
  assert.doesNotMatch(restore.stdout, /RESTORE OK/)
})

test('a root that cannot be opened as a store fails closed', () => {
  const dir = workspace()
  const notADirectory = path.join(dir, 'not-a-store')
  writeFileSync(notADirectory, 'not a store directory')

  const result = node(backupScript, ['backup', '--root', notADirectory, '--tenant', 'tenant-rehearsal', '--out', path.join(dir, 'out.json')])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /NATIVE CMS BACKUP FAILED \(store\)/)
  assert.match(result.stderr, /This is not a pass/)
})

test('missing arguments are invalid input, not a pass', () => {
  const result = node(backupScript, ['backup', '--root', temp])
  assert.equal(result.status, 2)
  assert.match(result.stderr, /needs --tenant/)
  assert.match(result.stderr, /This is not a pass/)
})

test('the backup path holds no Sanity client, GROQ or write token', () => {
  const source = readFileSync(backupScript, 'utf8')
  for (const token of ['@sanity' + '/client', 'getSanity' + 'Client', 'SANITY_' + 'WRITE_TOKEN', '*[_' + 'type']) {
    assert.ok(!source.includes(token), `scripts/native-backup.ts must not contain ${token}`)
  }
})
