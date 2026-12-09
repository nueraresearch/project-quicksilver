import { randomUUID } from 'node:crypto'
import type { SanityClient } from '@sanity/client'
import { readSource } from './native-host.ts'
import { appendLocalAuthorizationAudit } from './local-authorization-audit.ts'

export interface AuthorizationAuditRecord {
  tenantId: string
  route: string
  permissions: readonly string[]
  actorId?: string
  outcome: 'allow' | 'deny'
  httpStatus: number
  at: string
  decisionCode: string
}

let configuredAppender: ((record: AuthorizationAuditRecord) => Promise<string>) | undefined

/** Inject a durable adapter at the composition boundary (also used by route integration tests). */
export function setAuthorizationAuditAppender(appender: ((record: AuthorizationAuditRecord) => Promise<string>) | undefined): void {
  configuredAppender = appender
}

/**
 * Awaited durable append. Sanity create() gives each event an immutable
 * document ID. When the console is configured to read the native Quicksilver
 * host, the audit record goes to the local JSONL sink instead: a read path that
 * reads the host must not depend on Sanity for its audit trail. A
 * half-configured native host refuses rather than silently using either.
 */
export async function appendAuthorizationDecision(record: AuthorizationAuditRecord, client?: SanityClient): Promise<string> {
  if (!client && configuredAppender) return configuredAppender(record)
  if (!client) {
    const source = readSource()
    if (source.kind === 'native' || source.kind === 'native-local') return appendLocalAuthorizationAudit(record)
    if (source.kind === 'invalid') throw new Error(source.error)
  }
  const id = `authorizationDecisionAudit-${randomUUID()}`
  const target = client ?? (await import('./sanity-client.ts')).getSanityClient('write')
  await target.create({ _id: id, _type: 'authorizationDecisionAudit', ...record, permissions: [...record.permissions] })
  return id
}
