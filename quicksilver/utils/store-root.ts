/**
 * The one documented root resolver for the native stores.
 *
 * Every native store resolves its root through this module instead of reading
 * environment variables on its own. The order is:
 *
 *   1. store-specific overrides, most specific first;
 *   2. `QUICKSILVER_NATIVE_DATA_DIR`;
 *   3. `QUICKSILVER_DATA_DIR`;
 *   4. the caller's fallback (an explicit local default or a test directory).
 *
 * The ontology/seed domain owns one shared root: decisions, entities and the
 * seed corpus live there together, so a decision can reference a seeded entity.
 * The operator/content/shadow stores share a second root: operator records,
 * content administration and the shadow source/overlay rows live together.
 */
export type NativeStoreEnv = Readonly<Record<string, string | undefined>>

export const NATIVE_DATA_DIR_ENV = 'QUICKSILVER_NATIVE_DATA_DIR'
export const NATIVE_SHARED_DATA_DIR_ENV = 'QUICKSILVER_DATA_DIR'
export const NATIVE_ENTITY_STORE_ENV = 'QUICKSILVER_NATIVE_ENTITY_STORE_DIR'
export const NATIVE_DECISION_STORE_ENV = 'QUICKSILVER_NATIVE_DECISION_STORE_DIR'
export const NATIVE_OPERATOR_STORE_ENV = 'QUICKSILVER_NATIVE_OPERATOR_STORE_DIR'
export const NATIVE_CONTENT_STORE_ENV = 'QUICKSILVER_NATIVE_CONTENT_STORE_DIR'
export const NATIVE_SHADOW_STORE_ENV = 'QUICKSILVER_NATIVE_SHADOW_STORE_DIR'

/** Decision, entity and seed records share the ontology root. */
export const ONTOLOGY_STORE_ENV_KEYS = [
  NATIVE_ENTITY_STORE_ENV,
  NATIVE_DECISION_STORE_ENV,
] as const

/** Operator records own the operator root. */
export const OPERATOR_STORE_ENV_KEYS = [NATIVE_OPERATOR_STORE_ENV] as const

/** Content administration shares the operator root unless overridden. */
export const CONTENT_STORE_ENV_KEYS = [
  NATIVE_CONTENT_STORE_ENV,
  NATIVE_OPERATOR_STORE_ENV,
] as const

/** Shadow records share the operator root unless overridden. */
export const SHADOW_STORE_ENV_KEYS = [
  NATIVE_SHADOW_STORE_ENV,
  NATIVE_OPERATOR_STORE_ENV,
] as const

export function resolveNativeStoreDir(
  env: NativeStoreEnv,
  storeEnvKeys: readonly string[],
  fallback: string,
): string {
  for (const key of storeEnvKeys) {
    const configured = env[key]?.trim()
    if (configured) return configured
  }
  for (const key of [NATIVE_DATA_DIR_ENV, NATIVE_SHARED_DATA_DIR_ENV]) {
    const configured = env[key]?.trim()
    if (configured) return configured
  }
  return fallback
}

export function resolveNativeOntologyStoreDir(env: NativeStoreEnv, fallback: string): string {
  return resolveNativeStoreDir(env, ONTOLOGY_STORE_ENV_KEYS, fallback)
}

export function resolveNativeOperatorStoreDir(env: NativeStoreEnv, fallback: string): string {
  return resolveNativeStoreDir(env, OPERATOR_STORE_ENV_KEYS, fallback)
}

export function resolveNativeContentStoreDir(env: NativeStoreEnv, fallback: string): string {
  return resolveNativeStoreDir(env, CONTENT_STORE_ENV_KEYS, fallback)
}

export function resolveNativeShadowStoreDir(env: NativeStoreEnv, fallback: string): string {
  return resolveNativeStoreDir(env, SHADOW_STORE_ENV_KEYS, fallback)
}
