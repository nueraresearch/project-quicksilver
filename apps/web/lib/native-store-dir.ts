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

export const NATIVE_DATA_DIR_ENV = 'QUICKSILVER_NATIVE_DATA_DIR'

export function nativeDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  testPrefix = 'quicksilver-web-native',
): string {
  const configured = env[NATIVE_DATA_DIR_ENV]?.trim() || env.QUICKSILVER_DATA_DIR?.trim()
  if (configured) return configured
  if (env.NODE_TEST_CONTEXT) {
    const dir = join(tmpdir(), `${testPrefix}-${process.pid}`)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    return dir
  }
  return join(process.cwd(), 'data', 'native')
}
