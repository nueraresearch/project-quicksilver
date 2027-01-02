/**
 * Host-level governor gateway tests (authentication boundary).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createNativeHost } from './server.ts'
import { digestToken, parseNativeHostConfig } from './config.ts'
import { mintAssertion } from './assertion.ts'
import { MemoryStore, TenantRepository } from '../repository/index.ts'
import { QuicksilverRefusal } from '../utils/refusal.ts'
import { GOVERNOR_TENANT_ID } from '../governor/types.ts'
import { GOVERNOR_PRINCIPALS } from '../governor/types.ts'
import { JUSTIFICATION, charterInput, rawProposal, seedGovernor } from '../governor/fixtures.ts'
import { migrateGovernorState, resolveGovernorStoragePaths } from '../governor/migration.ts'

const at = new Date('2026-12-21T12:00:00.000Z')
const ROLE_ASSIGNMENTS = [
  { principalId: GOVERNOR_PRINCIPALS.authority, role: 'authority' },
  { principalId: GOVERNOR_PRINCIPALS.executor, role: 'executor' },
  { principalId: GOVERNOR_PRINCIPALS.verifier, role: 'verifier' },
]

const EXECUTOR_TOKEN = `governor-executor-token-${'e'.repeat(24)}`
const VERIFIER_TOKEN = `governor-verifier-token-${'v'.repeat(24)}`
const OTHER_TOKEN = `ordinary-tenant-token-${'o'.repeat(24)}`
const ASSERTION_KEY = `governor-host-assertion-key-${'k'.repeat(32)}`
const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` })

function refusesCode(code: string) {
  return (error: unknown): boolean => error instanceof QuicksilverRefusal && error.code === code
}

function baseConfig() {
  return {
    dataDir: 'data',
    tokens: [
      { digest: digestToken(EXECUTOR_TOKEN), tenantId: GOVERNOR_TENANT_ID, principalId: GOVERNOR_PRINCIPALS.executor, governorRole: 'executor' },
      { digest: digestToken(VERIFIER_TOKEN), tenantId: GOVERNOR_TENANT_ID, principalId: GOVERNOR_PRINCIPALS.verifier, governorRole: 'verifier' },
      { digest: digestToken(OTHER_TOKEN), tenantId: 'default', principalId: 'entity-ordinary', human: true },
    ],
    assertionKey: ASSERTION_KEY,
    governor: { roleAssignments: ROLE_ASSIGNMENTS },
  }
}

async function makeHost() {
  const dataDir = await mkdtemp(join(tmpdir(), 'qs-governor-host-'))
  const config = { ...baseConfig(), dataDir }
  const migrationConfig = { dataDir }
  const paths = resolveGovernorStoragePaths(migrationConfig)
  await mkdir(paths.stateDir, { recursive: true })
  await writeFile(
    paths.inputPath,
    `${JSON.stringify({
      schema: 'gate1-migration-input-v1',
      sourceAudit: { kind: 'default', path: null },
      quiescence: { mode: 'stopped-writer', stoppedAt: at.toISOString() },
    })}\n`,
    'utf8',
  )
  await migrateGovernorState({ config: migrationConfig })
  const repository = new TenantRepository(new MemoryStore(), { now: () => at })
  await seedGovernor(repository)
  const host = createNativeHost({ config, repository })
  const { url } = await host.listen(0)
  return { host, url, repository }
}

function authorityAssertion(overrides: { principalId?: string; human?: boolean; tenantId?: string } = {}): string {
  return mintAssertion({
    key: ASSERTION_KEY,
    tenantId: overrides.tenantId ?? GOVERNOR_TENANT_ID,
    principalId: overrides.principalId ?? GOVERNOR_PRINCIPALS.authority,
    human: overrides.human ?? true,
    method: 'POST',
    path: '/api/governor/actions',
  })
}

test('governor host: unauthenticated access and generic governor-tenant routes are refused', async () => {
  const { host, url } = await makeHost()
  try {
    for (const path of ['/api/governor/actions', '/api/governor/unknown', '/api/charter', '/api/governor-proposal']) {
      const none = await fetch(`${url}${path}`, { method: 'POST', body: '{}' })
      assert.equal(none.status, 401, `${path} without credential`)
      assert.equal(((await none.json()) as { code: string }).code, 'unauthenticated')
    }
    const wrong = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: bearer('not-a-configured-token'),
      body: '{}',
    })
    assert.equal(wrong.status, 401)

    // A governor-tenant service token cannot reach generic repository routes.
    for (const path of ['/api/charter/charter-v1', '/api/governor-proposal/proposal-x']) {
      const blocked = await fetch(`${url}${path}`, { method: 'PUT', headers: bearer(EXECUTOR_TOKEN), body: '{"fields":{}}' })
      assert.equal(blocked.status, 403, path)
      assert.equal(((await blocked.json()) as { code: string }).code, 'governor-gateway-required')
    }
    // Another tenant's ordinary token is still refused at the governor route.
    const ordinary = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: bearer(OTHER_TOKEN),
      body: JSON.stringify({ action: 'status' }),
    })
    assert.equal(ordinary.status, 403)
  } finally {
    await host.close()
  }
})

test('governor host: OIDC assertion authority bootstraps, while static tokens, wrong roles, and forged fields are refused', async () => {
  const { host, url } = await makeHost()
  try {
    // No static authority token is configured; authority comes only from the assertion principal mapped to authority.
    const bootstrapBody = JSON.stringify({
      action: 'bootstrap-charter',
      charter: charterInput(),
      justification: JUSTIFICATION,
    })
    const bootstrapped = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(authorityAssertion()), 'content-type': 'application/json' },
      body: bootstrapBody,
    })
    assert.equal(bootstrapped.status, 200)
    const bootBody = (await bootstrapped.json()) as { result: { version: number; approvedBy: string } }
    assert.equal(bootBody.result.version, 1)
    assert.equal(bootBody.result.approvedBy, 'jeremy-bebe')

    const amended = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(authorityAssertion()), 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'amend-charter',
        charter: charterInput({ authorizedObjective: 'A narrowed objective after the authentication boundary' }),
        justification: 'Amend charter through the same OIDC assertion authority chain.',
      }),
    })
    assert.equal(amended.status, 200)
    assert.equal(((await amended.json()) as { result: { version: number } }).result.version, 2)

    // Executor static token carries its distinct service role and can submit.
    const submitted = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(EXECUTOR_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'submit', raw: rawProposal() }),
    })
    assert.equal(submitted.status, 200)
    assert.equal(((await submitted.json()) as { result: { fields: { submittedBy: string } } }).result.fields.submittedBy, 'governor-executor')

    // Executor and verifier cannot bootstrap; human: false authority cannot bootstrap.
    for (const token of [EXECUTOR_TOKEN, VERIFIER_TOKEN]) {
      const refused = await fetch(`${url}/api/governor/actions`, {
        method: 'POST',
        headers: { ...bearer(token), 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'amend-charter', charter: charterInput(), justification: JUSTIFICATION }),
      })
      assert.equal(refused.status, 403)
    }
    const nonHuman = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(authorityAssertion({ human: false })), 'content-type': 'application/json' },
      body: bootstrapBody,
    })
    assert.equal(nonHuman.status, 403)
    const unmapped = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(authorityAssertion({ principalId: 'someone-else', human: true })), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'status' }),
    })
    assert.equal(unmapped.status, 403)

    // Forged principal/role fields in the body are refused before any action runs.
    const forged = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(authorityAssertion()), 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'amend-charter',
        charter: charterInput(),
        justification: JUSTIFICATION,
        principal: { principalId: 'jeremy-bebe', human: true },
        role: 'authority',
      }),
    })
    assert.equal(forged.status, 400)
    assert.equal(((await forged.json()) as { code: string }).code, 'invalid-input')

    // The protected status action still works for a mapped service role.
    const status = await fetch(`${url}/api/governor/actions`, {
      method: 'POST',
      headers: { ...bearer(VERIFIER_TOKEN), 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'status' }),
    })
    assert.equal(status.status, 200)
    assert.equal(((await status.json()) as { result: { charter: { version: number } } }).result.charter.version, 2)
  } finally {
    await host.close()
  }
})

test('governor host config: static authority tokens, bootstrap tokens, lifecycle tokens, and mismatched service roles are refused', () => {
  const token = (overrides: Record<string, unknown>) => ({
    digest: digestToken(overrides.token as string ?? `token-${'x'.repeat(32)}`),
    tenantId: GOVERNOR_TENANT_ID,
    principalId: GOVERNOR_PRINCIPALS.executor,
    ...overrides,
  })

  // Static token mapped to the human authority principal or role.
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ principalId: 'jeremy-bebe', human: true })] }),
    refusesCode('invalid-input'),
  )
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ governorRole: 'authority' })] }),
    refusesCode('invalid-input'),
  )
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ principalId: 'jeremy-bebe', governorRole: 'executor' })] }),
    refusesCode('invalid-input'),
  )
  // No bootstrap credential path exists; the only static service roles are executor and verifier.
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ governorRole: 'bootstrap' })] }),
    refusesCode('invalid-input'),
  )
  // Lifecycle stays internal with no external credential.
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ principalId: 'governor-lifecycle' })] }),
    refusesCode('invalid-input'),
  )
  // Service role tokens must match their distinct principal and must not be human.
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ governorRole: 'verifier' })] }),
    refusesCode('invalid-input'),
  )
  assert.throws(
    () => parseNativeHostConfig({ dataDir: 'data', tokens: [token({ governorRole: 'executor', human: true })] }),
    refusesCode('invalid-input'),
  )
  // A static token mapped to the executor role must carry that role.
  assert.throws(
    () =>
      parseNativeHostConfig({
        dataDir: 'data',
        tokens: [token({ governorRole: undefined, principalId: 'governor-executor' })],
        governor: { roleAssignments: ROLE_ASSIGNMENTS },
      }),
    refusesCode('invalid-input'),
  )
  // A conflicting or duplicate role map fails closed at config parse.
  assert.throws(
    () =>
      parseNativeHostConfig({
        dataDir: 'data',
        tokens: [token({ governorRole: 'executor' })],
        governor: { roleAssignments: [...ROLE_ASSIGNMENTS, { principalId: 'governor-executor', role: 'verifier' }] },
      }),
    refusesCode('invalid-input'),
  )
  assert.throws(
    () =>
      parseNativeHostConfig({
        dataDir: 'data',
        tokens: [token({ governorRole: 'executor' })],
        governor: {
          roleAssignments: ROLE_ASSIGNMENTS.map((entry) => (entry.role === 'authority' ? { ...entry, principalId: 'someone-else' } : entry)),
        },
      }),
    refusesCode('invalid-input'),
  )

  // The valid configuration parses.
  const parsed = parseNativeHostConfig(baseConfig())
  assert.equal(parsed.governor?.roleAssignments.length, 3)
})
