/**
 * A durable, Sanity-free sink for the request guard's authorization audit.
 *
 * The guard appends one record per guarded call before it returns, and fails
 * closed when that append fails. On the native read path the console must not
 * reach Sanity for that record either, so the append goes to a local
 * append-only JSONL file named by QUICKSILVER_AUTHORIZATION_AUDIT_PATH.
 *
 * Fail closed: an unset path, an unwritable directory or a short write throws,
 * and the guard answers 503 rather than allowing a read with no audit trail.
 * Writes are serialized so concurrent calls cannot interleave a line.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'

import type { AuthorizationAuditRecord } from './authorization-audit-store.ts'

export const AUTHORIZATION_AUDIT_PATH_ENV = 'QUICKSILVER_AUTHORIZATION_AUDIT_PATH'

let queue: Promise<unknown> = Promise.resolve()

function auditPath(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env[AUTHORIZATION_AUDIT_PATH_ENV]?.trim()
  if (configured === undefined || configured === '') {
    throw new Error(`${AUTHORIZATION_AUDIT_PATH_ENV} is required while the console reads the native Quicksilver host.`)
  }
  return isAbsolute(configured) ? configured : resolve(process.cwd(), configured)
}

/** Append one record and wait for it to reach the file. Returns the entry id. */
export function appendLocalAuthorizationAudit(
  record: AuthorizationAuditRecord,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<string> {
  const run = queue.then(async () => {
    const file = auditPath(env)
    await mkdir(dirname(file), { recursive: true, mode: 0o700 })
    const entry = {
      id: `authorizationDecisionAudit-${randomUUID()}`,
      ...record,
      permissions: [...record.permissions],
    }
    const handle = await open(file, 'a', 0o600)
    try {
      await handle.write(`${JSON.stringify(entry)}\n`)
      await handle.sync()
    } finally {
      await handle.close()
    }
    return entry.id
  })
  // A failed append must not poison the queue for the next caller.
  queue = run.catch(() => undefined)
  return run
}
