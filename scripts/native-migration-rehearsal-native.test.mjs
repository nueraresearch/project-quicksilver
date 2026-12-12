import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  assert.equal(domains.length, 14, 'expected every ontology and operator domain')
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
    'operator.commitments',
    'operator.scheduled-items',
    'operator.reviews',
    'operator.metrics',
    'operator.experiments',
  ])
  assert.equal(domains.reduce((sum, row) => sum + row.sourceCount, 0), 58)
  for (const row of domains) {
    assert.match(row.digest, /^sha256:[0-9a-f]{64}$/)
    // Every source row landed: same count, same digest, no field absent.
    assert.equal(row.count, row.sourceCount, `${row.domain} rehearsal count equals the source count`)
    assert.equal(row.digest, row.sourceDigest, `${row.domain} rehearsal digest equals the source digest`)
    assert.equal(row.relation, '=', `${row.domain} reports a match`)
  }
  assert.match(result.stdout, /^absent fields: none across 14 domains$/m)
  assert.match(result.stdout, /corpus: 58 source records in 14 domains/)
  assert.match(result.stdout, /second run: identical counts and digests \(idempotent, no duplicates\)/)
  assert.match(result.stdout, /tenant isolation: second tenant matches under namespaced ids, primary unchanged; third tenant empty/)
  assert.match(result.stdout, /sanity: no Sanity client, GROQ or write token in the rehearsal or seed path/)
  assert.match(result.stdout, /NATIVE CORPUS REHEARSAL OK: 14 domains, 58 records/)
})

test('a second invocation over the same store reports the identical digest', () => {
  const store = root()
  const first = run('--root', store)
  assert.equal(first.status, 0, first.stderr)
  const second = run('--root', store)
  assert.equal(second.status, 0, second.stderr)
  assert.deepEqual(totalDigest(second.stdout), totalDigest(first.stdout))
  assert.deepEqual(domainLines(second.stdout), domainLines(first.stdout))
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
  assert.match(result.stdout, /decisions: 2 rehearsal records for 1 source records/)
  assert.match(result.stdout, /NATIVE CORPUS REHEARSAL FAILED/)
  assert.doesNotMatch(result.stdout, /NATIVE CORPUS REHEARSAL OK/)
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
})
