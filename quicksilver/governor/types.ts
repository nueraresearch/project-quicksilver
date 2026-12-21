/**
 * Minimum Viable Epistemic Governor — Phase 2, Gate 1 record types.
 *
 * Baseline: docs/governor/PHASE-1-GOVERNANCE-SPEC.md (revision 3, commit
 * 0e81a31). Record type names, state names, and the tenant id follow Sections
 * 2, 3, 4, 5, 6, 8, 9, and 13 as written.
 */

/** The dedicated governor tenant (spec Section 13). */
export const GOVERNOR_TENANT_ID = 'governor'

/**
 * Governor principals (spec Sections 4.2, 9.2, 14). The authority is the bound
 * identity of Jeremy Beebe; the verifier is a distinct principal with no
 * execution or approval permission (Gate 3 uses it; Gate 1 enforces the
 * identity separation).
 */
export const GOVERNOR_PRINCIPALS = {
  authority: 'jeremy-bebe',
  executor: 'governor-executor',
  verifier: 'governor-verifier',
  lifecycle: 'governor-lifecycle',
} as const

/** Lifecycle states from spec Section 8.2, in their written form. */
export const GOVERNOR_STATES = [
  'PROPOSED',
  'QUARANTINED',
  'REJECTED',
  'EVALUATED',
  'AWAITING_AUTHORIZATION',
  'ACCEPTED',
  'EXECUTED',
  'EXECUTION_FAILED',
] as const

export type GovernorState = (typeof GOVERNOR_STATES)[number]

/** Verification outcome values from spec Sections 2 (R3.1), 8.2, 9.2, 13. */
export const VERIFICATION_STATES = [
  'VERIFIED',
  'VERIFICATION_FAILED',
  'VERIFICATION_INCONCLUSIVE',
] as const

export type VerificationState = (typeof VERIFICATION_STATES)[number]

/** The status stored on a proposal record: a lifecycle state or the latest verification event result. */
export type GovernorRecordStatus = GovernorState | VerificationState

/**
 * Hardcoded transition map for the governor lifecycle module (spec Section
 * 8.2). Transition legality is enforced in governor code, never in stored
 * process data. `VERIFICATION_INCONCLUSIVE` is not final: a later conclusive
 * result is appended as a new verification event and becomes the current
 * outcome; the earlier record is never overwritten.
 *
 * Re-evaluation extensions (spec Sections 3.2 phase F and 9.1: "approval
 * invalidated, return to phase B/C for re-evaluation"): `EVALUATED` and
 * `AWAITING_AUTHORIZATION` may re-enter evaluation, and a re-evaluation may
 * end QUARANTINED or REJECTED. These are recorded as new lifecycle events; no
 * earlier event is rewritten.
 */
export const GOVERNOR_TRANSITIONS: Readonly<Record<GovernorRecordStatus, readonly GovernorRecordStatus[]>> = {
  PROPOSED: ['QUARANTINED', 'REJECTED', 'EVALUATED'],
  EVALUATED: ['AWAITING_AUTHORIZATION', 'REJECTED', 'ACCEPTED', 'EVALUATED', 'QUARANTINED'],
  AWAITING_AUTHORIZATION: ['ACCEPTED', 'REJECTED', 'EVALUATED'],
  REJECTED: [],
  QUARANTINED: [],
  ACCEPTED: ['EXECUTED', 'EXECUTION_FAILED'],
  EXECUTED: ['VERIFIED', 'VERIFICATION_FAILED', 'VERIFICATION_INCONCLUSIVE'],
  EXECUTION_FAILED: ['VERIFICATION_FAILED', 'VERIFICATION_INCONCLUSIVE'],
  VERIFIED: [],
  VERIFICATION_FAILED: [],
  VERIFICATION_INCONCLUSIVE: ['VERIFIED', 'VERIFICATION_FAILED'],
}

/** The provenance process definition id (spec Sections 7.2, 8.1). */
export const GOVERNOR_PROCESS_ID = 'governor-decision-lifecycle'

export const GOVERNOR_PROCESS = {
  id: GOVERNOR_PROCESS_ID,
  name: 'Governor Decision Lifecycle',
  version: 1,
  states: [
    ...GOVERNOR_STATES,
    ...VERIFICATION_STATES,
  ],
  transitions: [
    { id: 'quarantine', from: 'PROPOSED', to: 'QUARANTINED', actor: 'system' as const },
    { id: 'reject', from: 'PROPOSED', to: 'REJECTED', actor: 'human' as const },
    { id: 'evaluate', from: 'PROPOSED', to: 'EVALUATED', actor: 'system' as const },
    { id: 'await-authorization', from: 'EVALUATED', to: 'AWAITING_AUTHORIZATION', actor: 'system' as const },
    { id: 'reject-evaluated', from: 'EVALUATED', to: 'REJECTED', actor: 'system' as const },
    { id: 'accept-autonomous', from: 'EVALUATED', to: 'ACCEPTED', actor: 'system' as const },
    { id: 'accept', from: 'AWAITING_AUTHORIZATION', to: 'ACCEPTED', actor: 'human' as const },
    { id: 'reject-awaiting', from: 'AWAITING_AUTHORIZATION', to: 'REJECTED', actor: 'human' as const },
    { id: 'reevaluate', from: 'AWAITING_AUTHORIZATION', to: 'EVALUATED', actor: 'system' as const },
    { id: 'reevaluate-evaluated', from: 'EVALUATED', to: 'EVALUATED', actor: 'system' as const },
    { id: 'quarantine-reevaluated', from: 'EVALUATED', to: 'QUARANTINED', actor: 'system' as const },
    { id: 'execute', from: 'ACCEPTED', to: 'EXECUTED', actor: 'human' as const },
    { id: 'execution-failed', from: 'ACCEPTED', to: 'EXECUTION_FAILED', actor: 'human' as const },
    { id: 'verify', from: 'EXECUTED', to: 'VERIFIED', actor: 'system' as const },
    { id: 'verify-failed', from: 'EXECUTED', to: 'VERIFICATION_FAILED', actor: 'system' as const },
    { id: 'verify-inconclusive', from: 'EXECUTED', to: 'VERIFICATION_INCONCLUSIVE', actor: 'system' as const },
    { id: 'verify-failed-execution', from: 'EXECUTION_FAILED', to: 'VERIFICATION_FAILED', actor: 'system' as const },
    { id: 'verify-inconclusive-execution', from: 'EXECUTION_FAILED', to: 'VERIFICATION_INCONCLUSIVE', actor: 'system' as const },
    { id: 'verify-conclusive', from: 'VERIFICATION_INCONCLUSIVE', to: 'VERIFIED', actor: 'system' as const },
    { id: 'verify-conclusive-failed', from: 'VERIFICATION_INCONCLUSIVE', to: 'VERIFICATION_FAILED', actor: 'system' as const },
  ],
}

/** The authenticated caller, as supplied by the host after it verified the credential. */
export interface VerifiedPrincipal {
  principalId: string
  human: boolean
}

export interface GovernorIdentity {
  tenantId: string
  authorityPrincipalId: string
  soleOperatorId: string
  verifierPrincipalId: string
  executorPrincipalId: string
}

export const DEFAULT_GOVERNOR_IDENTITY: GovernorIdentity = {
  tenantId: GOVERNOR_TENANT_ID,
  authorityPrincipalId: GOVERNOR_PRINCIPALS.authority,
  soleOperatorId: GOVERNOR_PRINCIPALS.authority,
  verifierPrincipalId: GOVERNOR_PRINCIPALS.verifier,
  executorPrincipalId: GOVERNOR_PRINCIPALS.executor,
}

// ---------------------------------------------------------------------------
// Charter (spec Section 4.1)
// ---------------------------------------------------------------------------

export interface CharterScopeEntry {
  resource: string
  operations: string[]
}

export interface CharterAntiGoal {
  id: string
  description: string
  operations: string[]
  resources: string[]
  outcomes?: string[]
}

export interface CharterProtectedResource {
  id: string
  reason: string
}

export interface CharterAuthorizedActor {
  id: string
  role: string
  operations: string[]
}

export interface CharterAuthorizationRequirements {
  requireApprovalAlways: boolean
  requireApprovalForOperations: string[]
  requireApprovalForRiskLevelAtLeast: number | null
}

export interface CharterInput {
  charterId: string
  projectIdentity: string
  authorizedObjective: string
  permittedScope: CharterScopeEntry[]
  antiGoals: CharterAntiGoal[]
  protectedResources: CharterProtectedResource[]
  authorizedActors: CharterAuthorizedActor[]
  authorizationRequirements: CharterAuthorizationRequirements
  escalationConditions: string[]
}

export interface CharterApprovalEvidence {
  justification: string
  soleOperatorOverride: true
}

export interface CharterVersion extends CharterInput {
  version: number
  previousVersionDigest: string | null
  authorityPrincipalId: string
  createdAt: string
  approvedBy: string
  approvalEvidence: CharterApprovalEvidence
  digest: string
}

// ---------------------------------------------------------------------------
// Governance gate (spec Sections 3.1, 5)
// ---------------------------------------------------------------------------

export const GOVERNANCE_RULES = [
  'schema',
  'charter',
  'actor',
  'scope',
  'anti-goal',
  'protected-resource',
  'laundering',
  'preconditions',
] as const

export type GovernanceRule = (typeof GOVERNANCE_RULES)[number]

export interface GovernanceCheck {
  rule: GovernanceRule
  outcome: 'pass' | 'fail' | 'skipped'
  detail?: string
}

export type GovernanceResult = 'ELIGIBLE' | 'INELIGIBLE' | 'AMBIGUOUS' | 'SCHEMA_INVALID'

/** What the lifecycle does with a governance result (spec Section 3.2 combination rule). */
export type GovernanceDisposition = 'PROCEED' | 'REJECT' | 'QUARANTINE'

export interface GovernanceEvaluation {
  result: GovernanceResult
  disposition: GovernanceDisposition
  quarantineReason?: string
  violatedRules: string[]
  checks: GovernanceCheck[]
  evaluatedAt: string
  sequence: number
  digest: string
}

// ---------------------------------------------------------------------------
// Proposal (spec Sections 3.2, 5, 6)
// ---------------------------------------------------------------------------

export interface GovernorProposal {
  id: string
  actorId: string
  capabilityId: string
  policyIds: string[]
  evidenceIds: string[]
  selectedAction: string
  description: string
  operation: string
  targetResource: string
  scope: string
  expectedEffect: string
  preconditions: string[]
  write: boolean
  riskLevel: number
  /** Model output is advisory text only; it is never an input to eligibility or authorization. */
  advisoryText?: string
}

export interface QuarantineResolution {
  actor: string
  reason: string
  timestamp: string
}

export type QuarantineStatus = 'open' | 'resolved-accepted' | 'resolved-rejected'

// ---------------------------------------------------------------------------
// Approval (spec Section 9.1)
// ---------------------------------------------------------------------------

export interface ApprovalInput {
  proposalDigest: string
  charterId: string
  charterVersion: number
  charterDigest: string
  governanceEvaluationDigest: string
  nqcAuthorizationDigest: string
  justification?: string
}

export interface GovernorApprovalBinding {
  proposalId: string
  proposalDigest: string
  charterId: string
  charterVersion: number
  charterDigest: string
  governanceEvaluationDigest: string
  nqcAuthorizationDigest: string
  approverId: string
  justification: string
  soleOperatorOverride: boolean
  timestamp: string
}
