/**
 * Authoritative charter: bootstrap, identity binding, versioned amendment,
 * rollback detection, and the trusted audit checkpoint (spec Section 4).
 *
 * The charter is immutable per version. Version 1 is created by a one-time
 * bootstrap; each amendment creates version N+1 chained to version N's digest.
 * Every charter write requires the verified human principal bound as
 * `authorityPrincipalId`, a written justification of at least 20 characters,
 * and the sole-operator setting to match the bound authority. Agents, models,
 * and other principals cannot write, replace, or remove the charter or an
 * anti-goal.
 *
 * The current version is derived from the stored version records and the
 * audit chain: a lower pointer, a missing version, a broken digest chain, or an
 * audit record of a newer version than the stored one is a detected rollback
 * and fails closed. Hashing gives tamper evidence only; it does not prevent a
 * privileged user from rewriting both the records and the checkpoint.
 */

import { MIN_SOLE_OPERATOR_JUSTIFICATION } from '../../packages/kernel/src/identity/separation.ts'
import { refuse } from '../utils/refusal.ts'
import { assertId } from '../repository/index.ts'
import type { NewOntologyRecord, OntologyRecord, TenantScope } from '../utils/types.ts'
import { canonicalJson, sha256Digest } from './canonical.ts'
import type { GovernorOperationScope } from './storage.ts'
import type {
  CharterAuthorizationRequirements,
  CharterInput,
  CharterVersion,
  GovernorIdentity,
  VerifiedPrincipal,
} from './types.ts'

export const CHARTER_VERSION_PREFIX = 'charter-v'
export const CHARTER_HEAD_ID = 'charter-head'

export interface CharterContext {
  identity: GovernorIdentity
  tenant: TenantScope
  operation: GovernorOperationScope
}

export interface CharterLoadResult {
  status: 'ok' | 'missing' | 'integrity-failure'
  charter?: CharterVersion
  errors: string[]
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.trim() === '') refuse('invalid-input', `${what} is required.`)
  return value.trim()
}

function textList(value: unknown, what: string, options: { allowEmpty?: boolean } = {}): string[] {
  if (!Array.isArray(value)) refuse('invalid-input', `${what} must be a list of strings.`)
  if (!options.allowEmpty && value.length === 0) refuse('invalid-input', `${what} must not be empty.`)
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim() === '') refuse('invalid-input', `${what} must contain non-empty strings.`)
    return entry.trim()
  })
}

function optionalTextList(value: unknown, what: string): string[] {
  if (value === undefined) return []
  return textList(value, what, { allowEmpty: true })
}

function objectList(value: unknown, what: string, options: { allowEmpty?: boolean } = {}): Record<string, unknown>[] {
  if (!Array.isArray(value)) refuse('invalid-input', `${what} must be a list.`)
  if (!options.allowEmpty && value.length === 0) refuse('invalid-input', `${what} must not be empty.`)
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      refuse('invalid-input', `${what}[${index}] must be an object.`)
    }
    return entry as Record<string, unknown>
  })
}

function parseAuthorizationRequirements(value: unknown): CharterAuthorizationRequirements {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    refuse('invalid-input', 'authorizationRequirements must be an object.')
  }
  const raw = value as Record<string, unknown>
  if (typeof raw.requireApprovalAlways !== 'boolean') {
    refuse('invalid-input', 'authorizationRequirements.requireApprovalAlways must be a boolean.')
  }
  const requireApprovalForOperations = optionalTextList(
    raw.requireApprovalForOperations,
    'authorizationRequirements.requireApprovalForOperations',
  )
  let requireApprovalForRiskLevelAtLeast: number | null = null
  if (raw.requireApprovalForRiskLevelAtLeast !== undefined && raw.requireApprovalForRiskLevelAtLeast !== null) {
    const threshold = raw.requireApprovalForRiskLevelAtLeast
    if (typeof threshold !== 'number' || !Number.isInteger(threshold) || threshold < 0 || threshold > 5) {
      refuse('invalid-input', 'authorizationRequirements.requireApprovalForRiskLevelAtLeast must be null or an integer from 0 to 5.')
    }
    requireApprovalForRiskLevelAtLeast = threshold
  }
  return { requireApprovalAlways: raw.requireApprovalAlways, requireApprovalForOperations, requireApprovalForRiskLevelAtLeast }
}

/** Validate and normalize a charter input. Structured data only; no code strings. */
export function parseCharterInput(value: unknown): CharterInput {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    refuse('invalid-input', 'A charter input must be an object.')
  }
  const raw = value as Record<string, unknown>
  const permittedScope = objectList(raw.permittedScope, 'permittedScope').map((entry, index) => {
    const operations = textList(entry.operations, `permittedScope[${index}].operations`)
    return {
      resource: text(entry.resource, `permittedScope[${index}].resource`),
      operations,
    }
  })
  const antiGoals = objectList(raw.antiGoals, 'antiGoals', { allowEmpty: true }).map((entry, index) => {
    const outcomes = entry.outcomes === undefined ? undefined : optionalTextList(entry.outcomes, `antiGoals[${index}].outcomes`)
    return {
      id: text(entry.id, `antiGoals[${index}].id`),
      description: text(entry.description, `antiGoals[${index}].description`),
      operations: textList(entry.operations, `antiGoals[${index}].operations`),
      resources: textList(entry.resources, `antiGoals[${index}].resources`),
      ...(outcomes === undefined ? {} : { outcomes }),
    }
  })
  const protectedResources = objectList(raw.protectedResources, 'protectedResources', { allowEmpty: true }).map((entry, index) => ({
    id: text(entry.id, `protectedResources[${index}].id`),
    reason: text(entry.reason, `protectedResources[${index}].reason`),
  }))
  const authorizedActors = objectList(raw.authorizedActors, 'authorizedActors').map((entry, index) => ({
    id: text(entry.id, `authorizedActors[${index}].id`),
    role: text(entry.role, `authorizedActors[${index}].role`),
    operations: textList(entry.operations, `authorizedActors[${index}].operations`),
  }))
  return {
    charterId: text(raw.charterId, 'charterId'),
    projectIdentity: text(raw.projectIdentity, 'projectIdentity'),
    authorizedObjective: text(raw.authorizedObjective, 'authorizedObjective'),
    permittedScope,
    antiGoals,
    protectedResources,
    authorizedActors,
    authorizationRequirements: parseAuthorizationRequirements(raw.authorizationRequirements),
    escalationConditions: optionalTextList(raw.escalationConditions, 'escalationConditions'),
  }
}

function charterDigestPayload(charter: Omit<CharterVersion, 'digest'>): Record<string, unknown> {
  return {
    charterId: charter.charterId,
    version: charter.version,
    previousVersionDigest: charter.previousVersionDigest,
    authorityPrincipalId: charter.authorityPrincipalId,
    projectIdentity: charter.projectIdentity,
    authorizedObjective: charter.authorizedObjective,
    permittedScope: charter.permittedScope,
    antiGoals: charter.antiGoals,
    protectedResources: charter.protectedResources,
    authorizedActors: charter.authorizedActors,
    authorizationRequirements: charter.authorizationRequirements,
    escalationConditions: charter.escalationConditions,
    createdAt: charter.createdAt,
    approvedBy: charter.approvedBy,
    approvalEvidence: charter.approvalEvidence,
  }
}

export function computeCharterDigest(charter: Omit<CharterVersion, 'digest'>): string {
  return sha256Digest(canonicalJson(charterDigestPayload(charter)))
}

function assertPrincipalShape(principal: VerifiedPrincipal): void {
  if (
    typeof principal !== 'object' ||
    principal === null ||
    typeof principal.principalId !== 'string' ||
    principal.principalId.trim() === '' ||
    typeof principal.human !== 'boolean'
  ) {
    refuse('unauthorized', 'A verified principal is required.')
  }
}

/**
 * Identity binding (spec Section 4.2): the authenticated principal must be
 * the configured authority, the configured sole-operator id must match that
 * authority, and the principal must be a verified human.
 */
export function assertCharterAuthority(context: CharterContext, principal: VerifiedPrincipal, justification: unknown): string {
  assertPrincipalShape(principal)
  if (principal.human !== true) {
    refuse('unauthorized', 'A charter write requires a verified human principal.')
  }
  if (principal.principalId.trim() !== context.identity.authorityPrincipalId) {
    refuse('unauthorized', `Principal ${principal.principalId} is not the bound charter authority.`)
  }
  if (context.identity.soleOperatorId !== context.identity.authorityPrincipalId) {
    refuse('unauthorized', 'Configuration mismatch: the sole-operator setting does not match the bound charter authority.')
  }
  if (typeof justification !== 'string' || justification.trim().length < MIN_SOLE_OPERATOR_JUSTIFICATION) {
    refuse(
      'invalid-input',
      `A charter write requires a written justification of at least ${MIN_SOLE_OPERATOR_JUSTIFICATION} characters.`,
    )
  }
  return justification.trim()
}

function versionId(version: number): string {
  return `${CHARTER_VERSION_PREFIX}${version}`
}

function storedCharter(record: OntologyRecord): CharterVersion {
  const fields = record.fields
  return {
    charterId: String(fields.charterId),
    version: Number(fields.version),
    previousVersionDigest: (fields.previousVersionDigest as string | null) ?? null,
    authorityPrincipalId: String(fields.authorityPrincipalId),
    projectIdentity: String(fields.projectIdentity),
    authorizedObjective: String(fields.authorizedObjective),
    permittedScope: fields.permittedScope as CharterVersion['permittedScope'],
    antiGoals: fields.antiGoals as CharterVersion['antiGoals'],
    protectedResources: fields.protectedResources as CharterVersion['protectedResources'],
    authorizedActors: fields.authorizedActors as CharterVersion['authorizedActors'],
    authorizationRequirements: fields.authorizationRequirements as CharterVersion['authorizationRequirements'],
    escalationConditions: fields.escalationConditions as CharterVersion['escalationConditions'],
    createdAt: String(fields.createdAt),
    approvedBy: String(fields.approvedBy),
    approvalEvidence: fields.approvalEvidence as CharterVersion['approvalEvidence'],
    digest: String(fields.digest),
  }
}

/**
 * Derive the current charter from the stored version records, the stored head
 * pointer, and the governor audit chain. Any tamper, gap, or backward pointer
 * is an integrity failure. The failure is recorded in the audit log when the
 * log itself is intact, then returned for the caller to refuse.
 */
export async function loadCurrentCharter(context: CharterContext): Promise<CharterLoadResult> {
  const records = await context.operation.list('charter')
  if (records.length === 0) return { status: 'missing', errors: [] }

  const errors: string[] = []
  const versions = new Map<number, CharterVersion>()
  let head: OntologyRecord | undefined

  for (const record of records) {
    if (record.fields.kind === 'charter-head') {
      head = record
      continue
    }
    if (record.fields.kind !== 'charter-version') {
      errors.push(`Charter record ${record.id} has an unknown kind.`)
      continue
    }
    const charter = storedCharter(record)
    if (!Number.isInteger(charter.version) || charter.version < 1) {
      errors.push(`Charter record ${record.id} has an invalid version.`)
      continue
    }
    if (record.id !== versionId(charter.version)) {
      errors.push(`Charter record ${record.id} does not match its version ${charter.version}.`)
    }
    const { digest: storedDigest, ...withoutDigest } = charter
    const recomputed = computeCharterDigest(withoutDigest)
    if (recomputed !== storedDigest) {
      errors.push(`Charter version ${charter.version} does not match its digest; it was altered.`)
    }
    if (versions.has(charter.version)) {
      errors.push(`Charter version ${charter.version} is stored more than once.`)
    }
    versions.set(charter.version, charter)
  }

  if (versions.size === 0) {
    errors.push('No charter version record exists.')
  }
  const storedVersions = [...versions.keys()].sort((left, right) => left - right)
  const highest = storedVersions.at(-1)
  for (let index = 0; index < storedVersions.length; index++) {
    if (storedVersions[index] !== index + 1) {
      errors.push('Charter versions are not contiguous from version 1; a version is missing.')
      break
    }
  }

  let previousDigest: string | null = null
  for (const version of storedVersions) {
    const charter = versions.get(version)!
    if (version === 1 && charter.previousVersionDigest !== null) {
      errors.push('Charter version 1 must not have a previous version digest.')
    }
    if (version > 1 && charter.previousVersionDigest !== previousDigest) {
      errors.push(`Charter version ${version} does not chain to the previous version digest.`)
    }
    previousDigest = charter.digest
  }

  const highestCharter = highest === undefined ? undefined : versions.get(highest)
  if (head === undefined) {
    errors.push('The charter head pointer is missing.')
  } else if (highestCharter !== undefined) {
    const headVersion = head.fields.currentVersion
    const headDigest = head.fields.currentDigest
    if (typeof headVersion !== 'number' || !Number.isInteger(headVersion)) {
      errors.push('The charter head pointer has an invalid version.')
    } else {
      if (headVersion < highestCharter.version) {
        errors.push(`Charter rollback detected: the head pointer is at version ${headVersion} but version ${highestCharter.version} is stored.`)
      } else if (headVersion > highestCharter.version) {
        errors.push(`Charter rollback or loss detected: the head pointer names version ${headVersion} but the highest stored version is ${highestCharter.version}.`)
      }
    }
    if (headDigest !== highestCharter.digest) {
      errors.push('The charter head pointer digest does not match the stored highest version.')
    }
  }

  // The audit chain must show exactly the same highest charter version and
  // digest. A newer version in the audit chain than in the store is a rollback
  // of the stored charter; a missing charter event is a missing audit record.
  let auditValid = true
  let auditEntries: Array<{ event: string; details: Record<string, unknown> }> = []
  try {
    auditEntries = context.operation.auditEntries()
  } catch {
    auditValid = false
    errors.push('The governor audit log did not verify while checking the charter.')
  }
  if (auditValid) {
    const charterEvents = auditEntries.filter(
      (entry) => entry.event === 'charter-bootstrapped' || entry.event === 'charter-amended',
    )
    const auditVersions = charterEvents
      .map((entry) => entry.details.version)
      .filter((version): version is number => typeof version === 'number' && Number.isInteger(version))
    const auditHighest = auditVersions.length === 0 ? undefined : Math.max(...auditVersions)
    if (auditHighest === undefined) {
      errors.push('The audit chain records no charter bootstrap or amendment.')
    } else {
      if (highestCharter !== undefined && auditHighest > highestCharter.version) {
        errors.push(
          `Charter rollback detected: the audit chain records version ${auditHighest} but the stored highest version is ${highestCharter.version}.`,
        )
      }
      if (highestCharter !== undefined && auditHighest < highestCharter.version) {
        errors.push(
          `Charter version ${highestCharter.version} has no matching audit record; audit entry ${auditHighest} is the highest recorded.`,
        )
      }
    }
    const headEvent = [...charterEvents].reverse().find((entry) => entry.details.version === auditHighest)
    if (headEvent !== undefined && highestCharter !== undefined && headEvent.details.digest !== highestCharter.digest) {
      errors.push('The audit chain records a different digest for the highest charter version.')
    }
  }

  if (errors.length > 0) {
    if (auditValid) {
      let attemptId: string | undefined
      try {
        const attempt = await context.operation.beginAuditOnlyAttempt({
          actor: context.identity.authorityPrincipalId,
          action: 'charter-integrity-check',
          purpose: 'charter-integrity-failure',
        })
        attemptId = attempt.attemptId
        try {
          context.operation.appendAuditEvidence({
            event: 'integrity-failure',
            actor: context.identity.authorityPrincipalId,
            details: { kind: 'charter', errors },
          })
        } catch (error) {
          try {
            await context.operation.completeAuditOnlyAttempt(attemptId, {
              outcome: 'failed',
              sideEffect: 'integrity-failure-evidence-failed',
            })
          } catch {
            // The refusal below still fails closed.
          }
          throw error
        }
        await context.operation.completeAuditOnlyAttempt(attemptId, {
          outcome: 'failed',
          sideEffect: 'integrity-failure-evidence-appended',
        })
      } catch {
        // The refusal below still fails closed.
      }
    }
    return { status: 'integrity-failure', errors }
  }

  return { status: 'ok', charter: highestCharter, errors: [] }
}

/**
 * One-time charter bootstrap (spec Section 4.2). Refused if any charter
 * record already exists; there is no silent rewrite of the initial charter.
 */
export async function bootstrapCharter(
  context: CharterContext,
  principal: VerifiedPrincipal,
  input: unknown,
  justification: unknown,
): Promise<CharterVersion> {
  const justificationText = assertCharterAuthority(context, principal, justification)
  const verification = context.operation.verifyAudit()
  if (!verification.valid) refuse('conflict', `Governor audit integrity check failed (audit-integrity-invalid): ${verification.errors.join(' ')}`)
  const existing = await context.operation.list('charter')
  if (existing.length > 0) {
    refuse('conflict', 'A charter already exists; bootstrap runs once and cannot rewrite it.')
  }
  const parsed = parseCharterInput(input)
  const createdAt = context.operation.now().toISOString()
  const payload: Omit<CharterVersion, 'digest'> = {
    ...parsed,
    version: 1,
    previousVersionDigest: null,
    authorityPrincipalId: context.identity.authorityPrincipalId,
    createdAt,
    approvedBy: principal.principalId,
    approvalEvidence: { justification: justificationText, soleOperatorOverride: true },
  }
  const charter: CharterVersion = { ...payload, digest: computeCharterDigest(payload) }
  const versionWrite: NewOntologyRecord = {
    id: versionId(1),
    type: 'charter',
    fields: { kind: 'charter-version', ...charter },
  }
  const headWrite: NewOntologyRecord = {
    id: CHARTER_HEAD_ID,
    type: 'charter',
    fields: {
      kind: 'charter-head',
      charterId: charter.charterId,
      currentVersion: charter.version,
      currentDigest: charter.digest,
    },
  }
  const attempt = await context.operation.beginAttempt({
    actor: principal.principalId,
    action: 'bootstrap-charter',
    plannedWrites: [versionWrite, headWrite].map((write) => ({ type: write.type, id: write.id, fields: write.fields })),
  })
  await context.operation.writeRecord(attempt.attemptId, 0, versionWrite)
  await context.operation.writeRecord(attempt.attemptId, 1, headWrite)
  await context.operation.recordWritesApplied(attempt.attemptId)
  await context.operation.recordBusinessCommit(attempt.attemptId, {
    event: 'charter-bootstrapped',
    actor: principal.principalId,
    details: {
      charterId: charter.charterId,
      version: charter.version,
      digest: charter.digest,
      justification: justificationText,
      soleOperatorOverride: true,
    },
  })
  await context.operation.completeAttempt(attempt.attemptId)
  return charter
}

/**
 * Authenticated amendment (spec Section 4.3): creates version N+1 chained to
 * version N's digest. The previous version record is never edited or deleted;
 * removing an anti-goal is an amendment like any other and requires the
 * authority's written justification.
 */
export async function amendCharter(
  context: CharterContext,
  principal: VerifiedPrincipal,
  input: unknown,
  justification: unknown,
): Promise<CharterVersion> {
  const justificationText = assertCharterAuthority(context, principal, justification)
  const verification = context.operation.verifyAudit()
  if (!verification.valid) refuse('conflict', `Governor audit integrity check failed (audit-integrity-invalid): ${verification.errors.join(' ')}`)
  const loaded = await loadCurrentCharter(context)
  if (loaded.status === 'missing' || loaded.charter === undefined) {
    refuse('conflict', 'No valid charter exists to amend.')
  }
  if (loaded.status === 'integrity-failure') {
    refuse('conflict', `The charter did not verify: ${loaded.errors.join(' ')}`)
  }
  const current = loaded.charter
  const parsed = parseCharterInput(input)
  if (parsed.charterId !== current.charterId) {
    refuse('conflict', `Charter id ${parsed.charterId} does not match the existing charter ${current.charterId}.`)
  }
  const version = current.version + 1
  if (await context.operation.get('charter', versionId(version)) !== undefined) {
    refuse('conflict', `Charter version ${version} already exists.`)
  }
  const createdAt = context.operation.now().toISOString()
  const payload: Omit<CharterVersion, 'digest'> = {
    ...parsed,
    version,
    previousVersionDigest: current.digest,
    authorityPrincipalId: context.identity.authorityPrincipalId,
    createdAt,
    approvedBy: principal.principalId,
    approvalEvidence: { justification: justificationText, soleOperatorOverride: true },
  }
  const charter: CharterVersion = { ...payload, digest: computeCharterDigest(payload) }
  const versionWrite: NewOntologyRecord = {
    id: versionId(version),
    type: 'charter',
    fields: { kind: 'charter-version', ...charter },
  }
  const headWrite: NewOntologyRecord = {
    id: CHARTER_HEAD_ID,
    type: 'charter',
    fields: {
      kind: 'charter-head',
      charterId: charter.charterId,
      currentVersion: charter.version,
      currentDigest: charter.digest,
    },
  }
  const attempt = await context.operation.beginAttempt({
    actor: principal.principalId,
    action: 'amend-charter',
    plannedWrites: [versionWrite, headWrite].map((write) => ({ type: write.type, id: write.id, fields: write.fields })),
  })
  await context.operation.writeRecord(attempt.attemptId, 0, versionWrite)
  await context.operation.writeRecord(attempt.attemptId, 1, headWrite)
  await context.operation.recordWritesApplied(attempt.attemptId)
  await context.operation.recordBusinessCommit(attempt.attemptId, {
    event: 'charter-amended',
    actor: principal.principalId,
    details: {
      charterId: charter.charterId,
      version: charter.version,
      previousVersionDigest: current.digest,
      digest: charter.digest,
      justification: justificationText,
      soleOperatorOverride: true,
    },
  })
  await context.operation.completeAttempt(attempt.attemptId)
  return charter
}

/** Assert that a record id is a valid charter id (used by tests and callers). */
export function charterRecordId(version: number): string {
  return assertId(versionId(version), 'charter version id')
}
