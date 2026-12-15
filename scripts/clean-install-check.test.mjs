import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

/**
 * The clean-install check previously printed PASSED after deciding not to start
 * the console, because a local `.env` made a "no configuration" run meaningless.
 * A skipped check is neither a pass nor a failure: it exits 2 and says what was
 * not verified, which is the outcome these tests pin.
 *
 * The script derives its root from its own location and shells out to `npm`, so
 * the fixture is a copy in a temporary tree with a fake `npm` on PATH. That is
 * also evidence the real script is only reachable through a copied environment —
 * the cost of having no root or command seam.
 *
 * Skipped on Windows: the fake `npm` is a shebang script, and `npm.cmd` is what
 * the check would look for there.
 */
const SCRIPT = fileURLToPath(new URL('./clean-install-check.mjs', import.meta.url))

function fixture({ withEnv, withDev = true, withServer = false, withNativeHost = false, withOperatorCli = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qs-clean-install-'))
  mkdirSync(join(dir, 'scripts'))
  mkdirSync(join(dir, 'apps', 'web'), { recursive: true })
  mkdirSync(join(dir, 'bin'))
  copyFileSync(SCRIPT, join(dir, 'scripts', 'clean-install-check.mjs'))
  if (withNativeHost) {
    mkdirSync(join(dir, 'quicksilver', 'host'), { recursive: true })
    writeFileSync(
      join(dir, 'quicksilver', 'host', 'main.ts'),
      [
        "import { createServer } from 'node:http'",
        'const json = (response, status, body) => {',
        "  response.writeHead(status, { 'content-type': 'application/json' })",
        '  response.end(JSON.stringify(body))',
        '}',
        'const server = createServer((request, response) => {',
        "  if (request.url === '/healthz') return json(response, 200, { status: 'ok' })",
        "  if (request.url === '/readyz') return json(response, 200, { status: 'ready' })",
        "  if (request.method === 'POST' && request.url === '/api/entity') {",
        "    return json(response, 201, { record: { id: 'entity-clean-install-probe', fields: { name: 'Clean install probe' } } })",
        '  }',
        "  if (request.method === 'GET' && request.url === '/api/entity/entity-clean-install-probe') {",
        "    return json(response, 200, { record: { id: 'entity-clean-install-probe', fields: { name: 'Clean install probe' } } })",
        '  }',
        "  return json(response, 404, { error: 'not found' })",
        '})',
        "server.listen(0, '127.0.0.1', () => {",
        '  const { port } = server.address()',
        "  console.log('Quicksilver native host listening on http://127.0.0.1:' + port + ' (stub).')",
        '})',
        "process.on('SIGTERM', () => { server.close(); process.exit(0) })",
        'setInterval(() => {}, 1000)',
        '',
      ].join('\n'),
    )
  }
  if (withOperatorCli) {
    mkdirSync(join(dir, 'packages', 'operator', 'src'), { recursive: true })
    writeFileSync(join(dir, 'packages', 'operator', 'src', 'cli.ts'), "console.log('Quicksilver Operator Queue')\n")
  }
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'fixture', workspaces: ['apps/*'], scripts: withDev ? { dev: 'npm run dev --workspace=@quicksilver/web' } : {} }),
  )
  writeFileSync(
    join(dir, 'apps', 'web', 'package.json'),
    JSON.stringify({ name: '@quicksilver/web', scripts: { dev: 'next dev' } }),
  )
  if (withEnv) writeFileSync(join(dir, '.env'), 'SANITY_STUDIO_PROJECT_ID=example\n')

  const npm = join(dir, 'bin', 'npm')
  const serverLines = withServer
    ? [
        "if (args.includes('dev')) {",
        "  const http = require('node:http')",
        '  const server = http.createServer((_request, response) => {',
        "    response.writeHead(200, { 'content-type': 'text/html' })",
        "    response.end('ok')",
        '  })',
        "  server.listen(0, '127.0.0.1', () => {",
        '    const { port } = server.address()',
        "    console.log('  ▲ Next.js')                       ",
        "    console.log('  - Local:        http://127.0.0.1:' + port)",
        "    console.log('Ready in 100ms')",
        '  })',
        "  process.on('SIGTERM', () => { server.close(); process.exit(0) })",
        '  setInterval(() => {}, 1000)',
        '}',
      ]
    : []
  writeFileSync(
    npm,
    [
      '#!/usr/bin/env node',
      "const args = process.argv.slice(2).join(' ')",
      "if (args.includes('--workspace=@quicksilver/studio')) {",
      "  console.log('Zero-config console: run npm run dev at the repository root.')",
      '  process.exit(1)',
      '}',
      ...serverLines,
      withServer ? "if (!args.includes('dev')) process.exit(1)" : 'process.exit(1)',
      '',
    ].join('\n'),
  )
  chmodSync(npm, 0o755)
  return { dir, bin: join(dir, 'bin') }
}

function run(fixtureDir) {
  return spawnSync(process.execPath, [join(fixtureDir.dir, 'scripts', 'clean-install-check.mjs')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${fixtureDir.bin}:${process.env.PATH}` },
  })
}

test('a skipped live check exits 2 and never claims a pass', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture({ withEnv: true })
  try {
    const result = run(fixtureDir)
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 2, `a skipped check must not exit 0:\n${output}`)
    assert.match(output, /CLEAN INSTALL CHECK SKIPPED/, 'the outcome must name itself as skipped')
    assert.match(output, /not a pass/, 'the outcome must say the promise is unverified')
    assert.doesNotMatch(output, /CLEAN INSTALL CHECK PASSED/, 'a skipped check must never print PASSED')
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

test('a console that starts with no configuration passes and exits 0', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture({ withEnv: false, withServer: true })
  try {
    const result = run(fixtureDir)
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 0, `a clean start must pass:\n${output}`)
    assert.match(output, /CLEAN INSTALL CHECK PASSED/, 'a clean start names itself as passed')
    assert.match(output, /console answered 200/, 'the live console pages are reported')
    assert.match(output, /Studio refuses without its project and names the zero-config console instead/)
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

test('the clean-install check probes the native host storage and operator CLI', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture({ withEnv: false, withServer: true, withNativeHost: true, withOperatorCli: true })
  try {
    const result = run(fixtureDir)
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 0, `a clean host and CLI must pass:\n${output}`)
    assert.match(output, /native host answers \/healthz and \/readyz and writes\/reads a native entity/)
    assert.match(output, /Operator CLI answers --queue with no provider credential or Sanity configuration/)
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})

test('a real failure still exits 1, ahead of the skip outcome', { skip: process.platform === 'win32' }, () => {
  const fixtureDir = fixture({ withEnv: false, withDev: false })
  try {
    const result = run(fixtureDir)
    const output = `${result.stdout}${result.stderr}`
    assert.equal(result.status, 1, `a broken dev graph must fail, not skip:\n${output}`)
    assert.match(output, /CLEAN INSTALL CHECK FAILED/, 'a failure must name itself as failed')
    assert.doesNotMatch(output, /CLEAN INSTALL CHECK SKIPPED/, 'a failure must not be reported as a skip')
  } finally {
    rmSync(fixtureDir.dir, { recursive: true, force: true })
  }
})
