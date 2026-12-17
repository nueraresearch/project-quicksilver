#!/usr/bin/env node
/**
 * The `npm run verify` entry for the legacy Sanity export rehearsal.
 *
 * This entry gives the rehearsal a fresh temporary store root each run, prints
 * its per-domain legacy/native count and digest lines, and fails unless the
 * rehearsal exits 0 *and* prints its pass line. Exit 0 alone is not a pass.
 * The temporary root is removed, so a verify run leaves no store behind.
 *
 *   npm run native:rehearsal:legacy:verify
 *
 * Exit: 0 the rehearsal reported a pass · 1 it did not.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./native-legacy-migration-rehearsal.ts', import.meta.url))

/** The rehearsal's own summary, which names the domains, records and digest. */
export const PASS_LINE = /^LEGACY SANITY REHEARSAL OK: \d+ domains, \d+ records, digest sha256:[0-9a-f]{64}, absent fields: \d+\.$/m

/**
 * Run the legacy rehearsal once. With no `root`, a fresh temporary directory is
 * made and removed afterwards; with one, the caller owns it and nothing is deleted.
 */
export function rehearseLegacy({ root, source, spawn = spawnSync, node = process.execPath } = {}) {
  const owned = root === undefined
  const store = root ?? mkdtempSync(path.join(tmpdir(), 'qs-native-legacy-rehearsal-'))
  try {
    const args = ['--experimental-strip-types', '--no-warnings', SCRIPT, '--root', store]
    if (source !== undefined) args.push('--source', source)
    const result = spawn(node, args, { encoding: 'utf8' })
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    const status = result.error ? 1 : (result.status ?? 1)
    return { status, output, ok: status === 0 && PASS_LINE.test(output) }
  } finally {
    if (owned) rmSync(store, { recursive: true, force: true })
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  const result = rehearseLegacy()
  process.stdout.write(result.output)
  if (!result.ok) {
    console.error(
      `\nLEGACY REHEARSAL VERIFY FAILED: the rehearsal exited ${result.status}` +
        `${PASS_LINE.test(result.output) ? '' : ' without reporting a pass'}.`,
    )
    console.error('This is not a pass.')
    process.exitCode = 1
  }
}
