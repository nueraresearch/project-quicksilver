/**
 * The console's native host-shadow client.
 *
 * Source records are the native shadow log. The owner's overlay (verdict,
 * outcome and note) is the only writable part. The host is the default source;
 * with no host configured the console opens the same native store in process.
 * Sanity is refused because this surface is the native replacement, not a
 * second editor over the legacy log.
 */
import { legacySanitySelection } from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'
import { createHostShadowStore, type HostShadowRecord } from '@quicksilver/strapi-plugin-quicksilver/host/shadow-store.ts'
import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import { nativeGet, nativeHostFor, NativeHostError, nativePost, readSource, type NativeCaller } from './native-host.ts'
import { nativeOperatorStoreDir } from './native-operator-store.ts'
import { resolveCallerTenant } from './native-tenant.ts'

export const NATIVE_SHADOW_STORE_ENV = 'QUICKSILVER_NATIVE_SHADOW_STORE_DIR'

export class ShadowAdminRefusal extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'ShadowAdminRefusal'
    this.status = status
    this.code = code
  }
}

export interface ShadowOverview {
  records: HostShadowRecord[]
  source: 'native' | 'native-local'
}

type Env = Readonly<Record<string, string | undefined>>

export function nativeShadowStoreDir(env: Env = process.env): string {
  const configured =
    env[NATIVE_SHADOW_STORE_ENV]?.trim() ||
    env.QUICKSILVER_NATIVE_OPERATOR_STORE_DIR?.trim() ||
    env.QUICKSILVER_NATIVE_DATA_DIR?.trim() ||
    env.QUICKSILVER_DATA_DIR?.trim()
  return configured || nativeOperatorStoreDir(env)
}

function localStore(env: Env) {
  return createHostShadowStore(nativeShadowStoreDir(env))
}

function hostSettings(caller: NativeCaller, env: Env) {
  const retired = legacySanitySelection(env)
  if (retired !== null) {
    throw new ShadowAdminRefusal(
      503,
      'sanity-shadow-not-native',
      `The native host shadow store is not available while ${retired}=sanity is selected.`,
    )
  }
  const source = readSource(env)
  if (source.kind === 'native') return nativeHostFor(source, caller)
  if (source.kind === 'sanity') {
    throw new ShadowAdminRefusal(
      503,
      'sanity-shadow-not-native',
      'The native host shadow store is not available while Sanity is the selected read source.',
    )
  }
  if (source.kind === 'invalid') throw new ShadowAdminRefusal(503, 'misconfigured', source.error)
  return null
}

function ensureCaller(caller: NativeCaller): void {
  if (typeof caller?.principalId !== 'string' || caller.principalId.trim() === '') {
    throw new ShadowAdminRefusal(401, 'unauthenticated', 'An authenticated principal is required for the shadow store.')
  }
  if (caller.principalKind !== 'human') {
    throw new ShadowAdminRefusal(403, 'unauthorized', 'Only a verified human principal may use the shadow store.')
  }
}

function tenant(caller: NativeCaller, env: Env): string {
  return resolveCallerTenant(caller, env)
}

function refusal(error: unknown): ShadowAdminRefusal {
  if (error instanceof ShadowAdminRefusal) return error
  if (error instanceof NativeHostError) return new ShadowAdminRefusal(error.status ?? 503, 'native-unavailable', error.message)
  if (error instanceof QuicksilverRefusal || (error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'QuicksilverRefusal')) {
    const value = error as QuicksilverRefusal
    const status =
      value.code === 'unknown-record' ? 404
        : value.code === 'tenant-mismatch' || value.code === 'unauthorized' || value.code === 'separation-of-duties' ? 403
          : value.code === 'conflict' ? 409
            : value.code === 'store-failure' ? 503
              : 400
    return new ShadowAdminRefusal(status, value.code, value.message)
  }
  return new ShadowAdminRefusal(503, 'shadow-store-unavailable', 'The native host shadow store is unavailable.')
}

export function shadowAdminRefusal(error: unknown): ShadowAdminRefusal {
  return refusal(error)
}

export async function shadowOverview(
  caller: NativeCaller,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<ShadowOverview> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    const body = await nativeGet<{ records?: HostShadowRecord[] }>(host, '/api/shadow', fetcher)
    return { records: body.records ?? [], source: 'native' }
  }
  try {
    return { records: await localStore(env).list(tenant(caller, env)), source: 'native-local' }
  } catch (error) {
    throw refusal(error)
  }
}

export async function shadowGet(
  caller: NativeCaller,
  id: string,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<HostShadowRecord> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) return (await nativeGet<{ record: HostShadowRecord }>(host, `/api/shadow/${encodeURIComponent(id)}`, fetcher)).record
  try {
    return await localStore(env).get(tenant(caller, env), id)
  } catch (error) {
    throw refusal(error)
  }
}

export async function shadowCreate(
  caller: NativeCaller,
  fields: Record<string, unknown>,
  id?: string,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<HostShadowRecord> {
  ensureCaller(caller)
  const host = hostSettings(caller, env)
  if (host) {
    return (await nativePost<{ record: HostShadowRecord }>(host, '/api/shadow', {
      fields,
      ...(id === undefined ? {} : { id }),
    }, fetcher)).record
  }
  try {
    return await localStore(env).create(tenant(caller, env), fields, caller.principalId, id)
  } catch (error) {
    throw refusal(error)
  }
}

export async function shadowUpdateOverlay(
  caller: NativeCaller,
  id: string,
  overlay: { verdict?: string | null; outcome?: string | null; note?: string | null },
  expectedRevision: number,
  env: Env = process.env,
  fetcher: typeof fetch = fetch,
): Promise<HostShadowRecord> {
  ensureCaller(caller)
  const body = { expectedRevision, ...overlay }
  const host = hostSettings(caller, env)
  if (host) {
    return (await nativePost<{ record: HostShadowRecord }>(host, `/api/shadow/${encodeURIComponent(id)}`, body, fetcher)).record
  }
  try {
    return await localStore(env).updateOverlay(tenant(caller, env), id, body, caller.principalId)
  } catch (error) {
    throw refusal(error)
  }
}
