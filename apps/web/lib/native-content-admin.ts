/**
 * The console's native content administration client.
 *
 * The native host is the default source; with no host configured the console
 * opens the same C1 store in process. Sanity is refused, because this surface
 * exists to replace Studio, not to sit in front of it.
 *
 * Every call derives the tenant and actor from the authenticated caller. No
 * request body, query parameter or record supplies either one.
 */
import { legacySanitySelection } from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'
import { createHostContentStore, type ContentAdminPage, type ContentStoreDescription } from '@quicksilver/strapi-plugin-quicksilver/host/content-store.ts'
import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import type { ContentSection } from '@quicksilver/strapi-plugin-quicksilver/cms/catalog-sections.ts'
import { nativeGet, nativeHostFor, NativeHostError, nativePost, readSource, type NativeCaller } from './native-host.ts'
import { nativeOperatorStoreDir } from './native-operator-store.ts'

export const NATIVE_CONTENT_STORE_ENV = 'QUICKSILVER_NATIVE_CONTENT_STORE_DIR'

export class ContentAdminRefusal extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ContentAdminRefusal'
    this.status = status
    this.code = code
  }
}

export interface ContentAdminOverview {
  sections: ContentSection[]
  stores: ContentStoreDescription[]
  source: 'native' | 'native-local'
}

export interface ContentAdminRecord extends Record<string, unknown> {
  id: string
  revision: number
}

type Env = Readonly<Record<string, string | undefined>>

/** Where the native content store lives when no host is configured. */
export function nativeContentStoreDir(env: Env = process.env): string {
  const configured =
    env[NATIVE_CONTENT_STORE_ENV]?.trim() ||
    env.QUICKSILVER_NATIVE_OPERATOR_STORE_DIR?.trim() ||
    env.QUICKSILVER_NATIVE_DATA_DIR?.trim() ||
    env.QUICKSILVER_DATA_DIR?.trim()
  return configured || nativeOperatorStoreDir(env)
}

function localStore(env: Env) {
  return createHostContentStore(nativeContentStoreDir(env))
}

function hostSettings(caller: NativeCaller, env: Env) {
  const retired = legacySanitySelection(env)
  if (retired !== null) {
    throw new ContentAdminRefusal(
      503,
      'sanity-admin-not-native',
      `The native content administration surface is not available while ${retired}=sanity is selected.`,
    )
  }
  const source = readSource(env)
  if (source.kind === 'native') return nativeHostFor(source, caller)
  if (source.kind === 'sanity') {
    throw new ContentAdminRefusal(
      503,
      'sanity-admin-not-native',
      'The native content administration surface is not available while Sanity is the selected read source.',
    )
  }
  if (source.kind === 'invalid') throw new ContentAdminRefusal(503, 'misconfigured', source.error)
  return null
}

function ensureCaller(caller: NativeCaller): void {
  if (typeof caller?.principalId !== 'string' || caller.principalId.trim() === '') {
    throw new ContentAdminRefusal(401, 'unauthenticated', 'An authenticated principal is required to administer content.')
  }
  if (caller.principalKind !== 'human') {
    throw new ContentAdminRefusal(403, 'unauthorized', 'Only a verified human principal may administer content.')
  }
}

function path(store: string, id?: string, action?: string): string {
  const encodedStore = encodeURIComponent(store)
  const base = `/api/content/${encodedStore}`
  if (id === undefined) return base
  const encodedId = encodeURIComponent(id)
  return action === undefined ? `${base}/${encodedId}` : `${base}/${encodedId}/${action}`
}

/** One refusal shape for every content admin failure, with no credential detail. */
export function contentAdminRefusal(error: unknown): ContentAdminRefusal {
  if (error instanceof ContentAdminRefusal) return error
  if (error instanceof NativeHostError) {
    return new ContentAdminRefusal(error.status ?? 503, 'native-unavailable', error.message)
  }
  if (error instanceof QuicksilverRefusal || (error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'QuicksilverRefusal')) {
    const refusal = error as QuicksilverRefusal
    const status =
      refusal.code === 'unknown-record' ? 404
        : refusal.code === 'tenant-mismatch' || refusal.code === 'unauthorized' || refusal.code === 'separation-of-duties' ? 403
          : refusal.code === 'conflict' ? 409
            : refusal.code === 'store-failure' ? 503
              : 400
    return new ContentAdminRefusal(status, refusal.code, refusal.message)
  }
  const repositoryCode = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
  if (repositoryCode === 'NotFound') return new ContentAdminRefusal(404, 'unknown-record', 'The record was not found in this tenant.')
  if (repositoryCode === 'RevisionConflict') return new ContentAdminRefusal(409, 'conflict', 'The record changed since it was read; reload and retry.')
  if (repositoryCode === 'CrossTenantRelation') return new ContentAdminRefusal(403, 'tenant-mismatch', 'The record belongs to another tenant.')
  return new ContentAdminRefusal(503, 'content-admin-unavailable', 'The native content store is unavailable.')
}

export async function contentAdminOverview(
  caller: NativeCaller,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ContentAdminOverview> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const body = (await nativeGet<unknown>(host, '/api/content', fetcher)) as {
      sections?: ContentSection[]
      stores?: ContentStoreDescription[]
    }
    return { sections: body.sections ?? [], stores: body.stores ?? [], source: 'native' }
  }
  const store = localStore(env)
  return { sections: store.sections(), stores: store.stores(), source: 'native-local' }
}

export async function contentAdminList(
  caller: NativeCaller,
  storeName: string,
  options: { includeDeleted?: boolean; cursor?: string; limit?: number } = {},
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ContentAdminPage> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const query = new URLSearchParams()
    if (options.includeDeleted) query.set('includeDeleted', '1')
    if (options.cursor !== undefined) query.set('cursor', options.cursor)
    if (options.limit !== undefined) query.set('limit', String(options.limit))
    const suffix = query.toString() === '' ? '' : `?${query.toString()}`
    return nativeGet<ContentAdminPage>(host, `${path(storeName)}${suffix}`, fetcher)
  }
  try {
    return await localStore(env).list(nativeContentTenant(env), storeName, options)
  } catch (error) {
    throw contentAdminRefusal(error)
  }
}

/** The local store's tenant is the console's configured tenant. */
function nativeContentTenant(env: Env): string {
  return env.QUICKSILVER_TENANT_ID?.trim() || 'default'
}

export async function contentAdminGet(
  caller: NativeCaller,
  storeName: string,
  id: string,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ContentAdminRecord> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const body = (await nativeGet<{ record: ContentAdminRecord }>(host, path(storeName, id), fetcher))
    return body.record
  }
  try {
    return await localStore(env).get(nativeContentTenant(env), storeName, id) as ContentAdminRecord
  } catch (error) {
    throw contentAdminRefusal(error)
  }
}

export async function contentAdminRevisions(
  caller: NativeCaller,
  storeName: string,
  id: string,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, unknown>[]> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const body = (await nativeGet<{ revisions: Record<string, unknown>[] }>(host, path(storeName, id, 'revisions'), fetcher))
    return body.revisions
  }
  try {
    return await localStore(env).revisions(nativeContentTenant(env), storeName, id)
  } catch (error) {
    throw contentAdminRefusal(error)
  }
}

export async function contentAdminCreate(
  caller: NativeCaller,
  storeName: string,
  fields: Record<string, unknown>,
  id?: string,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ContentAdminRecord> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const body = (await nativePost<{ record: ContentAdminRecord }>(host, path(storeName), {
      fields,
      ...(id === undefined ? {} : { id }),
    }, fetcher))
    return body.record
  }
  try {
    return await localStore(env).create(nativeContentTenant(env), storeName, fields, caller.principalId, id) as ContentAdminRecord
  } catch (error) {
    throw contentAdminRefusal(error)
  }
}

export async function contentAdminUpdate(
  caller: NativeCaller,
  storeName: string,
  id: string,
  fields: Record<string, unknown>,
  expectedRevision: number,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ContentAdminRecord> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const body = (await nativePost<{ record: ContentAdminRecord }>(host, path(storeName, id), { fields, expectedRevision }, fetcher))
    return body.record
  }
  try {
    return await localStore(env).update(nativeContentTenant(env), storeName, id, fields, expectedRevision, caller.principalId) as ContentAdminRecord
  } catch (error) {
    throw contentAdminRefusal(error)
  }
}

export async function contentAdminAction(
  caller: NativeCaller,
  storeName: string,
  id: string,
  action: 'publish' | 'archive' | 'delete' | 'restore',
  body: { revision?: number; expectedRevision: number },
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ContentAdminRecord> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    return (await nativePost<{ record: ContentAdminRecord }>(host, path(storeName, id, action), body, fetcher)).record
  }
  const local = localStore(env)
  const tenant = nativeContentTenant(env)
  try {
    if (action === 'publish') {
      return await local.publish(tenant, storeName, id, body.revision ?? 0, body.expectedRevision, caller.principalId) as ContentAdminRecord
    }
    if (action === 'archive') return await local.archive(tenant, storeName, id, body.expectedRevision, caller.principalId) as ContentAdminRecord
    if (action === 'delete') return await local.softDelete(tenant, storeName, id, body.expectedRevision, caller.principalId) as ContentAdminRecord
    return await local.restore(tenant, storeName, id, body.expectedRevision, caller.principalId) as ContentAdminRecord
  } catch (error) {
    throw contentAdminRefusal(error)
  }
}
