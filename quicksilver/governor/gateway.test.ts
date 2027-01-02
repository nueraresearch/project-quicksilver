/**
 * Governor gateway and trusted role mapping tests (authentication boundary).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'

import { QuicksilverRefusal } from '../utils/refusal.ts'
import { createGovernorGateway, type GovernorAuthenticatedCaller } from './gateway.ts'
import { parseGovernorRoleMapping, resolveGovernorRole } from './roles.ts'
import { AUTHORITY, JUSTIFICATION, charterInput, openGovernorTestFixture, rawProposal } from './fixtures.ts'
import { DEFAULT_GOVERNOR_IDENTITY, GOVERNOR_PRINCIPALS } from './types.ts'
import * as governorBarrel from './index.ts'

const AT = new Date('2026-12-21T12:00:00.000Z')
const ROLE_ASSIGNMENTS = [
  { principalId: GOVERNOR_PRINCIPALS.authority, role: 'authority' },
  { principalId: GOVERNOR_PRINCIPALS.executor, role: 'executor' },
  { principalId: GOVERNOR_PRINCIPALS.verifier, role: 'verifier' },
]

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

async function setup() {
  const fixture = await openGovernorTestFixture({ prefix: 'governor-gateway-', start: AT, bootstrap: false })
  const gateway = createGovernorGateway({ lifecycle: fixture.governor, roleAssignments: ROLE_ASSIGNMENTS })
  return { dir: fixture.dir, repository: fixture.repository, lifecycle: fixture.governor, gateway }
}

const authorityCaller: GovernorAuthenticatedCaller = {
  principal: { principalId: GOVERNOR_PRINCIPALS.authority, tenantId: 'governor', human: true },
  credential: 'authority-assertion',
}

const executorCaller: GovernorAuthenticatedCaller = {
  principal: { principalId: GOVERNOR_PRINCIPALS.executor, tenantId: 'governor', human: false },
  credential: 'static-token',
  staticRole: 'executor',
}

const verifierCaller: GovernorAuthenticatedCaller = {
  principal: { principalId: GOVERNOR_PRINCIPALS.verifier, tenantId: 'governor', human: false },
  credential: 'static-token',
  staticRole: 'verifier',
}

test('role mapping: accepts the explicit three-role map and resolves only mapped principals', () => {
  const mapping = parseGovernorRoleMapping(ROLE_ASSIGNMENTS, DEFAULT_GOVERNOR_IDENTITY)
  assert.deepEqual(mapping, {
    authority: 'jeremy-bebe',
    executor: 'governor-executor',
    verifier: 'governor-verifier',
  })
  assert.equal(resolveGovernorRole('jeremy-bebe', mapping), 'authority')
  assert.equal(resolveGovernorRole('governor-executor', mapping), 'executor')
  assert.equal(resolveGovernorRole('governor-verifier', mapping), 'verifier')
  assert.equal(resolveGovernorRole('someone-else', mapping), undefined)
  assert.equal(resolveGovernorRole(GOVERNOR_PRINCIPALS.lifecycle, mapping), undefined)
})

test('role mapping: refuses duplicate, conflicting, unknown, unmapped, lifecycle, and identity-mismatched assignments', () => {
  const identity = DEFAULT_GOVERNOR_IDENTITY
  const parse = (assignments: unknown) => parseGovernorRoleMapping(assignments, identity)

  assert.throws(() => parse([]), refusesCode('invalid-input'))
  assert.throws(() => parse('not-a-list'), refusesCode('invalid-input'))
  assert.throws(() => parse([{ principalId: 'jeremy-bebe', role: 'superuser' }]), refusesCode('invalid-input'), 'unknown role')
  assert.throws(
    () => parse([...ROLE_ASSIGNMENTS, { principalId: 'governor-extra', role: 'executor' }]),
    refusesCode('invalid-input'),
    'duplicate/conflicting role assignment',
  )
  assert.throws(
    () => parse([...ROLE_ASSIGNMENTS, { principalId: 'jeremy-bebe', role: 'verifier' }]),
    refusesCode('invalid-input'),
    'duplicate principal assignment',
  )
  assert.throws(
    () => parse(ROLE_ASSIGNMENTS.map((entry) => (entry.principalId === 'governor-verifier' ? { ...entry, principalId: GOVERNOR_PRINCIPALS.lifecycle } : entry))),
    refusesCode('invalid-input'),
    'lifecycle has no external credential',
  )
  assert.throws(
    () => parse(ROLE_ASSIGNMENTS.map((entry) => (entry.role === 'authority' ? { ...entry, principalId: 'someone-else' } : entry))),
    refusesCode('invalid-input'),
    'authority role must match governor identity',
  )
  assert.throws(
    () => parse(ROLE_ASSIGNMENTS.map((entry) => (entry.role === 'executor' ? { ...entry, principalId: 'governor-verifier' } : entry))),
    refusesCode('invalid-input'),
    'executor role must match governor identity',
  )
  assert.throws(() => parse(ROLE_ASSIGNMENTS.slice(0, 2)), refusesCode('invalid-input'), 'missing verifier role')
  assert.throws(
    () => parse(ROLE_ASSIGNMENTS.map((entry) => ({ ...entry, extra: true }))),
    refusesCode('invalid-input'),
    'unknown assignment field',
  )
  assert.throws(
    () => parseGovernorRoleMapping(ROLE_ASSIGNMENTS, { ...identity, soleOperatorId: 'someone-else' }),
    refusesCode('invalid-input'),
    'sole operator must match authority',
  )
})

test('gateway: authority role performs bootstrap and amendment with an OIDC assertion principal', async (t) => {
  const { dir, gateway } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))

  const charter = await gateway.dispatch(authorityCaller, {
    action: 'bootstrap-charter',
    charter: charterInput(),
    justification: JUSTIFICATION,
  }) as { version: number; approvedBy: string }
  assert.equal(charter.version, 1)
  assert.equal(charter.approvedBy, 'jeremy-bebe')

  const amended = await gateway.dispatch(authorityCaller, {
    action: 'amend-charter',
    charter: charterInput({ authorizedObjective: 'A narrowed governor objective after review' }),
    justification: 'Narrow the objective under the same OIDC authority path.',
  }) as { version: number }
  assert.equal(amended.version, 2)

  const status = await gateway.dispatch(verifierCaller, { action: 'status' }) as { identity: { tenantId: string } }
  assert.equal(status.identity.tenantId, 'governor')
})

test('gateway: static authority credentials, human flag alone, wrong roles, and wrong tenants are refused', async (t) => {
  const { dir, gateway } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bootstrap = { action: 'bootstrap-charter', charter: charterInput(), justification: JUSTIFICATION }

  // A static token can never act as the authority, even if it somehow names the mapped principal.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'jeremy-bebe', tenantId: 'governor', human: true }, credential: 'static-token' },
      bootstrap,
    ),
    refusesCode('unauthorized'),
  )
  // A shared-secret assertion (qsa1) cannot perform human-authority actions.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'jeremy-bebe', tenantId: 'governor', human: true }, credential: 'assertion' },
      bootstrap,
    ),
    refusesCode('unauthorized'),
  )
  // The mapped authority principal without the verified human flag is refused.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'jeremy-bebe', tenantId: 'governor', human: false }, credential: 'authority-assertion' },
      bootstrap,
    ),
    refusesCode('unauthorized'),
  )
  // A generic human flag on an unmapped principal grants nothing.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'someone-else', tenantId: 'governor', human: true }, credential: 'authority-assertion' },
      bootstrap,
    ),
    refusesCode('unauthorized'),
  )
  // The lifecycle principal has no external credential or role.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: GOVERNOR_PRINCIPALS.lifecycle, tenantId: 'governor', human: false }, credential: 'assertion' },
      { action: 'status' },
    ),
    refusesCode('unauthorized'),
  )
  // Executor and verifier cannot perform authority actions.
  await assert.rejects(gateway.dispatch(executorCaller, bootstrap), refusesCode('unauthorized'))
  await assert.rejects(gateway.dispatch(verifierCaller, { action: 'approve', proposalId: 'p', approval: {} }), refusesCode('unauthorized'))
  // Static service tokens must carry their distinct service role.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'governor-executor', tenantId: 'governor', human: false }, credential: 'static-token' },
      { action: 'submit', raw: rawProposal() },
    ),
    refusesCode('unauthorized'),
  )
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'governor-executor', tenantId: 'governor', human: false }, credential: 'static-token', staticRole: 'verifier' },
      { action: 'submit', raw: rawProposal() },
    ),
    refusesCode('unauthorized'),
  )
  // Authority assertions are bound to the governor tenant.
  await assert.rejects(
    gateway.dispatch(
      { principal: { principalId: 'jeremy-bebe', tenantId: 'default', human: true }, credential: 'authority-assertion' },
      bootstrap,
    ),
    refusesCode('unauthorized'),
  )
  // A forged caller shape is refused.
  await assert.rejects(gateway.dispatch({ principal: { principalId: 7 }, credential: 'assertion' }, bootstrap), refusesCode('unauthorized'))
  await assert.rejects(gateway.dispatch(null, bootstrap), refusesCode('unauthorized'))
})

test('gateway: forged principal and role fields in request bodies are refused and never reach the lifecycle', async (t) => {
  const { dir, gateway, repository } = await setup()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const bootstrap = { action: 'bootstrap-charter', charter: charterInput(), justification: JUSTIFICATION }

  for (const field of ['principal', 'principalId', 'verifiedPrincipal', 'caller', 'role', 'governorRole', 'credential', 'human']) {
    await assert.rejects(
      gateway.dispatch(executorCaller, { ...bootstrap, [field]: 'jeremy-bebe' }),
      refusesCode('invalid-input'),
      `forged field ${field}`,
    )
  }
  await assert.rejects(
    gateway.dispatch(authorityCaller, { action: 'status', extra: 'x' }),
    refusesCode('invalid-input'),
  )
  assert.equal((await repository.list({ tenantId: 'governor', principalId: 'governor-test' }, 'charter')).length, 0)

  await gateway.dispatch(authorityCaller, { ...bootstrap })
  // Executor submit uses the mapped non-human principal, never a body principal.
  const submitted = await gateway.dispatch(executorCaller, { action: 'submit', raw: rawProposal() }) as {
    id: string
    fields: { submittedBy: string }
  }
  assert.equal(submitted.fields.submittedBy, 'governor-executor')
  assert.notEqual(submitted.fields.submittedBy as string, 'jeremy-bebe')
})

test('barrel: raw governor authority methods are no longer publicly exported', () => {
  assert.equal('GovernorLifecycle' in governorBarrel, false)
  assert.equal('bootstrapCharter' in governorBarrel, false)
  assert.equal('amendCharter' in governorBarrel, false)
  assert.equal('assertCharterAuthority' in governorBarrel, false)
  assert.equal('createGovernorGateway' in governorBarrel, true)
  assert.equal('parseGovernorRoleMapping' in governorBarrel, true)
})

test('authority fixture still uses the configured principal name', () => {
  assert.equal(AUTHORITY.principalId, 'jeremy-bebe')
})
