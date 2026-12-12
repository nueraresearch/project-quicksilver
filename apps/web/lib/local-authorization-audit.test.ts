import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AUTHORIZATION_AUDIT_PATH_ENV, appendLocalAuthorizationAudit } from './local-authorization-audit.ts'
import { appendAuthorizationDecision, type AuthorizationAuditRecord } from './authorization-audit-store.ts'

const record: AuthorizationAuditRecord = {
  tenantId: 'tenant-northforge',
  route: 'decisions',
  permissions: ['decision:read'],
  actorId: 'entity-founder',
  outcome: 'allow',
  httpStatus: 200,
  at: '2026-12-04T09:00:00.000Z',
  decisionCode: 'authorized',
}

async function auditFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'qs-audit-'))
  return join(dir, 'authorization-audit.jsonl')
}

test('the local audit appends one durable line per record, with unique ids', async () => {
  const file = await auditFile()
  const ids = await Promise.all([
    appendLocalAuthorizationAudit(record, { [AUTHORIZATION_AUDIT_PATH_ENV]: file }),
    appendLocalAuthorizationAudit({ ...record, outcome: 'deny', httpStatus: 403 }, { [AUTHORIZATION_AUDIT_PATH_ENV]: file }),
    appendLocalAuthorizationAudit(record, { [AUTHORIZATION_AUDIT_PATH_ENV]: file }),
  ])

  const lines = (await readFile(file, 'utf8')).trim().split('\n')
  assert.equal(lines.length, 3)
  const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
  assert.equal(new Set(ids).size, 3)
  assert.deepEqual(entries.map((entry) => entry.id), ids)
  assert.deepEqual(entries[0]!.permissions, ['decision:read'])
  assert.equal(entries[1]!.outcome, 'deny')
  assert.equal(JSON.stringify(entries).includes('Bearer'), false)
  assert.equal((await stat(file)).mode & 0o077, 0, 'the audit file is not readable by other users')
})

test('an unset audit path writes to the native data directory instead of dropping the record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-audit-default-'))
  try {
    const id = await appendLocalAuthorizationAudit(record, { QUICKSILVER_NATIVE_DATA_DIR: dir })
    const file = join(dir, 'authorization-audit.jsonl')
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal((JSON.parse(lines[0]!) as { id: string }).id, id)
    assert.equal(statSync(file).mode & 0o077, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an audit path that cannot be written still refuses', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-audit-unwritable-'))
  try {
    const blocker = join(dir, 'not-a-directory')
    writeFileSync(blocker, 'x')
    await assert.rejects(() => appendLocalAuthorizationAudit(record, { [AUTHORIZATION_AUDIT_PATH_ENV]: join(blocker, 'audit.jsonl') }))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a native console appends its guard audit locally, never through the Sanity client', async () => {
  const file = await auditFile()
  const saved = {
    url: process.env.QUICKSILVER_NATIVE_API_URL,
    key: process.env.QUICKSILVER_NATIVE_ASSERTION_KEY,
    path: process.env[AUTHORIZATION_AUDIT_PATH_ENV],
  }
  process.env.QUICKSILVER_NATIVE_API_URL = 'http://127.0.0.1:8788'
  process.env.QUICKSILVER_NATIVE_ASSERTION_KEY = 'native-console-assertion-key-0123456789'
  process.env[AUTHORIZATION_AUDIT_PATH_ENV] = file
  try {
    const id = await appendAuthorizationDecision(record)
    assert.match(id, /^authorizationDecisionAudit-/)
    const lines = (await readFile(file, 'utf8')).trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal((JSON.parse(lines[0]!) as { id: string }).id, id)
  } finally {
    for (const [name, value] of [
      ['QUICKSILVER_NATIVE_API_URL', saved.url],
      ['QUICKSILVER_NATIVE_ASSERTION_KEY', saved.key],
      [AUTHORIZATION_AUDIT_PATH_ENV, saved.path],
    ] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('a native console with no audit path uses the native data directory, never Sanity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qs-audit-native-console-'))
  const saved = {
    url: process.env.QUICKSILVER_NATIVE_API_URL,
    key: process.env.QUICKSILVER_NATIVE_ASSERTION_KEY,
    path: process.env[AUTHORIZATION_AUDIT_PATH_ENV],
    data: process.env.QUICKSILVER_NATIVE_DATA_DIR,
  }
  process.env.QUICKSILVER_NATIVE_API_URL = 'http://127.0.0.1:8788'
  process.env.QUICKSILVER_NATIVE_ASSERTION_KEY = 'native-console-assertion-key-0123456789'
  process.env.QUICKSILVER_NATIVE_DATA_DIR = dir
  delete process.env[AUTHORIZATION_AUDIT_PATH_ENV]
  try {
    const id = await appendAuthorizationDecision(record)
    const lines = readFileSync(join(dir, 'authorization-audit.jsonl'), 'utf8').trim().split('\n')
    assert.equal(lines.length, 1)
    assert.equal((JSON.parse(lines[0]!) as { id: string }).id, id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    for (const [name, value] of [
      ['QUICKSILVER_NATIVE_API_URL', saved.url],
      ['QUICKSILVER_NATIVE_ASSERTION_KEY', saved.key],
      [AUTHORIZATION_AUDIT_PATH_ENV, saved.path],
    ] as const) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})
