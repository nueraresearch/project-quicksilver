import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { createNativeHost } from '@quicksilver/strapi-plugin-quicksilver/host/server.ts'
import { digestToken } from '@quicksilver/strapi-plugin-quicksilver/host/config.ts'
import {
  ContentAdminRefusal,
  contentAdminAction,
  contentAdminCreate,
  contentAdminGet,
  contentAdminList,
  contentAdminOverview,
  contentAdminRevisions,
  contentAdminUpdate,
  nativeContentStoreDir,
} from './native-content-admin.ts'

const caller = { principalId: 'entity-content-admin', principalKind: 'human' as const }

test('the native content admin creates, edits, publishes, archives, deletes and restores in one tenant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-content-admin-web-'))
  const env = { QUICKSILVER_NATIVE_CONTENT_STORE_DIR: root, QUICKSILVER_TENANT_ID: 'tenant-a' }
  try {
    assert.equal(nativeContentStoreDir(env), root)
    const overview = await contentAdminOverview(caller, env)
    assert.equal(overview.source, 'native-local')
    assert.ok(overview.stores.some((store) => store.name === 'qs_policies' && store.editable))
    assert.ok(overview.stores.some((store) => store.name === 'qs_content_reviews' && !store.editable))

    const created = await contentAdminCreate(caller, 'qs_policies', { name: 'Native policy', effect: 'allow' }, 'policy-native', env)
    assert.equal(created.id, 'policy-native')
    assert.equal(created.revision, 1)

    const page = await contentAdminList(caller, 'qs_policies', {}, env)
    assert.equal(page.records.length, 1)

    const updated = await contentAdminUpdate(caller, 'qs_policies', 'policy-native', { name: 'Native policy v2' }, 1, env)
    assert.equal(updated.revision, 2)
    assert.equal(updated.name, 'Native policy v2')

    await assert.rejects(
      () => contentAdminUpdate(caller, 'qs_policies', 'policy-native', { name: 'stale' }, 1, env),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 409 && error.code === 'conflict',
    )

    const published = await contentAdminAction(caller, 'qs_policies', 'policy-native', 'publish', { revision: 2, expectedRevision: 2 }, env)
    assert.equal(published.published_revision, 2)

    const archived = await contentAdminAction(caller, 'qs_policies', 'policy-native', 'archive', { expectedRevision: 2 }, env)
    assert.equal(archived.lifecycle, 'archived')

    const deleted = await contentAdminAction(caller, 'qs_policies', 'policy-native', 'delete', { expectedRevision: 3 }, env)
    assert.equal(typeof deleted.deleted_at, 'string')
    assert.equal((await contentAdminList(caller, 'qs_policies', {}, env)).records.length, 0)
    assert.equal((await contentAdminList(caller, 'qs_policies', { includeDeleted: true }, env)).records.length, 1)

    await contentAdminAction(caller, 'qs_policies', 'policy-native', 'restore', { expectedRevision: 4 }, env)
    assert.equal((await contentAdminGet(caller, 'qs_policies', 'policy-native', env)).deleted_at, null)

    const revisions = await contentAdminRevisions(caller, 'qs_policies', 'policy-native', env)
    assert.equal(revisions.length, 5)

    const tenantB = { ...env, QUICKSILVER_TENANT_ID: 'tenant-b' }
    assert.equal((await contentAdminList(caller, 'qs_policies', {}, tenantB)).records.length, 0)
    // The id exists in tenant A, so tenant B's read is a cross-tenant refusal.
    await assert.rejects(
      () => contentAdminGet(caller, 'qs_policies', 'policy-native', tenantB),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 403 && error.code === 'tenant-mismatch',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('content administration refuses an unauthenticated caller, reserved fields and the Sanity source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-content-admin-refuse-'))
  const env = { QUICKSILVER_NATIVE_CONTENT_STORE_DIR: root, QUICKSILVER_TENANT_ID: 'tenant-a' }
  try {
    await assert.rejects(
      () => contentAdminOverview({ principalId: '' }, env),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 401,
    )
    await assert.rejects(
      () => contentAdminOverview({ principalId: 'entity-service', principalKind: 'service' }, env),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 403 && error.code === 'unauthorized',
    )
    await assert.rejects(
      () => contentAdminCreate(caller, 'qs_policies', { tenant_id: 'tenant-b' }, undefined, env),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 400,
    )
    await assert.rejects(
      () => contentAdminCreate(caller, 'qs_content_reviews', { note: 'append-only' }, undefined, env),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 400,
    )
    await assert.rejects(
      () => contentAdminOverview(caller, { ...env, QUICKSILVER_READ_SOURCE: 'sanity' }),
      (error: unknown) => error instanceof ContentAdminRefusal && error.status === 503 && error.code === 'sanity-admin-not-native',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the content admin uses the native host when one is configured', async () => {
  const root = await mkdtemp(join(tmpdir(), 'qs-content-admin-host-'))
  const token = `content-admin-host-${'k'.repeat(24)}`
  const assertionKey = `content-admin-assertion-${'z'.repeat(24)}`
  const host = createNativeHost({
    config: {
      dataDir: root,
      assertionKey,
      tokens: [{ digest: digestToken(token), tenantId: 'tenant-a', principalId: 'entity-admin', human: true }],
    },
  })
  try {
    const { url } = await host.listen(0, '127.0.0.1')
    const env = {
      QUICKSILVER_NATIVE_API_URL: url,
      QUICKSILVER_NATIVE_ASSERTION_KEY: assertionKey,
      QUICKSILVER_TENANT_ID: 'tenant-a',
    }
    const overview = await contentAdminOverview(caller, env)
    assert.equal(overview.source, 'native')
    const created = await contentAdminCreate(caller, 'qs_policies', { name: 'Host policy' }, 'policy-host', env)
    assert.equal(created.id, 'policy-host')
    assert.equal((await contentAdminList(caller, 'qs_policies', {}, env)).records.length, 1)
    const updated = await contentAdminUpdate(caller, 'qs_policies', 'policy-host', { name: 'Host policy v2' }, 1, env)
    assert.equal(updated.revision, 2)
  } finally {
    await host.close()
    await rm(root, { recursive: true, force: true })
  }
})
