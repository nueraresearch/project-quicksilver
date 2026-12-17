import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * `VERIFY PASSED` is a claim about the regression suites, and a suite that exits
 * 0 without running a passing test makes that claim false. Node's runner reports
 * an emptied or fully skipped file as `tests 0` / `pass 0` with exit code 0, so
 * the exit status alone cannot tell a pass from an unverified stage.
 *
 * The script shells out to `npm run <script>` and has no command seam, so the
 * fixture copies it into a temporary tree with a fake `npm` on PATH.
 *
 * Skipped on Windows: the fake `npm` is a shebang script, and `npm.cmd` is what
 * the spawned command resolves there.
 */
const SCRIPT = fileURLToPath(new URL('./verify.mjs', import.meta.url))

// The stages that run a command rather than a Node test suite, and so report no
// `pass N`. The fake npm answers the rehearsal with its own pass line.
const COMMAND_STAGES = new Set(['typecheck', 'native:rehearsal:verify', 'native:rehearsal:legacy:verify'])

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'qs-verify-'))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'bin'))
  copyFileSync(SCRIPT, join(dir, 'scripts', 'verify.mjs'))
  const npm = join(dir, 'bin', 'npm')
  writeFileSync(
    npm,
    [
      '#!/usr/bin/env node',
      "const { appendFileSync } = require('node:fs')",
      'const script = process.argv[3]',
      'appendFileSync(process.env.QS_VERIFY_CALLS, `${script}\\n`)',
      "if (script === 'typecheck') process.exit(0)",
      "if (script === 'native:rehearsal:verify') {",
      "  if (process.env.QS_VERIFY_REHEARSAL !== 'silent') {",
      "    console.log('NATIVE CORPUS REHEARSAL OK: 20 domains, 77 records, digest sha256:' + '0'.repeat(64) + ', absent fields: 0.')",
      '  }',
      '  process.exit(0)',
      '}',
      "if (script === 'native:rehearsal:legacy:verify') {",
      "  if (process.env.QS_VERIFY_LEGACY_REHEARSAL !== 'silent') {",
      "    console.log('LEGACY SANITY REHEARSAL OK: 21 domains, 77 records, digest sha256:' + '0'.repeat(64) + ', absent fields: 0.')",
      '  }',
      '  process.exit(0)',
      '}',
      "if (process.env.QS_VERIFY_FIXTURE === 'empty') {",
      "  console.log('ℹ tests 0')",
      "  console.log('ℹ pass 0')",
      '} else {',
      "  console.log('ℹ tests 2')",
      "  console.log('ℹ pass 2')",
      '}',
      'process.exit(0)',
      '',
    ].join('\n'),
  )
  chmodSync(npm, 0o755)
  return { dir, bin: join(dir, 'bin') }
}

function run(fixtureDir, mode, rehearsal = 'ok', legacyRehearsal = 'ok') {
  return spawnSync(process.execPath, [join(fixtureDir.dir, 'scripts', 'verify.mjs')], {
    encoding: 'utf8',
    cwd: fixtureDir.dir,
    env: {
      ...process.env,
      PATH: `${fixtureDir.bin}:${process.env.PATH}`,
      QS_VERIFY_FIXTURE: mode,
      QS_VERIFY_REHEARSAL: rehearsal,
      QS_VERIFY_LEGACY_REHEARSAL: legacyRehearsal,
      QS_VERIFY_CALLS: join(fixtureDir.dir, 'calls.log'),
    },
  })
}

test('a stage that runs no passing test cannot produce VERIFY PASSED', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture()
  try {
    const result = run(fixtureDir, 'empty')
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 1, `an unverified stage must not exit 0:\n${output}`)
    assert.match(output, /VERIFY FAILED: kernel:test reported 0 test\(s\) and 0 pass\(es\), so it verified nothing/)
    assert.doesNotMatch(output, /VERIFY PASSED/, 'a run with no passing test must never claim a pass')
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

test('a command stage that exits 0 without its pass line cannot produce VERIFY PASSED', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture()
  try {
    const result = run(fixtureDir, 'ok', 'silent')
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 1, `a silent rehearsal must not exit 0:\n${output}`)
    assert.match(output, /VERIFY FAILED: native:rehearsal:verify exited 0 but printed no "NATIVE CORPUS REHEARSAL OK" line/)
    assert.doesNotMatch(output, /VERIFY PASSED/, 'a rehearsal that reported nothing must never claim a pass')
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

test('the legacy rehearsal stage that exits 0 without its pass line cannot produce VERIFY PASSED', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture()
  try {
    const result = run(fixtureDir, 'ok', 'ok', 'silent')
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 1, `a silent legacy rehearsal must not exit 0:\n${output}`)
    assert.match(output, /VERIFY FAILED: native:rehearsal:legacy:verify exited 0 but printed no "LEGACY SANITY REHEARSAL OK" line/)
    assert.doesNotMatch(output, /VERIFY PASSED/, 'a rehearsal that reported nothing must never claim a pass')
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

// Prevents: the C1 and C2 suites, the eight-file matrix gate, the corpus
// rehearsal or the quicksilver type check being dropped from the chain. They
// have no other CI path, so an absence would be silent.
test('the verify chain runs the C1 and C2 suites, the rehearsal, and type-checks quicksilver', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture()
  try {
    const result = run(fixtureDir, 'ok')
    assert.equal(result.status, 0, result.stderr)
    const invoked = readFileSync(join(fixtureDir.dir, 'calls.log'), 'utf8').trim().split('\n')
    assert.ok(invoked.includes('native:c1:run'), `the chain must run native:c1:run; it ran ${invoked.join(', ')}`)
    assert.ok(invoked.includes('native:c1:test'), `the chain must run native:c1:test; it ran ${invoked.join(', ')}`)
    assert.ok(invoked.includes('native:c2:test'), `the chain must run native:c2:test; it ran ${invoked.join(', ')}`)
    // The rehearsal is the only signal that every migrated store still matches
    // its source, so dropping it must fail here rather than silently.
    assert.ok(invoked.includes('native:rehearsal:verify'), `the chain must run native:rehearsal:verify; it ran ${invoked.join(', ')}`)
    assert.ok(invoked.includes('native:rehearsal:legacy:verify'), `the chain must run native:rehearsal:legacy:verify; it ran ${invoked.join(', ')}`)

    const pkg = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8'))
    assert.match(pkg.scripts.typecheck, /tsc -p quicksilver/, 'quicksilver is not a workspace, so typecheck must name it')
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

test('a run whose stages pass keeps the VERIFY PASSED outcome', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture()
  try {
    const result = run(fixtureDir, 'ok')
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 0, `a verified run must pass:\n${output}`)
    // Derived from the stages that actually ran rather than hardcoded, so adding
    // a leg cannot turn this into a stale number: the fake npm reports two
    // passing tests per test stage, and the command stages report none.
    // `typecheck` and the rehearsal are the stages that run no tests.
    const testStages = readFileSync(join(fixtureDir.dir, 'calls.log'), 'utf8')
      .trim()
      .split('\n')
      .filter((stage) => !COMMAND_STAGES.has(stage))
    assert.match(
      output,
      new RegExp(`VERIFY PASSED: ${testStages.length * 2}/${testStages.length * 2} tests passed; type checks passed\\.`),
      `the total must be the sum of every test stage; the chain ran ${testStages.length}`,
    )
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})
