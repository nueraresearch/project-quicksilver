import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { PASS_LINE, rehearse } from './native-rehearsal-verify.mjs'

// The verify entry is the thing that turns the rehearsal into a regression gate.
// These cases prove it runs the real rehearsal, refuses a zero exit without a
// pass line, reports a changed record, and deletes only the root it made.

const temp = mkdtempSync(path.join(tmpdir(), 'native-rehearsal-verify-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0
function ownedRoot() {
  const dir = path.join(temp, `store-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

test('a fresh temporary root passes and leaves no store behind', () => {
  const before = new Set(readdirSync(tmpdir()))
  const result = rehearse()
  assert.equal(result.status, 0, result.output)
  assert.equal(result.ok, true)
  assert.match(result.output, PASS_LINE)
  assert.match(result.output, /^NATIVE CORPUS REHEARSAL OK: 20 domains, 73 records/m)
  assert.match(result.output, /^domain decisions: source 3, rehearsal 3, digest sha256:[0-9a-f]{64} = source /m)
  assert.match(result.output, /^domain decision.process-definitions: source 1, rehearsal 1, digest sha256:[0-9a-f]{64} = source /m)
  const left = readdirSync(tmpdir()).filter((name) => name.startsWith('qs-native-rehearsal-') && !before.has(name))
  assert.deepEqual(left, [], 'a verify run removes the temporary store it created')
})

test('a zero exit without the pass line is refused', () => {
  const result = rehearse({ spawn: () => ({ status: 0, stdout: 'nothing ran\n', stderr: '' }) })
  assert.equal(result.status, 0)
  assert.equal(result.ok, false, 'exit 0 alone is not a pass')
})

test('a nonzero exit is a failure even when the pass line is present', () => {
  const result = rehearse({
    spawn: () => ({ status: 1, stdout: 'NATIVE CORPUS REHEARSAL OK: 19 domains, 61 records, digest sha256:' + '0'.repeat(64) + ', absent fields: 0.\n', stderr: '' }),
  })
  assert.equal(result.ok, false)
})

test('a changed record reaches the entry as a count or digest failure', () => {
  const store = ownedRoot()
  const first = rehearse({ root: store })
  assert.equal(first.ok, true, first.output)
  const file = path.join(store, 'tenant-rehearsal', 'entity', 'entity-cnc-2.json')
  const stored = JSON.parse(readFileSync(file, 'utf8'))
  stored.fields.name = 'CNC 2 (edited outside the corpus)'
  writeFileSync(file, JSON.stringify(stored))

  const failed = rehearse({ root: store })
  assert.equal(failed.status, 1)
  assert.equal(failed.ok, false)
  assert.match(failed.output, /!= source/)
  assert.doesNotMatch(failed.output, /NATIVE CORPUS REHEARSAL OK/)
})

test('a root the caller owns is never deleted, even when the run fails', () => {
  const notADirectory = path.join(temp, 'not-a-store')
  writeFileSync(notADirectory, 'not a store directory')
  const result = rehearse({ root: notADirectory })
  assert.equal(result.status, 1)
  assert.equal(result.ok, false)
  assert.match(result.output, /NATIVE CORPUS REHEARSAL FAILED \(store\)/)
  assert.equal(existsSync(notADirectory), true, 'the entry deletes only a root it created')
})
