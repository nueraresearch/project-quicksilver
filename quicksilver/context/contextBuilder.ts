/**
 * Deterministic, bounded context for a tenant.
 *
 * Context is assembled from tenant-scoped reads only, ordered by id, and
 * limited per type. The result states what it left out (`truncated`) and lists
 * the exact records that went in (`provenance`), so an agent cannot claim to
 * have read something that was not included.
 */

import { refuse } from '../utils/refusal.ts'
import type { TenantScope } from '../utils/types.ts'
import type { OntologyRepository } from '../repository/index.ts'

/** Section order is fixed so the same data always produces the same context. */
export const CONTEXT_ORDER = [
  'organization',
  'department',
  'objective',
  'capability',
  'policy',
  'workflow',
  'metric',
  'evidence',
  'decision',
] as const

export type ContextType = (typeof CONTEXT_ORDER)[number]

export const DEFAULT_CONTEXT_LIMITS: Readonly<Record<ContextType, number>> = {
  organization: 5,
  department: 25,
  objective: 25,
  capability: 25,
  policy: 25,
  workflow: 10,
  metric: 25,
  evidence: 25,
  decision: 10,
}

export interface ContextOptions {
  limits?: Partial<Record<ContextType, number>>
  /** The clock for `generatedAt`; pass a fixed date for a reproducible context. */
  now?: Date
}

export interface ContextSection {
  type: ContextType
  total: number
  truncated: boolean
  records: Array<{ id: string; fields: Record<string, unknown> }>
}

export interface TenantContext {
  tenantId: string
  generatedAt: string
  sections: ContextSection[]
  provenance: Array<{ type: ContextType; id: string }>
  truncated: boolean
}

export async function buildContextForTenant(
  repository: OntologyRepository,
  scope: TenantScope,
  options: ContextOptions = {},
): Promise<TenantContext> {
  const limits = {} as Record<ContextType, number>
  for (const type of CONTEXT_ORDER) {
    const limit = options.limits?.[type] ?? DEFAULT_CONTEXT_LIMITS[type]
    if (!Number.isInteger(limit) || limit < 0) refuse('invalid-input', `The context limit for ${type} must be a non-negative integer.`)
    limits[type] = limit
  }

  const generatedAt = (options.now ?? repository.now()).toISOString()
  const sections: ContextSection[] = []
  const provenance: TenantContext['provenance'] = []
  let truncated = false

  for (const type of CONTEXT_ORDER) {
    const limit = limits[type]
    if (limit === 0) {
      sections.push({ type, total: 0, truncated: false, records: [] })
      continue
    }
    const records = await repository.list(scope, type)
    const included = records.slice(0, limit).map((record) => ({ id: record.id, fields: record.fields }))
    const isTruncated = records.length > included.length
    if (isTruncated) truncated = true
    sections.push({ type, total: records.length, truncated: isTruncated, records: included })
    for (const record of included) provenance.push({ type, id: record.id })
  }

  return { tenantId: scope.tenantId, generatedAt, sections, provenance, truncated }
}
