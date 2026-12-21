/**
 * Trusted governor role mapping.
 *
 * Governor roles come only from server-side configuration. No request body,
 * path segment, or caller-supplied principal object can name a role. The map
 * binds exactly one principal to each role and must match the configured
 * governor identity; missing, duplicate, conflicting, or unknown assignments
 * fail closed.
 *
 * The human authority role is never granted by a generic `human: true` flag.
 * Authority is the mapped role for `jeremy-bebe`, and the gateway additionally
 * requires that role to arrive through the console OIDC assertion path.
 */

import { isPlainObject, refuse } from '../utils/refusal.ts'
import { GOVERNOR_PRINCIPALS, type GovernorIdentity, type VerifiedPrincipal } from './types.ts'

export const GOVERNOR_ROLES = ['authority', 'executor', 'verifier'] as const
export type GovernorRole = (typeof GOVERNOR_ROLES)[number]
export type GovernorServiceRole = Exclude<GovernorRole, 'authority'>

export interface GovernorRoleAssignmentInput {
  principalId: string
  role: string
}

export type GovernorRoleMapping = Readonly<Record<GovernorRole, string>>

function isGovernorRole(value: unknown): value is GovernorRole {
  return typeof value === 'string' && (GOVERNOR_ROLES as readonly string[]).includes(value)
}

function expectedPrincipalForRole(identity: GovernorIdentity, role: GovernorRole): string {
  if (role === 'authority') return identity.authorityPrincipalId
  if (role === 'executor') return identity.executorPrincipalId
  return identity.verifierPrincipalId
}

/**
 * Parse and validate the trusted role mapping. Refuses (fails closed) when:
 * - the mapping is missing, empty, or not a list of { principalId, role };
 * - a role is unknown to the governor;
 * - a principal or a role appears more than once (duplicate or conflicting);
 * - the internal lifecycle principal is given an external role;
 * - a role maps to a principal other than the configured governor identity;
 * - any of the authority, executor, or verifier roles is missing;
 * - the identity itself is inconsistent (roles not distinct, or sole operator
 *   does not match the authority).
 */
export function parseGovernorRoleMapping(value: unknown, identity: GovernorIdentity): GovernorRoleMapping {
  if (identity.authorityPrincipalId === identity.executorPrincipalId
    || identity.authorityPrincipalId === identity.verifierPrincipalId
    || identity.executorPrincipalId === identity.verifierPrincipalId) {
    refuse('invalid-input', 'Governor identity roles must be distinct principals.')
  }
  if (identity.soleOperatorId !== identity.authorityPrincipalId) {
    refuse('invalid-input', 'Governor identity sole-operator setting must match the authority principal.')
  }
  if (!Array.isArray(value) || value.length === 0) {
    refuse('invalid-input', 'Governor role mapping must be a non-empty list of { principalId, role } assignments.')
  }

  const byRole = new Map<GovernorRole, string>()
  const seenPrincipals = new Set<string>()
  for (let index = 0; index < value.length; index++) {
    const entry = value[index]
    if (!isPlainObject(entry)) refuse('invalid-input', `Governor role assignment ${index} must be an object.`)
    for (const key of Object.keys(entry)) {
      if (key !== 'principalId' && key !== 'role') {
        refuse('invalid-input', `Governor role assignment ${index} has an unknown field ${key}.`)
      }
    }
    const role = entry.role
    if (!isGovernorRole(role)) {
      refuse('invalid-input', `Governor role assignment ${index} names unknown role ${String(role)}.`)
    }
    const principalId = entry.principalId
    if (typeof principalId !== 'string' || principalId.trim() === '') {
      refuse('invalid-input', `Governor role assignment ${index} needs a principalId.`)
    }
    const principal = principalId.trim()
    if (principal === GOVERNOR_PRINCIPALS.lifecycle) {
      refuse('invalid-input', 'The internal governor lifecycle principal cannot have an external role assignment.')
    }
    if (seenPrincipals.has(principal)) {
      refuse('invalid-input', `Duplicate governor role assignment for principal ${principal}.`)
    }
    seenPrincipals.add(principal)
    if (byRole.has(role)) {
      refuse('invalid-input', `Conflicting governor role assignments: role ${role} is assigned more than once.`)
    }
    const expected = expectedPrincipalForRole(identity, role)
    if (principal !== expected) {
      refuse('invalid-input', `Governor role ${role} must be mapped to ${expected}, not ${principal}.`)
    }
    byRole.set(role, principal)
  }

  for (const role of GOVERNOR_ROLES) {
    if (!byRole.has(role)) {
      refuse('invalid-input', `Governor role mapping is missing the ${role} role.`)
    }
  }

  return Object.freeze({
    authority: byRole.get('authority')!,
    executor: byRole.get('executor')!,
    verifier: byRole.get('verifier')!,
  })
}

/** The governor role for an authenticated principal, or undefined when unmapped. */
export function resolveGovernorRole(principalId: string, mapping: GovernorRoleMapping): GovernorRole | undefined {
  for (const role of GOVERNOR_ROLES) {
    if (mapping[role] === principalId) return role
  }
  return undefined
}

/**
 * Build the VerifiedPrincipal the lifecycle receives from the mapped role.
 * The caller never supplies this object; only the mapped role decides it.
 */
export function governorPrincipalForRole(role: GovernorRole, mapping: GovernorRoleMapping): VerifiedPrincipal {
  return Object.freeze({
    principalId: mapping[role],
    human: role === 'authority',
  })
}
