/**
 * The kernel authorization adapter for the native host.
 *
 * It maps native ontology records onto the NQC Kernel's own types and calls
 * `authorize()`. The kernel remains the authority: this file only translates,
 * and it fails closed on anything it cannot map.
 *
 * Fail-closed mapping rules:
 * - A capability without a valid `baseRiskLevel` (0-5) is treated as 5.
 * - Missing `operationalImpact` or `uncertainty` are treated as 5, and a
 *   capability is irreversible unless it says `reversible: true`.
 * - Native `review` policies map to the kernel's `require-approval`.
 * - A native `rules` object only expresses a scope. Any other rule key means
 *   the policy carries conditions the kernel cannot evaluate, so an `allow`
 *   policy is mapped to `require-approval`: an unevaluated condition can never
 *   loosen a restriction.
 * - Evidence confidence comes from `content.confidence` (0-1); anything else
 *   counts as 0, which raises a low-confidence concern.
 * - An entity kind the kernel cannot act as (for example `organization`)
 *   refuses rather than being mapped to something convenient.
 */

import { authorize, type AuthorizeResult } from '@quicksilver/kernel/approval'
import type {
  CapabilityRef,
  EntityRef,
  EvidenceRef,
  PolicyEffect as KernelPolicyEffect,
  PolicyRef,
  ProposedAction,
  RiskLevel,
} from '@quicksilver/kernel/types'

import { QuicksilverRefusal, errorMessage, isPlainObject, refuse } from '../utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '../utils/types.ts'
import type { OntologyRepository } from '../repository/index.ts'
import type { AuthorizeFn } from '../engine/decisionLifecycle.ts'

const ENTITY_KIND: Record<string, EntityRef['entityType']> = {
  human: 'human',
  agent: 'agent',
  system: 'system',
}

const POLICY_EFFECT: Record<'allow' | 'deny' | 'review', KernelPolicyEffect> = {
  allow: 'allow',
  deny: 'deny',
  review: 'require-approval',
}

function text(record: OntologyRecord, key: string): string | undefined {
  const value = record.fields[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function strings(record: OntologyRecord, key: string): string[] {
  const value = record.fields[key]
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    refuse('invalid-input', `${record.type} ${record.id} has a malformed ${key} relation.`)
  }
  return value as string[]
}

function riskLevel(record: OntologyRecord, key: string, fallback: RiskLevel): RiskLevel {
  const value = record.fields[key]
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 5) {
    refuse('invalid-input', `${record.type} ${record.id} has a ${key} that is not a risk level between 0 and 5.`)
  }
  return value as RiskLevel
}

function exposure(record: OntologyRecord): number | undefined {
  const value = record.fields.financialExposure
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    refuse('invalid-input', `${record.type} ${record.id} has a financialExposure that is not a non-negative number.`)
  }
  return value
}

function policyScope(record: OntologyRecord): string {
  const rules = record.fields.rules
  if (!isPlainObject(rules)) refuse('invalid-input', `Policy ${record.id} has no rules object.`)
  const scope = rules.scope
  if (scope === undefined || scope === null) return 'global'
  if (typeof scope !== 'string' || scope.trim() === '') refuse('invalid-input', `Policy ${record.id} has a malformed rules.scope.`)
  return scope
}

function policyRef(record: OntologyRecord): PolicyRef {
  const effect = record.fields.effect
  if (effect !== 'allow' && effect !== 'deny' && effect !== 'review') {
    refuse('invalid-input', `Policy ${record.id} has no recognised effect.`)
  }
  const priority = record.fields.priority ?? 0
  if (typeof priority !== 'number' || !Number.isInteger(priority)) refuse('invalid-input', `Policy ${record.id} has a non-integer priority.`)
  // The kernel's guards are structured facts. Native rules are free-form, so any
  // key beyond the scope is a condition this adapter cannot evaluate. Such a
  // policy may never permit autonomously; it becomes a review requirement.
  const unevaluatedRules = Object.keys(record.fields.rules as Record<string, unknown>).some((key) => key !== 'scope')
  const mapped: KernelPolicyEffect = effect === 'allow' && unevaluatedRules ? 'require-approval' : POLICY_EFFECT[effect]
  return {
    id: record.id,
    name: text(record, 'name') ?? record.id,
    scope: policyScope(record),
    priority,
    supersedesIds: [],
    approvalRequirementIds: [],
    effect: mapped,
  }
}

function capabilityRef(record: OntologyRecord, policies: OntologyRecord[]): CapabilityRef {
  const scopes = policies
    .filter((policy) => strings(policy, 'capabilities').includes(record.id))
    .map((policy) => policyScope(policy))
  return {
    id: record.id,
    name: text(record, 'name') ?? record.id,
    baseRiskLevel: riskLevel(record, 'baseRiskLevel', 5),
    authorizedEntityIds: strings(record, 'entities'),
    policyScopes: [...new Set(scopes)].sort(),
  }
}

function evidenceRef(record: OntologyRecord): EvidenceRef {
  const content = record.fields.content
  const confidence =
    isPlainObject(content) && typeof content.confidence === 'number' && content.confidence >= 0 && content.confidence <= 1
      ? content.confidence
      : 0
  return { id: record.id, title: text(record, 'title') ?? record.id, confidence }
}

function actorRef(record: OntologyRecord): EntityRef {
  const kind = record.fields.kind
  const entityType = typeof kind === 'string' ? ENTITY_KIND[kind] : undefined
  if (entityType === undefined) {
    refuse('unauthorized', `Entity ${record.id} is not a kind the kernel can authorize as an actor (human, agent or system).`)
  }
  return {
    id: record.id,
    name: text(record, 'name') ?? record.id,
    entityType,
    capabilityIds: strings(record, 'capabilities'),
  }
}

export interface KernelAuthorizerOptions {
  repository: OntologyRepository
}

/**
 * Build the host's `AuthorizeFn`. The repository is read with the request's
 * tenant only; the principal is a fixed read-only label because authorizing is
 * not a tenant write.
 */
export function createKernelAuthorizer(options: KernelAuthorizerOptions): AuthorizeFn {
  return async (request) => {
    const scope: TenantScope = { tenantId: request.tenantId, principalId: 'kernel-authorizer' }

    const [actorRecord, capabilityRecords, policyRecords, evidenceRecords] = await Promise.all([
      options.repository.get(scope, 'entity', request.actorId),
      options.repository.list(scope, 'capability'),
      options.repository.list(scope, 'policy'),
      options.repository.list(scope, 'evidence'),
    ])

    if (actorRecord === undefined) refuse('unknown-record', `Actor ${request.actorId} is not in tenant ${request.tenantId}.`)
    const capabilityRecord = capabilityRecords.find((record) => record.id === request.capabilityId)
    if (capabilityRecord === undefined) {
      refuse('unknown-record', `Capability ${request.capabilityId} is not in tenant ${request.tenantId}.`)
    }

    const policies = policyRecords.map(policyRef)
    const evidenceById = new Map(evidenceRecords.map((record) => [record.id, record]))
    const evidence = request.evidenceIds.map((id) => {
      const record = evidenceById.get(id)
      if (record === undefined) refuse('unknown-record', `Evidence ${id} is not in tenant ${request.tenantId}.`)
      return evidenceRef(record)
    })

    const financialExposure = exposure(capabilityRecord)
    const action: ProposedAction = {
      description: request.description,
      actorId: request.actorId,
      capabilityId: request.capabilityId,
      applicablePolicyIds: request.policyIds,
      evidenceIds: request.evidenceIds,
      reversible: capabilityRecord.fields.reversible === true,
      operationalImpact: riskLevel(capabilityRecord, 'operationalImpact', 5),
      uncertainty: riskLevel(capabilityRecord, 'uncertainty', 5),
      customerFacing: capabilityRecord.fields.customerFacing === true,
      ...(financialExposure === undefined ? {} : { financialExposure }),
    }

    let result: AuthorizeResult
    try {
      result = authorize({
        action,
        actor: actorRef(actorRecord),
        capabilities: capabilityRecords.map((record) => capabilityRef(record, policyRecords)),
        policies,
        evidence,
      })
    } catch (error) {
      // A refusal raised by this adapter keeps its own code; only a kernel
      // failure is wrapped.
      if (error instanceof QuicksilverRefusal) throw error
      refuse('invalid-input', `The kernel could not evaluate the company model: ${errorMessage(error)}`)
    }

    return {
      authorized: result.authorized,
      recommendation: result.recommendation,
      reasons: [...result.blockingReasons, ...result.concerns, ...result.policyConflicts],
    }
  }
}
