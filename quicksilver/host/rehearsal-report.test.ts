import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  REHEARSAL_REPORT_DIR,
  getRehearsalReport,
  listRehearsalReports,
  rehearsalReportId,
  writeRehearsalReport,
} from './rehearsal-report.ts'

const roots: string[] = []
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qs-rehearsal-report-'))
  roots.push(dir)
  return dir
}

const digestOf = (seed: string): string => `sha256:${seed.repeat(64).slice(0, 64)}`

function input(tenantId: string, count = 2, seed = 'a') {
  return {
    tenantId,
    domains: [
      { domain: 'decisions', count, digest: digestOf(seed), sourceCount: 2, sourceDigest: digestOf('a'), fields: ['title', 'status'] },
      { domain: 'operator.reviews', count: 1, digest: digestOf(seed), sourceCount: 1, sourceDigest: digestOf('a'), fields: ['title'] },
    ],
    total: { count: count + 1, digest: digestOf(seed === 'a' ? 'b' : 'c') },
  }
}

function refusalCode(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return String((error as { code?: unknown }).code)
  }
  return 'none'
}

test('the report id is the content digest, so unchanged data is one report', () => {
  const digest = `sha256:${'0'.repeat(64)}`
  assert.match(rehearsalReportId('tenant-a', digest), /^rehearsal-[0-9a-f]{16}$/)
  assert.notEqual(rehearsalReportId('tenant-a', digest), rehearsalReportId('tenant-b', digest), 'equal content in two tenants is two ids')
  const dir = root()
  const first = writeRehearsalReport(dir, input('tenant-a'))
  const second = writeRehearsalReport(dir, input('tenant-a'))
  assert.equal(first.id, second.id)
  assert.equal(first.path, second.path)
  const files = readdirSync(join(dir, REHEARSAL_REPORT_DIR, 'tenant-a'))
  assert.deepEqual(files, [`${first.id}.json`], 'a repeated identical report leaves one file')
  const bytes = readFileSync(first.path, 'utf8')
  assert.equal(bytes, readFileSync(second.path, 'utf8'))
})

test('changed data changes the digest and the id, and both reports stay readable', () => {
  const dir = root()
  const before = writeRehearsalReport(dir, input('tenant-a'))
  const after = writeRehearsalReport(dir, { ...input('tenant-a', 3, 'd'), total: { count: 4, digest: digestOf('e') } })
  assert.notEqual(before.id, after.id)
  const listed = listRehearsalReports(dir, 'tenant-a')
  assert.deepEqual(listed.map((row) => row.id).sort(), [before.id, after.id].sort())
  assert.equal(listed.find((row) => row.id === after.id)?.total.count, 4)
  assert.equal(getRehearsalReport(dir, 'tenant-a', after.id).domains[0]?.count, 3)
})

test('each report carries every domain count and digest, with no field silently dropped', () => {
  const dir = root()
  const { id } = writeRehearsalReport(dir, input('tenant-a'))
  const report = getRehearsalReport(dir, 'tenant-a', id)
  assert.equal(report.version, 1)
  assert.deepEqual(report.domains.map((row) => row.domain), ['decisions', 'operator.reviews'])
  assert.deepEqual(report.domains.map((row) => row.count), [2, 1])
  assert.match(report.domains[0]!.digest, /^sha256:[0-9a-f]{64}$/)
  assert.equal(report.total.count, 3)
  assert.deepEqual(report.absentFields, [])

  const partial = writeRehearsalReport(dir, {
    ...input('tenant-a'),
    domains: [{ ...input('tenant-a').domains[0]!, absentFields: ['effect'] }],
  })
  assert.deepEqual(getRehearsalReport(dir, 'tenant-a', partial.id).absentFields, ['decisions.effect'])
})

test('another tenant\'s report id refuses tenant-mismatch and an unknown id refuses unknown-record', () => {
  const dir = root()
  const { id } = writeRehearsalReport(dir, input('tenant-a'))
  writeRehearsalReport(dir, input('tenant-b', 1, 'd'))
  assert.deepEqual(listRehearsalReports(dir, 'tenant-b').map((row) => row.tenantId), ['tenant-b'])
  assert.equal(listRehearsalReports(dir, 'tenant-c').length, 0)
  assert.equal(refusalCode(() => getRehearsalReport(dir, 'tenant-b', id)), 'tenant-mismatch')
  assert.equal(refusalCode(() => getRehearsalReport(dir, 'tenant-b', 'rehearsal-0000000000000000')), 'unknown-record')
  assert.equal(refusalCode(() => getRehearsalReport(dir, 'tenant-b', '../../etc/passwd')), 'unknown-record')
})

test('a malformed report fails closed instead of reading as empty', () => {
  const dir = root()
  const { id } = writeRehearsalReport(dir, input('tenant-a'))
  mkdirSync(join(dir, REHEARSAL_REPORT_DIR, 'tenant-a'), { recursive: true })
  writeFileSync(join(dir, REHEARSAL_REPORT_DIR, 'tenant-a', `${id}.json`), '{"version":1}')
  assert.equal(refusalCode(() => getRehearsalReport(dir, 'tenant-a', id)), 'store-failure')
})
