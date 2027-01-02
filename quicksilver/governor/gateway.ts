/**
 * Protected governor gateway (Phase 2 authentication boundary).
 *
 * The gateway is the only public entry to governor authority operations. It
 * accepts an authenticated caller produced by the host authentication layer
 * and an untrusted request body. Identity and role come only from the trusted
 * server-side mapping (`./roles.ts`); the gateway constructs the
 * VerifiedPrincipal itself and never accepts one from a request.
 *
 * Authority actions require the mapped human authority role, presented through
 * an authenticated console assertion. There is no static authority token, no
 * bootstrap token, and no external lifecycle credential. Bootstrap and charter
 * amendment use the same OIDC-authenticated authority chain.
 */

import { isPlainObject, refuse } from '../utils/refusal.ts'
import type { GovernorLifecycle } from './lifecycle.ts'
import {
  governorPrincipalForRole,
  parseGovernorRoleMapping,
  resolveGovernorRole,
  type GovernorRole,
  type GovernorRoleAssignmentInput,
  type GovernorRoleMapping,
  type GovernorServiceRole,
} from './roles.ts'
import type { GovernorIdentity } from './types.ts'

/** The authenticated caller produced by the host. Never built from a request body. */
export interface GovernorAuthenticatedCaller {
  readonly principal: {
    readonly principalId: string
    readonly tenantId: string
    readonly human: boolean
  }
  readonly credential: 'static-token' | 'assertion' | 'authority-assertion'
  readonly staticRole?: GovernorServiceRole
}

export type GovernorAction =
  | 'bootstrap-charter'
  | 'amend-charter'
  | 'approve'
  | 'accept'
  | 'reject'
  | 'resolve-quarantine'
  | 'submit'
  | 'evaluate'
  | 'status'

export const GOVERNOR_ACTIONS = [
  'bootstrap-charter',
  'amend-charter',
  'approve',
  'accept',
  'reject',
  'resolve-quarantine',
  'submit',
  'evaluate',
  'status',
] as const

export const GOVERNOR_ACTION_ROLES: Readonly<Record<GovernorAction, GovernorRole | 'any'>> = Object.freeze({
  'bootstrap-charter': 'authority',
  'amend-charter': 'authority',
  approve: 'authority',
  accept: 'authority',
  reject: 'authority',
  'resolve-quarantine': 'authority',
  submit: 'executor',
  evaluate: 'executor',
  status: 'any',
})

/** Top-level body fields each action accepts. Everything else is refused. */
const ACTION_FIELDS: Readonly<Record<GovernorAction, readonly string[]>> = Object.freeze({
  'bootstrap-charter': ['action', 'charter', 'justification'],
  'amend-charter': ['action', 'charter', 'justification'],
  approve: ['action', 'proposalId', 'approval'],
  accept: ['action', 'proposalId'],
  reject: ['action', 'proposalId', 'reason'],
  'resolve-quarantine': ['action', 'quarantineId', 'resolution'],
  submit: ['action', 'raw'],
  evaluate: ['action', 'proposalId'],
  status: ['action'],
})

/** Identity fields a caller must never be able to supply in a request body. */
const FORBIDDEN_IDENTITY_FIELDS = new Set([
  'principal',
  'principalId',
  'verifiedPrincipal',
  'caller',
  'role',
  'governorRole',
  'credential',
  'human',
])

export interface GovernorGatewayOptions {
  lifecycle: GovernorLifecycle
  /** Explicit server-side role assignments: [{ principalId, role }, ...]. */
  roleAssignments: readonly GovernorRoleAssignmentInput[]
}

function assertCallerShape(caller: unknown): asserts caller is GovernorAuthenticatedCaller {
  if (!isPlainObject(caller)) refuse('unauthorized', 'An authenticated governor caller is required.')
  const principal = caller.principal
  if (!isPlainObject(principal)) refuse('unauthorized', 'An authenticated governor caller is required.')
  if (typeof principal.principalId !== 'string' || principal.principalId.trim() === '') {
    refuse('unauthorized', 'An authenticated governor caller is required.')
  }
  if (typeof principal.tenantId !== 'string' || principal.tenantId.trim() === '') {
    refuse('unauthorized', 'An authenticated governor caller is required.')
  }
  if (typeof principal.human !== 'boolean') refuse('unauthorized', 'An authenticated governor caller is required.')
  if (caller.credential !== 'static-token' && caller.credential !== 'assertion' && caller.credential !== 'authority-assertion') {
    refuse('unauthorized', 'An authenticated governor caller is required.')
  }
  if (caller.staticRole !== undefined && caller.staticRole !== 'executor' && caller.staticRole !== 'verifier') {
    refuse('unauthorized', 'A static governor credential must carry an executor or verifier service role.')
  }
}

export class GovernorGateway {
  private readonly lifecycle: GovernorLifecycle
  private readonly identity: GovernorIdentity
  private readonly mapping: GovernorRoleMapping

  constructor(options: GovernorGatewayOptions) {
    if (!isPlainObject(options) || options.lifecycle === undefined) {
      refuse('invalid-input', 'Governor gateway options require a lifecycle.')
    }
    this.lifecycle = options.lifecycle
    this.identity = this.lifecycle.identityConfig()
    this.mapping = parseGovernorRoleMapping(options.roleAssignments, this.identity)
  }

  roleMapping(): GovernorRoleMapping {
    return { ...this.mapping }
  }

  private authorize(caller: GovernorAuthenticatedCaller, action: GovernorAction): GovernorRole {
    const required = GOVERNOR_ACTION_ROLES[action]
    const mapped = resolveGovernorRole(caller.principal.principalId, this.mapping)
    if (mapped === undefined) {
      refuse('unauthorized', `Principal ${caller.principal.principalId} has no governor role mapping.`)
    }
    if (required !== 'any' && mapped !== required) {
      refuse('unauthorized', `Governor role ${mapped} is not permitted to perform ${action}; the ${required} role is required.`)
    }
    if (caller.principal.tenantId !== this.identity.tenantId) {
      refuse('unauthorized', `Governor actions require tenant ${this.identity.tenantId}.`)
    }
    if (mapped === 'authority') {
      if (this.mapping.authority !== this.identity.authorityPrincipalId) {
        refuse('unauthorized', 'Governor role mapping does not match the configured authority principal.')
      }
      if (caller.credential !== 'authority-assertion') {
        refuse('unauthorized', 'Governor authority actions require an Ed25519 authority assertion; static tokens and shared-secret assertions are refused.')
      }
      if (caller.principal.human !== true) {
        refuse('unauthorized', 'Governor authority actions require a verified human principal.')
      }
    } else {
      if (caller.principal.human !== false) {
        refuse('unauthorized', 'Governor service roles require a non-human service principal.')
      }
      if (caller.credential === 'authority-assertion') {
        refuse('unauthorized', 'An Ed25519 authority assertion cannot perform a non-authority service action.')
      }
      if (caller.principal.principalId === this.identity.verifierPrincipalId
        && caller.principal.principalId === this.identity.executorPrincipalId) {
        refuse('unauthorized', 'Governor service principals must be distinct.')
      }
      if (caller.credential === 'static-token' && caller.staticRole !== mapped) {
        refuse('unauthorized', `Static token for ${caller.principal.principalId} does not carry the ${mapped} governor service role.`)
      }
    }
    return mapped
  }

  /** Dispatch one authenticated governor action. Body fields are untrusted input only. */
  async dispatch(caller: unknown, body: unknown): Promise<unknown> {
    assertCallerShape(caller)
    if (!isPlainObject(body)) refuse('invalid-input', 'A governor action body must be a JSON object.')
    for (const key of Object.keys(body)) {
      if (FORBIDDEN_IDENTITY_FIELDS.has(key)) {
        refuse('invalid-input', `Request body field ${key} is refused; identity and role come from server authentication.`)
      }
    }
    const action = body.action
    if (typeof action !== 'string' || !(GOVERNOR_ACTIONS as readonly string[]).includes(action)) {
      refuse('invalid-input', 'Unknown governor action.')
    }
    const allowed = ACTION_FIELDS[action as GovernorAction]
    for (const key of Object.keys(body)) {
      if (!allowed.includes(key)) {
        refuse('invalid-input', `Governor action ${action} does not accept field ${key}.`)
      }
    }

    const mapped = this.authorize(caller, action as GovernorAction)
    const principal = governorPrincipalForRole(mapped, this.mapping)

    switch (action as GovernorAction) {
      case 'bootstrap-charter':
        return this.lifecycle.bootstrapCharter(principal, body.charter, body.justification)
      case 'amend-charter':
        return this.lifecycle.amendCharter(principal, body.charter, body.justification)
      case 'approve':
        return this.lifecycle.approve(principal, body.proposalId as string, body.approval as never)
      case 'accept':
        return this.lifecycle.accept(principal, body.proposalId as string)
      case 'reject':
        return this.lifecycle.reject(principal, body.proposalId as string, body.reason)
      case 'resolve-quarantine':
        return this.lifecycle.resolveQuarantine(principal, body.quarantineId as string, body.resolution as never)
      case 'submit':
        return this.lifecycle.submit(principal, body.raw as string)
      case 'evaluate':
        return this.lifecycle.evaluate(principal, body.proposalId as string)
      case 'status':
        return {
          identity: this.lifecycle.identityConfig(),
          charter: await this.lifecycle.currentCharter(),
        }
    }
  }
}

export function createGovernorGateway(options: GovernorGatewayOptions): GovernorGateway {
  return new GovernorGateway(options)
}
