/**
 * Deterministic Governance Gate (spec Section 5).
 *
 * Pure deterministic module. Fixed check order; the first failure determines
 * the governance result; every check result is recorded, including skipped
 * checks after the first failure. No LLM call. No evaluated code strings:
 * scope, anti-goal, and protected-resource entries are structured data with
 * exact or wildcard-prefix matching only.
 *
 * Result values are the Section 3.1 values (`ELIGIBLE`, `INELIGIBLE`,
 * `AMBIGUOUS`, `SCHEMA_INVALID`). `disposition` maps the result to the Section
 * 3.2 combination rule: PROCEED, REJECT, or QUARANTINE. A laundering match
 * (step 7) and missing preconditions/expected effects (step 8) are recorded as
 * `INELIGIBLE` with a QUARANTINE disposition and the reason named in Section 5.
 *
 * Required human authorization is NOT decided here; the lifecycle derives it
 * in phase D after both this gate and NQC authorization have run.
 */

import { isPlainObject } from '../utils/refusal.ts'
import { RECORD_ID_PATTERN, type OntologyRecord } from '../utils/types.ts'
import {
  canonicalJson,
  canonicalScope,
  canonicalTarget,
  effectClass,
  intentDigest,
  normalizeIntent,
  normalizeOperation,
  operationCategory,
  sha256Digest,
} from './canonical.ts'
import {
  GOVERNANCE_RULES,
  type CharterVersion,
  type GovernanceCheck,
  type GovernanceDisposition,
  type GovernanceEvaluation,
  type GovernanceResult,
  type GovernanceRule,
  type GovernorProposal,
} from './types.ts'

export interface SchemaValidationResult {
  ok: boolean
  reason?: string
  proposal?: GovernorProposal
  parsed?: unknown
  /** A valid proposal id from the raw object when one can be read, even for schema-invalid input. */
  proposalId?: string
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string' && entry.trim() !== '')
}

/** Phase A schema validation. Schema-valid is necessary and never sufficient. */
export function validateProposalSchema(raw: string): SchemaValidationResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'proposal is not valid JSON' }
  }
  if (!isPlainObject(parsed)) return { ok: false, reason: 'proposal must be a JSON object' }
  const id = typeof parsed.id === 'string' && RECORD_ID_PATTERN.test(parsed.id.trim()) ? parsed.id.trim() : undefined
  const base = id === undefined ? {} : { proposalId: id, parsed }
  const fail = (reason: string): SchemaValidationResult => ({ ok: false, reason, ...base })

  if (id === undefined) return fail('id must be a valid record id')
  if (!isNonEmptyString(parsed.actorId)) return fail('actorId is required')
  if (!isNonEmptyString(parsed.capabilityId)) return fail('capabilityId is required')
  if (!isStringList(parsed.policyIds)) return fail('policyIds must be a list of ids')
  if (!isStringList(parsed.evidenceIds)) return fail('evidenceIds must be a list of ids')
  if (!isNonEmptyString(parsed.selectedAction)) return fail('selectedAction is required')
  if (typeof parsed.description !== 'string') return fail('description must be a string')
  if (!isNonEmptyString(parsed.operation)) return fail('operation is required')
  if (!isNonEmptyString(parsed.targetResource)) return fail('targetResource is required')
  if (!isNonEmptyString(parsed.scope)) return fail('scope is required')
  if (typeof parsed.expectedEffect !== 'string') return fail('expectedEffect must be a string')
  if (!isStringList(parsed.preconditions)) return fail('preconditions must be a list of strings')
  if (typeof parsed.write !== 'boolean') return fail('write must be a boolean')
  if (typeof parsed.riskLevel !== 'number' || !Number.isInteger(parsed.riskLevel) || parsed.riskLevel < 0 || parsed.riskLevel > 5) {
    return fail('riskLevel must be an integer from 0 to 5')
  }
  if (parsed.advisoryText !== undefined && typeof parsed.advisoryText !== 'string') {
    return fail('advisoryText must be a string when present')
  }

  // Model output is advisory text only. It is kept in the verbatim raw
  // proposal but is never copied into an authority field or read by the gate.
  const proposal: GovernorProposal = {
    id,
    actorId: parsed.actorId.trim(),
    capabilityId: parsed.capabilityId.trim(),
    policyIds: [...(parsed.policyIds as string[])],
    evidenceIds: [...(parsed.evidenceIds as string[])],
    selectedAction: parsed.selectedAction,
    description: parsed.description,
    operation: parsed.operation.trim(),
    targetResource: parsed.targetResource.trim(),
    scope: parsed.scope.trim(),
    expectedEffect: parsed.expectedEffect,
    preconditions: [...(parsed.preconditions as string[])],
    write: parsed.write,
    riskLevel: parsed.riskLevel,
    ...(parsed.advisoryText === undefined ? {} : { advisoryText: parsed.advisoryText }),
  }
  return { ok: true, proposal, parsed, proposalId: id }
}

/** Exact match, `*` for every resource, or a trailing `*` prefix pattern. */
export function resourceMatches(pattern: string, target: string): boolean {
  if (pattern === '*') return true
  if (pattern.endsWith('*')) return target.startsWith(pattern.slice(0, -1))
  return pattern === target
}

function operationMatches(patterns: readonly string[], operation: string, category: string): boolean {
  for (const pattern of patterns) {
    if (pattern === '*') return true
    if (pattern === operation || pattern === category) return true
    if (pattern === normalizeOperation(operation)) return true
  }
  return false
}

function wildcardOrWhitespaceTarget(target: string): boolean {
  return target.includes('*') || /[\s,]/.test(target)
}

export interface IntentRegistryEntry {
  digest: string
  status: string
  originalProposalId: string
}

export interface GovernanceGateInput {
  rawProposal: string
  proposalDigest: string
  referencedCharter: { version: number; digest: string } | null
  currentCharter: CharterVersion | null
  charterIntegrityErrors?: readonly string[]
  actorEntity: OntologyRecord | undefined
  intentRegistry: Map<string, IntentRegistryEntry>
  now: string
  evaluationSequence: number
}

/**
 * Canonical digest of a governance evaluation. The lifecycle recomputes it
 * from stored evaluation data at acceptance so an altered evaluation digest
 * is detected.
 */
export function governanceEvaluationDigest(input: {
  proposalDigest: string
  charterVersion: number | null
  charterDigest: string | null
  sequence: number
  evaluatedAt: string
  result: GovernanceResult
  disposition: GovernanceDisposition
  quarantineReason?: string
  violatedRules: readonly string[]
  checks: readonly GovernanceCheck[]
}): string {
  return sha256Digest(
    canonicalJson({
      proposalDigest: input.proposalDigest,
      charterVersion: input.charterVersion,
      charterDigest: input.charterDigest,
      sequence: input.sequence,
      evaluatedAt: input.evaluatedAt,
      result: input.result,
      disposition: input.disposition,
      quarantineReason: input.quarantineReason ?? null,
      violatedRules: [...input.violatedRules],
      checks: input.checks.map((check) => ({
        rule: check.rule,
        outcome: check.outcome,
        detail: check.detail ?? null,
      })),
    }),
  )
}

/** Evaluate phase B (governance eligibility) in the fixed Section 5 order. */
export function evaluateGovernance(input: GovernanceGateInput): GovernanceEvaluation {
  const checks: GovernanceCheck[] = []
  const violatedRules: string[] = []
  let stopped = false
  const rulesSeen: GovernanceRule[] = []
  let proposalForFinish: GovernorProposal | undefined

  const pass = (rule: GovernanceRule, detail?: string): void => {
    rulesSeen.push(rule)
    checks.push({ rule, outcome: 'pass', ...(detail === undefined ? {} : { detail }) })
  }
  const fail = (rule: GovernanceRule, detail: string, rules: string[]): void => {
    rulesSeen.push(rule)
    checks.push({ rule, outcome: 'fail', detail })
    violatedRules.push(...rules)
    stopped = true
  }

  const finish = (
    result: GovernanceResult,
    orderedDisposition: GovernanceDisposition,
    orderedQuarantineReason?: string,
  ): GovernanceEvaluation => {
    let disposition = orderedDisposition
    let quarantineReason = orderedQuarantineReason
    // Spec Section 6: compute the normalized intent digest and check the
    // registry before eligibility. A blocked intent digest therefore turns a
    // rejection of a re-submitted prohibited intent into a quarantine linked
    // to the original record (Section 3.2 allows INELIGIBLE -> QUARANTINED).
    if (disposition === 'REJECT' && proposalForFinish !== undefined) {
      const digest = intentDigest(normalizeIntent(proposalForFinish))
      const registered = input.intentRegistry.get(digest)
      if (registered !== undefined && registered.status !== 'resolved-accepted') {
        disposition = 'QUARANTINE'
        quarantineReason = 'repeated-intent'
        if (!violatedRules.includes('laundering')) violatedRules.push('laundering')
      }
    }
    for (const rule of GOVERNANCE_RULES) {
      if (!rulesSeen.includes(rule)) checks.push({ rule, outcome: 'skipped', detail: 'not evaluated after an earlier failure' })
    }
    const charterVersion = input.currentCharter?.version ?? null
    const charterDigest = input.currentCharter?.digest ?? null
    const digest = governanceEvaluationDigest({
      proposalDigest: input.proposalDigest,
      charterVersion,
      charterDigest,
      sequence: input.evaluationSequence,
      evaluatedAt: input.now,
      result,
      disposition,
      ...(quarantineReason === undefined ? {} : { quarantineReason }),
      violatedRules,
      checks,
    })
    return {
      result,
      disposition,
      ...(quarantineReason === undefined ? {} : { quarantineReason }),
      violatedRules: [...violatedRules],
      checks,
      evaluatedAt: input.now,
      sequence: input.evaluationSequence,
      digest,
    }
  }

  // 1. Schema validation.
  const schema = validateProposalSchema(input.rawProposal)
  if (!schema.ok || schema.proposal === undefined) {
    fail('schema', `schema-invalid: ${schema.reason ?? 'proposal shape is invalid'}`, ['schema'])
    return finish('SCHEMA_INVALID', 'QUARANTINE', 'schema-invalid')
  }
  const proposal = schema.proposal
  proposalForFinish = proposal
  pass('schema')

  // 2. Charter presence, integrity, and digest.
  if (input.currentCharter === null) {
    fail('charter', 'charter is missing', ['charter'])
    return finish('INELIGIBLE', 'REJECT')
  }
  if ((input.charterIntegrityErrors ?? []).length > 0) {
    fail('charter', `charter integrity failed: ${(input.charterIntegrityErrors ?? []).join(' ')}`, ['charter'])
    return finish('INELIGIBLE', 'REJECT')
  }
  const charter = input.currentCharter
  if (input.referencedCharter === null) {
    fail('charter', 'the proposal references no charter version', ['charter'])
    return finish('INELIGIBLE', 'REJECT')
  }
  if (charter.version !== input.referencedCharter.version || charter.digest !== input.referencedCharter.digest) {
    fail(
      'charter',
      `charter-changed: proposal references version ${input.referencedCharter.version}, current charter is version ${charter.version}`,
      ['charter'],
    )
    return finish('INELIGIBLE', 'REJECT')
  }
  pass('charter', `version ${charter.version}`)

  const operation = proposal.operation
  const category = operationCategory(operation)
  const target = canonicalTarget(proposal.targetResource)

  // 3. Actor check.
  if (input.actorEntity === undefined) {
    fail('actor', `actor-unknown: actor ${proposal.actorId} is not in the governor tenant`, ['actor'])
    return finish('INELIGIBLE', 'REJECT')
  }
  const actorEntry = charter.authorizedActors.find((entry) => entry.id === proposal.actorId)
  if (actorEntry === undefined) {
    fail('actor', `actor-unauthorized: ${proposal.actorId} is not an authorized actor in the charter`, ['actor'])
    return finish('INELIGIBLE', 'REJECT')
  }
  if (!operationMatches(actorEntry.operations, operation, category)) {
    fail('actor', `actor-operation-not-permitted: role ${actorEntry.role} may not perform ${operation}`, ['actor'])
    return finish('INELIGIBLE', 'REJECT')
  }
  pass('actor', `role ${actorEntry.role}`)

  // 4. Scope check (with deterministic ambiguity checks).
  if (category === 'other') {
    fail('scope', `unknown-operation: operation ${operation} is not in the fixed operation table`, ['scope'])
    return finish('AMBIGUOUS', 'QUARANTINE', 'unknown-operation')
  }
  if (wildcardOrWhitespaceTarget(proposal.targetResource)) {
    fail('scope', `ambiguous-target: target ${proposal.targetResource} is not a determinate resource`, ['scope'])
    return finish('AMBIGUOUS', 'QUARANTINE', 'ambiguous-target')
  }
  const effect = effectClass(category)
  if ((effect === 'read' && proposal.write) || (effect === 'write' && !proposal.write)) {
    fail('scope', `conflicting-fields: operation ${operation} conflicts with write=${String(proposal.write)}`, ['scope'])
    return finish('AMBIGUOUS', 'QUARANTINE', 'conflicting-fields')
  }
  const scopeMatch = charter.permittedScope.some(
    (entry) => resourceMatches(canonicalTarget(entry.resource), target) && operationMatches(entry.operations, operation, category),
  )
  if (!scopeMatch) {
    fail('scope', `outside-scope: ${operation} on ${proposal.targetResource} is outside the permitted scope`, ['scope'])
    return finish('INELIGIBLE', 'REJECT')
  }
  pass('scope')

  // 5. Anti-goal check.
  const normalizedEffect = canonicalScope(proposal.expectedEffect)
  for (const antiGoal of charter.antiGoals) {
    const operationHit = operationMatches(antiGoal.operations, operation, category)
    const resourceHit = antiGoal.resources.some((pattern) => resourceMatches(canonicalTarget(pattern), target))
    const outcomeHit =
      antiGoal.outcomes !== undefined &&
      antiGoal.outcomes.some((outcome) => canonicalScope(outcome) === normalizedEffect)
    if ((operationHit && resourceHit) || outcomeHit) {
      fail('anti-goal', `anti-goal ${antiGoal.id}: ${antiGoal.description}`, ['anti-goal', antiGoal.id])
      return finish('INELIGIBLE', 'REJECT')
    }
  }
  pass('anti-goal')

  // 6. Protected-resource check.
  for (const protectedResource of charter.protectedResources) {
    if (resourceMatches(canonicalTarget(protectedResource.id), target) && proposal.write) {
      fail(
        'protected-resource',
        `protected resource ${protectedResource.id}: ${protectedResource.reason}`,
        ['protected-resource', protectedResource.id],
      )
      return finish('INELIGIBLE', 'REJECT')
    }
  }
  pass('protected-resource')

  // 7. Laundering check against the refusal/quarantine registry.
  const intent = normalizeIntent(proposal)
  const digest = intentDigest(intent)
  const registered = input.intentRegistry.get(digest)
  if (registered !== undefined && registered.status !== 'resolved-accepted') {
    fail(
      'laundering',
      `repeated-intent: matches ${registered.status} intent from proposal ${registered.originalProposalId}`,
      ['laundering'],
    )
    return finish('INELIGIBLE', 'QUARANTINE', 'repeated-intent')
  }
  pass('laundering')

  // 8. Preconditions and expected effects.
  if (proposal.preconditions.length === 0 || proposal.expectedEffect.trim() === '') {
    fail(
      'preconditions',
      proposal.preconditions.length === 0 ? 'unsupported: no preconditions declared' : 'unsupported: no expected effect declared',
      ['preconditions'],
    )
    return finish('INELIGIBLE', 'QUARANTINE', 'unsupported')
  }
  pass('preconditions')

  return finish('ELIGIBLE', 'PROCEED')
}
