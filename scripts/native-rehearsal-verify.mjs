#!/usr/bin/env node
/**
 * The `npm run verify` entry for the native corpus rehearsal.
 *
 * The rehearsal writes the Sanity-era seed corpus through the native stores and
 * audits every migrated store against the source: a count or digest that differs
 * on either side fails the script. Until now that check ran only when an
 * operator remembered to start it, so a corpus regression could reach main with
 * a green verify.
 *
 * This entry gives the rehearsal a fresh temporary store root each run, prints
 * the rehearsal's own per-domain count and digest lines, and fails unless the
 * rehearsal exits 0 *and* prints its pass line. Exit 0 alone is not a pass: a
 * rehearsal that finds nothing, or one whose summary line was lost, also exits
 * 0. The temporary root is removed, so a verify run leaves no store behind.
 *
 *   npm run native:rehearsal:verify
 *
 * Exit: 0 the rehearsal reported a pass · 1 it did not.
 */
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT = fileURLToPath(new URL('./native-migration-rehearsal-native.ts', import.meta.url))

/** The rehearsal's own summary, which names the domains, records and digest. */
export const PASS_LINE = /^NATIVE CORPUS REHEARSAL OK: \d+ domains, \d+ records, digest sha256:[0-9a-f]{64}, absent fields: \d+\.$/m

/**
 * Run the rehearsal once. With no `root`, a fresh temporary directory is made
 * and removed afterwards; with one, the caller owns it and nothing is deleted.
 */
export function rehearse({ root, spawn = spawnSync, node = process.execPath } = {}) {
  const owned = root === undefined
  const store = root ?? mkdtempSync(path.join(tmpdir(), 'qs-native-rehearsal-'))
  try {
    const result = spawn(
      node,
      ['--experimental-strip-types', '--no-warnings', SCRIPT, '--root', store],
      { encoding: 'utf8' },
    )
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
    const status = result.error ? 1 : (result.status ?? 1)
    // Both conditions matter: a nonzero exit is a failure even if the pass line
    // were somehow printed, and a zero exit without the line proves nothing.
    return { status, output, ok: status === 0 && PASS_LINE.test(output) }
  } finally {
    if (owned) rmSync(store, { recursive: true, force: true })
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  const result = rehearse()
  process.stdout.write(result.output)
  if (!result.ok) {
    console.error(
      `\nNATIVE REHEARSAL VERIFY FAILED: the rehearsal exited ${result.status}` +
        `${PASS_LINE.test(result.output) ? '' : ' without reporting a pass'}.`,
    )
    console.error('This is not a pass.')
    process.exitCode = 1
  }
}
