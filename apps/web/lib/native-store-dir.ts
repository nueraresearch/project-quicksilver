/**
 * Where the console's in-process native stores live.
 *
 * Decisions, entities and the host seed share one root, so a record written by
 * the console is the record the host and the seed read. A test run gets its own
 * temporary directory; nothing here is a second persistence mechanism.
 */
import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  NATIVE_DATA_DIR_ENV as SHARED_NATIVE_DATA_DIR_ENV,
  resolveNativeStoreDir,
} from '@quicksilver/strapi-plugin-quicksilver/utils/store-root.ts'

export const NATIVE_DATA_DIR_ENV = SHARED_NATIVE_DATA_DIR_ENV

export function nativeDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  testPrefix = 'quicksilver-web-native',
): string {
  const fallback = env.NODE_TEST_CONTEXT
    ? join(tmpdir(), `${testPrefix}-${process.pid}`)
    : join(process.cwd(), 'data', 'native')
  const root = resolveNativeStoreDir(env, [], fallback)
  if (env.NODE_TEST_CONTEXT && root === fallback) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }
  return root
}
