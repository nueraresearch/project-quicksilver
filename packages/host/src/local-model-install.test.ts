/**
 * Proof for the local model provisioning path: hardware refusal, a resumable
 * checksum-verified download, idempotent install and the health surface.
 *
 * The download fixture is a real HTTP server on loopback, so the resume path is
 * proved by the `Range` header the client actually sends and the `206` the
 * server actually answers, not by a mock object.
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  detectHardware,
  downloadArtifact,
  installLocalModel,
  modelHealth,
  validateManifest,
  type ArtifactPin,
  type HardwareProbe,
  type LocalModelManifest,
} from './local-model-install.ts'

const GiB = 1024 ** 3
const RUNTIME_BYTES = Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 7) % 251))
const MODEL_BYTES = Buffer.from(Array.from({ length: 8192 }, (_, index) => (index * 13) % 241))
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

const roomyProbe: HardwareProbe = {
  cpuCount: () => 8,
  memoryBytes: () => 16 * GiB,
  diskFreeBytes: async () => 100 * GiB,
}

interface FixtureServer {
  base: string
  requests: Array<{ path: string; range: string | undefined }>
  close(): Promise<void>
}

function payloadFor(requestPath: string): Buffer | undefined {
  if (requestPath === '/runtime.bin') return RUNTIME_BYTES
  if (requestPath === '/model.bin') return MODEL_BYTES
  return undefined
}

async function startServer(options: { dropFirstBody?: boolean } = {}): Promise<FixtureServer> {
  const requests: FixtureServer['requests'] = []
  let dropped = false
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    const range = request.headers.range
    requests.push({ path: url.pathname, range: typeof range === 'string' ? range : undefined })

    // A route that ignores Range and always sends the whole body.
    if (url.pathname === '/ignore-range.bin') {
      response.writeHead(200, { 'content-length': String(RUNTIME_BYTES.byteLength) })
      response.end(RUNTIME_BYTES)
      return
    }

    const payload = payloadFor(url.pathname)
    if (payload === undefined) {
      response.writeHead(404).end('not found')
      return
    }

    // The first full request drops the connection halfway through the body, so
    // the client has to leave the partial file and resume from it.
    if (options.dropFirstBody === true && url.pathname === '/model.bin' && range === undefined && !dropped) {
      dropped = true
      response.writeHead(200, { 'content-length': String(payload.byteLength) })
      response.write(payload.subarray(0, payload.byteLength / 2))
      setTimeout(() => response.destroy(), 20)
      return
    }

    if (range !== undefined) {
      const match = /^bytes=(\d+)-$/.exec(range)
      if (match === null) {
        response.writeHead(416).end()
        return
      }
      const start = Number(match[1])
      const slice = payload.subarray(start)
      response.writeHead(206, {
        'content-length': String(slice.byteLength),
        'content-range': `bytes ${start}-${payload.byteLength - 1}/${payload.byteLength}`,
      })
      response.end(slice)
      return
    }
    response.writeHead(200, { 'content-length': String(payload.byteLength) })
    response.end(payload)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const { port } = server.address() as AddressInfo
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((done) => server.close(() => done())),
  }
}

function manifestFor(base: string, overrides: { modelSha?: string; runtimeBytes?: number } = {}): LocalModelManifest {
  return {
    id: 'test-local',
    version: 'test-1',
    requires: { cpuCount: 1, memoryBytes: 64 * 1024 * 1024, diskFreeBytes: 1024 * 1024 },
    runtime: {
      id: 'test-runtime',
      version: 'test-1',
      url: `${base}/runtime.bin`,
      file: 'runtime.bin',
      bytes: overrides.runtimeBytes ?? RUNTIME_BYTES.byteLength,
      sha256: sha(RUNTIME_BYTES),
    },
    model: {
      id: 'test-model',
      version: 'test-1',
      url: `${base}/model.bin`,
      file: 'model.bin',
      bytes: MODEL_BYTES.byteLength,
      sha256: overrides.modelSha ?? sha(MODEL_BYTES),
    },
  }
}

async function tempRoot(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'qs-local-model-'))
}

test('a malformed manifest is refused instead of downloaded', () => {
  const base: LocalModelManifest = {
    id: 'test-local',
    version: 'test-1',
    requires: { cpuCount: 1, memoryBytes: 1, diskFreeBytes: 1 },
    runtime: { id: 'r', version: '1', url: 'https://example.com/r.bin', file: 'r.bin', bytes: 1, sha256: 'a'.repeat(64) },
    model: { id: 'm', version: '1', url: 'https://example.com/m.bin', file: 'm.bin', bytes: 1, sha256: 'b'.repeat(64) },
  }
  validateManifest(base)
  assert.throws(() => validateManifest({ ...base, model: { ...base.model, sha256: 'not-a-digest' } }), /sha256/)
  assert.throws(() => validateManifest({ ...base, runtime: { ...base.runtime, bytes: 0 } }), /bytes/)
  assert.throws(() => validateManifest({ ...base, runtime: { ...base.runtime, file: '../escape.bin' } }), /bare file name/)
  assert.throws(
    () => validateManifest({ ...base, requires: { ...base.requires, diskFreeBytes: -1 } }),
    /diskFreeBytes/,
  )
})

test('hardware detection refuses a machine that cannot run the model, and passes one that can', async () => {
  const requires = { cpuCount: 4, memoryBytes: 4 * GiB, diskFreeBytes: 2 * GiB }
  const short: HardwareProbe = {
    cpuCount: () => 2,
    memoryBytes: () => 2 * GiB,
    diskFreeBytes: async () => 1 * GiB,
  }
  const refused = await detectHardware(requires, short, '/tmp')
  assert.equal(refused.ok, false)
  assert.ok(refused.ok === false)
  assert.equal(refused.refusals.length, 3)
  assert.match(refused.refusals.join(' '), /needs 4 CPU threads/)
  assert.match(refused.refusals.join(' '), /needs 4\.0 GiB of memory/)

  const ok = await detectHardware(requires, roomyProbe, '/tmp')
  assert.equal(ok.ok, true)
  assert.ok(ok.ok === true)
  assert.equal(ok.cpuCount, 8)
})

test('hardware detection refuses rather than guesses when free disk space cannot be read', async () => {
  const blind: HardwareProbe = {
    cpuCount: () => 8,
    memoryBytes: () => 16 * GiB,
    diskFreeBytes: async () => {
      throw new Error('statfs is unavailable')
    },
  }
  const verdict = await detectHardware({ cpuCount: 1, memoryBytes: 1, diskFreeBytes: 1 }, blind, '/tmp')
  assert.equal(verdict.ok, false)
  assert.ok(verdict.ok === false)
  assert.match(verdict.refusals.join(' '), /cannot read free disk space/)
})

test('a verified download lands the exact bytes and a second run is a no-op', async () => {
  const server = await startServer()
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base)
    const first = await downloadArtifact(manifest.runtime, { dir: root })
    assert.equal(first.downloaded, RUNTIME_BYTES.byteLength)
    assert.equal(first.resumed, false)
    assert.deepEqual(await readFile(first.path), RUNTIME_BYTES)

    const requestsAfterFirst = server.requests.length
    const second = await downloadArtifact(manifest.runtime, { dir: root })
    assert.equal(second.downloaded, 0)
    assert.equal(second.resumed, false)
    assert.equal(server.requests.length, requestsAfterFirst, 'a complete file must not be downloaded again')
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a checksum mismatch fails closed and leaves nothing at the final path', async () => {
  const server = await startServer()
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base, { modelSha: 'c'.repeat(64) })
    await assert.rejects(() => downloadArtifact(manifest.model, { dir: root }), /checksum mismatch/)
    await assert.rejects(() => stat(path.join(root, manifest.model.file)), /ENOENT/)
    await assert.rejects(() => stat(path.join(root, `${manifest.model.file}.part`)), /ENOENT/)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('an interrupted download keeps the partial file and resumes with a Range request', async () => {
  const server = await startServer({ dropFirstBody: true })
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base)
    await assert.rejects(() => downloadArtifact(manifest.model, { dir: root }))
    const part = path.join(root, `${manifest.model.file}.part`)
    const partial = await stat(part)
    assert.equal(partial.size, MODEL_BYTES.byteLength / 2, 'the partial bytes must survive the interruption')

    const resumed = await downloadArtifact(manifest.model, { dir: root })
    assert.equal(resumed.resumed, true)
    assert.equal(resumed.downloaded, MODEL_BYTES.byteLength - partial.size)
    const rangeRequests = server.requests.filter((request) => request.path === '/model.bin' && request.range !== undefined)
    assert.deepEqual(rangeRequests.map((request) => request.range), [`bytes=${partial.size}-`])
    assert.deepEqual(await readFile(resumed.path), MODEL_BYTES)
    await assert.rejects(() => stat(part), /ENOENT/)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('a server that answers 200 to a resume request is refused and the stale part is dropped', async () => {
  const server = await startServer()
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base)
    await writeFile(path.join(root, 'runtime.bin.part'), RUNTIME_BYTES.subarray(0, 1024), { mode: 0o600 })
    const pin: ArtifactPin = { ...manifest.runtime, url: `${server.base}/ignore-range.bin` }
    await assert.rejects(() => downloadArtifact(pin, { dir: root }), /must answer 206/)
    await assert.rejects(() => stat(path.join(root, 'runtime.bin.part')), /ENOENT/)
    await assert.rejects(() => stat(path.join(root, 'runtime.bin')), /ENOENT/)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('health reports absent, ready and drifted from what is actually on disk', async () => {
  const server = await startServer()
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base)
    const before = await modelHealth({ root, manifest })
    assert.equal(before.status, 'absent')

    const install = await installLocalModel({ root, manifest, probe: roomyProbe })
    assert.equal(install.manifestId, 'test-local')
    const state = JSON.parse(await readFile(install.statePath, 'utf8')) as { version: string }
    assert.equal(state.version, 'test-1')

    const ready = await modelHealth({ root, manifest })
    assert.equal(ready.status, 'ready')
    assert.ok(ready.checks.every((check) => check.ok))

    // Same length, different bytes: only the digest can catch this.
    const modelPath = path.join(root, 'artifacts', manifest.model.file)
    const tampered = Buffer.from(MODEL_BYTES)
    tampered[0] = (tampered[0]! + 1) % 256
    await writeFile(modelPath, tampered, { mode: 0o600 })
    const drifted = await modelHealth({ root, manifest })
    assert.equal(drifted.status, 'drifted')
    assert.match(drifted.checks.find((check) => check.id === 'test-model')?.detail ?? '', /has digest/)
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('install is idempotent and forwards the resume path on a second call', async () => {
  const server = await startServer()
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base)
    await installLocalModel({ root, manifest, probe: roomyProbe })
    const requestsAfterFirst = server.requests.length
    const second = await installLocalModel({ root, manifest, probe: roomyProbe })
    assert.equal(second.runtime.resumed, false)
    assert.equal(second.model.resumed, false)
    assert.equal(server.requests.length, requestsAfterFirst, 'a verified install must download nothing')
    assert.equal((await modelHealth({ root, manifest })).status, 'ready')
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('install refuses an undersized machine before it downloads anything', async () => {
  const server = await startServer()
  const root = await tempRoot()
  try {
    const manifest = manifestFor(server.base)
    const small: HardwareProbe = {
      cpuCount: () => 1,
      memoryBytes: () => 32 * 1024 * 1024,
      diskFreeBytes: async () => 512 * 1024,
    }
    await assert.rejects(
      () => installLocalModel({ root, manifest, probe: small }),
      /local model install refused: needs 64\.0 MiB of memory/,
    )
    assert.equal(server.requests.length, 0, 'no artifact may be fetched before the machine passes')
  } finally {
    await server.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('health says unsupported when the platform has no pin or the manifest is malformed', async () => {
  const root = await tempRoot()
  try {
    const unsupported = await modelHealth({ root, platform: 'aix', arch: 'ppc64' })
    assert.equal(unsupported.status, 'unsupported')
    assert.match(unsupported.message, /no pinned local model/)

    const malformed = await modelHealth({
      root,
      manifest: {
        id: 'broken',
        version: '1',
        requires: { cpuCount: 1, memoryBytes: 1, diskFreeBytes: 1 },
        runtime: { id: 'r', version: '1', url: 'https://example.com/r.bin', file: 'r.bin', bytes: 1, sha256: 'zz' },
        model: { id: 'm', version: '1', url: 'https://example.com/m.bin', file: 'm.bin', bytes: 1, sha256: 'a'.repeat(64) },
      },
    })
    assert.equal(malformed.status, 'unsupported')
    assert.match(malformed.message, /malformed/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('install refuses a platform with no pin instead of downloading "latest"', async () => {
  const root = await tempRoot()
  try {
    await assert.rejects(
      () => installLocalModel({ root, platform: 'aix', arch: 'ppc64' }),
      /no pinned runtime for aix-ppc64/,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
