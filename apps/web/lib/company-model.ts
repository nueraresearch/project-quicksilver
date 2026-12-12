/**
 * The console's backend-neutral company-model views.
 *
 * One shape for both read sources. The Sanity adapter and the native adapter
 * fill the same fields, and a conformance test runs both. Anything a source
 * genuinely cannot serve is null (or absent) and labelled in the UI — never
 * synthesized from an id or copied from another source.
 */

/** The directory is bounded: the first 500 entities by name are served. */
export const ENTITY_DIRECTORY_LIMIT = 500

export type ReadSourceName = 'native' | 'sanity'

export interface Viewer {
  id: string
  /** True only for the configured sole operator, who may approve with a written reason. */
  soleOperator: boolean
}

/** What a caller supplies when reading a decision; each source decides what it can honor. */
export interface ReadViewer {
  id: string
}

export interface DecisionRow {
  id: string
  title: string
  action: string | null
  status: string
  riskLevel: number | null
  requiredApproval: boolean
  safetyDecision: string | null
  requestedBy: string | null
  createdAt: string | null
  kind: string | null
}

export interface DecisionList {
  observedAt: string
  hasMore: boolean
  counts: Record<string, number>
  decisions: DecisionRow[]
  source: ReadSourceName
}

/**
 * One decision in full. The fields native records do not carry yet (policy
 * snapshot, action fingerprint, risk arithmetic, kernel explanation, evidence
 * titles, process history) are absent or null for the native source and
 * labelled as Sanity-only in the detail view.
 */
export interface DecisionDetail {
  id: string
  question?: string | null
  selectedAction?: string | null
  reasoningSummary?: string | null
  constraints?: string[] | null
  riskLevel?: number | null
  requiredApproval?: boolean
  status?: string
  safetyDecision?: string | null
  requestedBy?: string | null
  proposedBy?: string | null
  actorId?: string | null
  approvedByName?: string | null
  createdAt?: string | null
  executedAt?: string | null
  kind?: string | null
  observedDeviation?: unknown
  policyChecks?: unknown
  policyResolutions?: unknown
  evidenceTitles?: Array<string | null> | null
  reviewerNotes?: unknown
  evaluation?: unknown
  why?: unknown
  processName?: string | null
  processVersion?: string | null
  processHistory?: unknown
  approvalFingerprint?: string | null
  policyChanged?: boolean
  viewer: Viewer
  source: ReadSourceName
  /** Source-specific fields the console already renders (for example a Sanity document's extras). */
  [field: string]: unknown
}

export interface EntityRow {
  id: string
  name: string
  entityType: string
  availability?: string | null
  riskProfile?: number | null
  costProfile?: string | null
  department?: string | null
  reportsTo?: { id: string; name: string } | null
  capabilities?: Array<{ id: string; name: string }>
}

export interface CapabilityRow {
  id: string
  name: string
  resource: string | null
  action: string | null
  riskLevel: number | null
  authorizedEntities: number
}

export interface Company {
  total: number
  entities: EntityRow[]
  truncated: boolean
  /** Empty for a source that does not serve capabilities instead of omitting the field. */
  capabilities: CapabilityRow[]
  source: ReadSourceName
}

export interface DecisionListQuery {
  statuses: readonly string[]
  limit: number
  before?: string
}

/**
 * The console's one read boundary. Every page reads through this, and each
 * method is implemented once per source. Routes never branch on the source.
 */
export interface CompanyModelReads {
  readonly source: ReadSourceName
  listDecisions(query: DecisionListQuery): Promise<DecisionList>
  /** Null when the decision does not exist in this source. */
  getDecision(id: string, viewer: ReadViewer): Promise<DecisionDetail | null>
  listCompany(): Promise<Company>
}
