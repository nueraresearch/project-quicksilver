import { randomUUID } from 'node:crypto'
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

/** The minimal write surface an injected audit sink needs. */
export interface AuthorizationAuditClient {
  create(document: Record<string, unknown>): Promise<unknown>
}

let configuredAppender: ((record: AuthorizationAuditRecord) => Promise<string>) | undefined

/** Inject a durable adapter at the composition boundary (also used by route integration tests). */
export function setAuthorizationAuditAppender(appender: ((record: AuthorizationAuditRecord) => Promise<string>) | undefined): void {
  configuredAppender = appender
}

/**
 * Awaited durable append. When the console reads the native Quicksilver host,
 * the audit record goes to the local JSONL sink: a read path that reads the
 * host must not depend on Sanity for its audit trail. A half-configured native
 * host refuses rather than silently using either. The Sanity sink is retired:
 * a console that names the Sanity source refuses instead of writing a Sanity
 * document.
 */
export async function appendAuthorizationDecision(record: AuthorizationAuditRecord, client?: AuthorizationAuditClient): Promise<string> {
  if (!client && configuredAppender) return configuredAppender(record)
  if (!client) {
    const source = readSource()
    if (source.kind === 'native' || source.kind === 'native-local') return appendLocalAuthorizationAudit(record)
    if (source.kind === 'invalid') throw new Error(source.error)
    throw new Error('Authorization audit storage is unavailable: the Sanity audit sink has been retired.')
  }
  const id = `authorizationDecisionAudit-${randomUUID()}`
  await client.create({ _id: id, _type: 'authorizationDecisionAudit', ...record, permissions: [...record.permissions] })
  return id
}
