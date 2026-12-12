import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createNativeHost } from './server.ts'
import { digestToken } from './config.ts'

const TOKENS = {
  a: `content-a-${'a'.repeat(24)}`,
  b: `content-b-${'b'.repeat(24)}`,
  service: `content-service-${'s'.repeat(20)}`,
}

const bearer = (token: string): Record<string, string> => ({
  authorization: `Bearer ${token}`,
  'content-type': 'application/json',
})

async function makeHost() {
  const dataDir = await mkdtemp(join(tmpdir(), 'qs-content-admin-'))
  const host = createNativeHost({
    config: {
      dataDir,
      tokens: [
        { digest: digestToken(TOKENS.a), tenantId: 'tenant-a', principalId: 'entity-admin-a', human: true },
        { digest: digestToken(TOKENS.b), tenantId: 'tenant-b', principalId: 'entity-admin-b', human: true },
        { digest: digestToken(TOKENS.service), tenantId: 'tenant-a', principalId: 'service-a' },
      ],
    },
  })
  const { url } = await host.listen(0, '127.0.0.1')
  return { host, url }
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>
}

test('content administration is human-only, tenant-scoped and revision-checked', async () => {
  const { host, url } = await makeHost()
  try {
    const anonymous = await fetch(`${url}/api/content`)
    assert.equal(anonymous.status, 401)

    const service = await fetch(`${url}/api/content`, { headers: bearer(TOKENS.service) })
    assert.equal(service.status, 403, 'a service principal cannot administer content')

    const overview = await fetch(`${url}/api/content`, { headers: bearer(TOKENS.a) })
    assert.equal(overview.status, 200)
    const overviewBody = await json(overview)
    const stores = overviewBody.stores as Array<{ name: string; editable: boolean }>
    assert.ok(stores.some((store) => store.name === 'qs_policies' && store.editable))
    assert.ok(stores.some((store) => store.name === 'qs_content_reviews' && !store.editable))

    const created = await fetch(`${url}/api/content/qs_policies`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ id: 'policy-admin', fields: { name: 'Admin policy', effect: 'allow' } }),
    })
    assert.equal(created.status, 201)
    const createdRecord = (await json(created)).record as Record<string, unknown>
    assert.equal(createdRecord.id, 'policy-admin')
    assert.equal(createdRecord.revision, 1)
    assert.equal('tenant_id' in createdRecord, false, 'the public row does not leak the tenant column')

    const listed = await json(await fetch(`${url}/api/content/qs_policies`, { headers: bearer(TOKENS.a) }))
    assert.equal((listed.records as unknown[]).length, 1)

    const read = await fetch(`${url}/api/content/qs_policies/policy-admin`, { headers: bearer(TOKENS.a) })
    assert.equal(read.status, 200)

    const stale = await fetch(`${url}/api/content/qs_policies/policy-admin`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ fields: { name: 'Stale' }, expectedRevision: 0 }),
    })
    assert.equal(stale.status, 400, 'expectedRevision must be positive')

    const wrongRevision = await fetch(`${url}/api/content/qs_policies/policy-admin`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ fields: { name: 'Stale' }, expectedRevision: 99 }),
    })
    assert.equal(wrongRevision.status, 409)

    const updated = await fetch(`${url}/api/content/qs_policies/policy-admin`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ fields: { name: 'Admin policy v2' }, expectedRevision: 1 }),
    })
    assert.equal(updated.status, 200)
    assert.equal(((await json(updated)).record as { revision: number }).revision, 2)

    const reserved = await fetch(`${url}/api/content/qs_policies/policy-admin`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ fields: { tenant_id: 'tenant-b' }, expectedRevision: 2 }),
    })
    assert.equal(reserved.status, 400, 'tenant_id is never an editable field')

    const published = await fetch(`${url}/api/content/qs_policies/policy-admin/publish`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ revision: 2, expectedRevision: 2 }),
    })
    assert.equal(published.status, 200)
    assert.equal(((await json(published)).record as { published_revision: number }).published_revision, 2)

    const archived = await fetch(`${url}/api/content/qs_policies/policy-admin/archive`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ expectedRevision: 2 }),
    })
    assert.equal(archived.status, 200)
    assert.equal(((await json(archived)).record as { lifecycle: string }).lifecycle, 'archived')

    const deleted = await fetch(`${url}/api/content/qs_policies/policy-admin/delete`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ expectedRevision: 3 }),
    })
    assert.equal(deleted.status, 200)

    const hidden = await json(await fetch(`${url}/api/content/qs_policies`, { headers: bearer(TOKENS.a) }))
    assert.equal((hidden.records as unknown[]).length, 0, 'a soft-deleted row is not in the normal list')
    const withDeleted = await json(
      await fetch(`${url}/api/content/qs_policies?includeDeleted=1`, { headers: bearer(TOKENS.a) }),
    )
    assert.equal((withDeleted.records as unknown[]).length, 1)

    const restored = await fetch(`${url}/api/content/qs_policies/policy-admin/restore`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ expectedRevision: 4 }),
    })
    assert.equal(restored.status, 200)

    const revisions = await json(
      await fetch(`${url}/api/content/qs_policies/policy-admin/revisions`, { headers: bearer(TOKENS.a) }),
    )
    assert.equal((revisions.revisions as unknown[]).length, 5, 'create, update, archive, delete and restore each wrote a revision')

    // The record exists in tenant A, so tenant B's read is a cross-tenant refusal,
    // not a 404: 404 is reserved for an id that exists nowhere.
    const foreignRead = await fetch(`${url}/api/content/qs_policies/policy-admin`, { headers: bearer(TOKENS.b) })
    assert.equal(foreignRead.status, 403)
    assert.equal(((await foreignRead.json()) as { code?: string }).code, 'tenant-mismatch')
    const foreignList = await json(await fetch(`${url}/api/content/qs_policies`, { headers: bearer(TOKENS.b) }))
    assert.equal((foreignList.records as unknown[]).length, 0)

    const appendOnly = await fetch(`${url}/api/content/qs_content_reviews`, {
      method: 'POST',
      headers: bearer(TOKENS.a),
      body: JSON.stringify({ fields: { note: 'not editable' } }),
    })
    assert.equal(appendOnly.status, 400)
  } finally {
    await host.close()
  }
})
