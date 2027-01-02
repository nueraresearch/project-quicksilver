/**
 * Shared types for the Quicksilver CMS Module: the Quicksilver-owned backend
 * that replaces Sanity as the project's default content and company-model
 * store.
 *
 * Tenant identity is never a record input. It comes from the authenticated
 * `TenantScope` a caller passes to every repository and engine call.
 */

export type TenantId = string

export const ONTOLOGY_TYPES = [
  'organization',
  'department',
  'entity',
  'capability',
  'policy',
  'objective',
  'workflow',
  'evidence',
  'decision',
  'metric',
  // Phase 2 governor record types (spec Section 13). They live only in the
  // dedicated `governor` tenant and do not change existing tenant behavior.
  'charter',
  'quarantine',
  'intent-refusal',
  'governor-proposal',
  'governor-approval',
  'execution',
  'verification',
] as const

export type OntologyType = (typeof ONTOLOGY_TYPES)[number]

/** Internal per-write recovery token stored at the top level of a governed record file. */
export interface AppliedWriteToken {
  attemptId: string
  index: number
  fieldsDigest: string
}

/** A stored record. `fields` holds the schema attributes, with relation fields as id strings. */
export interface OntologyRecord {
  id: string
  type: OntologyType
  tenantId: TenantId
  fields: Record<string, unknown>
  createdAt: string
  updatedAt: string
  /** Native write revision. Omitted on legacy in-memory records until written through the repository. */
  recordRev?: number
  /** Internal recovery token. Stripped from `get` and `list`; never returned to API callers. */
  appliedWrite?: AppliedWriteToken
}

/** A record a caller asks to write. It cannot name a tenant; the scope does. */
export interface NewOntologyRecord {
  id: string
  type: OntologyType
  fields: Record<string, unknown>
  /** Optional conditional write revision; must equal the stored revision or 0 for a new record. */
  expectedRev?: number
}

/**
 * The authenticated caller. `tenantId` scopes every read and write;
 * `principalId` is recorded in audit trails. Authority is never read from a
 * record or a request body.
 */
export interface TenantScope {
  tenantId: TenantId
  principalId: string
}

export const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,62}$/i
export const RECORD_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{1,126}$/i
