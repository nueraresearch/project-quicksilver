/**
 * Pinned local model provisioning.
 *
 * The removal gate's `inference.local-install` row asks for five things a
 * hosted model key cannot give: hardware detection, a pinned runtime, a
 * checksum-verified model download, recovery from an interrupted download and a
 * health surface. This module is the whole path from an empty directory to a
 * verified runtime and model, with no provider credential on it.
 *
 * Everything that touches the outside world is injected (`probe`, `fetcher`),
 * so the tests prove the refusals and the resume path against a local HTTP
 * fixture rather than against a release server. The pins below are real
 * artifacts: the SHA-256 values are the ones the publishers record for those
 * files, so a tampered or truncated download cannot pass as installed.
 */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { cpus, totalmem } from 'node:os'
import path from 'node:path'

const Gib = 1024 ** 3

export interface ArtifactPin {
  id: string
  version: string
  url: string
  /** Bare file name inside the install directory; never a path. */
  file: string
  bytes: number
  /** Lowercase hex SHA-256 of the exact bytes at `url`. */
  sha256: string
}

export interface LocalModelManifest {
  id: string
  version: string
  requires: {
    cpuCount: number
    memoryBytes: number
    diskFreeBytes: number
  }
  runtime: ArtifactPin
  model: ArtifactPin
}

const LLAMA_RELEASE = 'b13171'
const LLAMA_TAG = `llama-${LLAMA_RELEASE}`
const LLAMA_BASE = `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_RELEASE}/`
const MODEL_PIN: ArtifactPin = {
  id: 'qwen2.5-1.5b-instruct-q4_k_m',
  version: 'main',
  url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf',
  file: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
  bytes: 1_117_320_736,
  sha256: '6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e',
}

function runtimePin(file: string, bytes: number, sha256: string): ArtifactPin {
  return { id: `llama.cpp-${LLAMA_RELEASE}`, version: LLAMA_RELEASE, url: `${LLAMA_BASE}${file}`, file, bytes, sha256 }
}

/**
 * The pinned install for each supported platform. A platform with no pin is
 * refused rather than guessed at: a "latest" download would make the digest a
 * promise nobody keeps.
 */
export const PINNED_LOCAL_MANIFESTS: Readonly<Record<string, LocalModelManifest>> = {
  'linux-x64': {
    id: 'quicksilver-local-linux-x64',
    version: LLAMA_RELEASE,
    requires: { cpuCount: 4, memoryBytes: 4 * Gib, diskFreeBytes: 2 * Gib },
    runtime: runtimePin(
      `${LLAMA_TAG}-bin-ubuntu-x64.tar.gz`,
      23_947_989,
      '9dfd06783e12d2d03db426fa77497f380acea847b8b3ce1c24b9d6b11b401e9b',
    ),
    model: MODEL_PIN,
  },
  'linux-arm64': {
    id: 'quicksilver-local-linux-arm64',
    version: LLAMA_RELEASE,
    requires: { cpuCount: 4, memoryBytes: 4 * Gib, diskFreeBytes: 2 * Gib },
    runtime: runtimePin(
      `${LLAMA_TAG}-bin-ubuntu-arm64.tar.gz`,
      19_460_825,
      '3e4742f96a224d3e28f5eddb9e35dbe69927e63f9abde50fd42231038c4e237d',
    ),
    model: MODEL_PIN,
  },
}

export function pinnedManifest(platform: NodeJS.Platform = process.platform, arch: string = process.arch): LocalModelManifest | undefined {
  return PINNED_LOCAL_MANIFESTS[`${platform}-${arch}`]
}

const SHA256 = /^[0-9a-f]{64}$/
const SAFE_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validateArtifact(pin: ArtifactPin, at: string): void {
  if (!pin || typeof pin !== 'object') throw new Error(`local model manifest: ${at} must be an object.`)
  if (typeof pin.id !== 'string' || !pin.id.trim()) throw new Error(`local model manifest: ${at}.id is required.`)
  if (typeof pin.version !== 'string' || !pin.version.trim()) throw new Error(`local model manifest: ${at}.version is required.`)
  // https everywhere, plus loopback http so an offline mirror or a local test
  // server can serve the artifact. The SHA-256 pin, not the transport, is what
  // decides whether the bytes are installed.
  if (typeof pin.url !== 'string' || !/^https:\/\//.test(pin.url)) {
    const loopback = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\//.test(pin.url)
    if (!loopback) throw new Error(`local model manifest: ${at}.url must be https, or http on loopback.`)
  }
  if (typeof pin.file !== 'string' || !SAFE_FILE.test(pin.file)) throw new Error(`local model manifest: ${at}.file must be a bare file name.`)
  if (!positiveInteger(pin.bytes)) throw new Error(`local model manifest: ${at}.bytes must be a positive integer.`)
  if (typeof pin.sha256 !== 'string' || !SHA256.test(pin.sha256)) throw new Error(`local model manifest: ${at}.sha256 must be 64 lowercase hex characters.`)
}

export function validateManifest(manifest: LocalModelManifest): LocalModelManifest {
  if (!manifest || typeof manifest !== 'object') throw new Error('local model manifest must be an object.')
  if (typeof manifest.id !== 'string' || !manifest.id.trim()) throw new Error('local model manifest: id is required.')
  if (typeof manifest.version !== 'string' || !manifest.version.trim()) throw new Error('local model manifest: version is required.')
  const requires = manifest.requires
  if (!requires || typeof requires !== 'object') throw new Error('local model manifest: requires is required.')
  for (const key of ['cpuCount', 'memoryBytes', 'diskFreeBytes'] as const) {
    if (!positiveInteger(requires[key])) throw new Error(`local model manifest: requires.${key} must be a positive integer.`)
  }
  validateArtifact(manifest.runtime, 'runtime')
  validateArtifact(manifest.model, 'model')
  if (manifest.runtime.file === manifest.model.file) throw new Error('local model manifest: the runtime and model cannot share a file name.')
  return manifest
}

// ── Hardware ───────────────────────────────────────────────────────────────

export interface HardwareProbe {
  cpuCount(): number | Promise<number>
  memoryBytes(): number | Promise<number>
  /** Free bytes at `dir`. Refuses when it cannot read them, rather than guessing. */
  diskFreeBytes(dir: string): Promise<number>
}

export const defaultHardwareProbe: HardwareProbe = {
  cpuCount: () => cpus().length,
  memoryBytes: () => totalmem(),
  diskFreeBytes: async (dir: string) => {
    if (typeof statfs !== 'function') throw new Error(`cannot read free disk space at ${dir}: statfs is unavailable in this Node runtime`)
    const info = await statfs(dir)
    return Number(info.bsize) * Number(info.bavail)
  },
}

export type HardwareVerdict =
  | { ok: true; cpuCount: number; memoryBytes: number; diskFreeBytes: number }
  | { ok: false; refusals: string[] }

export async function detectHardware(
  requires: LocalModelManifest['requires'],
  probe: HardwareProbe = defaultHardwareProbe,
  dir: string = process.cwd(),
): Promise<HardwareVerdict> {
  const refusals: string[] = []
  const cpuCount = await probe.cpuCount()
  const memoryBytes = await probe.memoryBytes()
  if (!Number.isFinite(cpuCount) || cpuCount < requires.cpuCount) {
    refusals.push(`needs ${requires.cpuCount} CPU threads, this machine reports ${Number.isFinite(cpuCount) ? cpuCount : 'none'}`)
  }
  if (!Number.isFinite(memoryBytes) || memoryBytes < requires.memoryBytes) {
    refusals.push(`needs ${formatBytes(requires.memoryBytes)} of memory, this machine reports ${Number.isFinite(memoryBytes) ? formatBytes(memoryBytes) : 'none'}`)
  }
  let diskFreeBytes = 0
  try {
    diskFreeBytes = await probe.diskFreeBytes(dir)
    if (!Number.isFinite(diskFreeBytes) || diskFreeBytes < requires.diskFreeBytes) {
      refusals.push(`needs ${formatBytes(requires.diskFreeBytes)} free at ${dir}, this machine reports ${Number.isFinite(diskFreeBytes) ? formatBytes(diskFreeBytes) : 'none'}`)
    }
  } catch (error) {
    refusals.push(`cannot read free disk space at ${dir}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (refusals.length > 0) return { ok: false, refusals }
  return { ok: true, cpuCount, memoryBytes, diskFreeBytes }
}

function formatBytes(bytes: number): string {
  if (bytes >= Gib) return `${(bytes / Gib).toFixed(1)} GiB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  return `${bytes} bytes`
}

// ── Download ───────────────────────────────────────────────────────────────

export interface HttpResponseLike {
  status: number
  headers: { get(name: string): string | null }
  body: { cancel?(): Promise<void>; getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel?(): Promise<void> } } | null
}

export type FetchLike = (
  url: string,
  init: { method: 'GET'; headers: Record<string, string>; redirect: 'manual'; signal: AbortSignal },
) => Promise<HttpResponseLike>

const defaultFetch: FetchLike = (url, init) => fetch(url, init) as unknown as Promise<HttpResponseLike>

export interface DownloadOptions {
  dir: string
  fetcher?: FetchLike
  /** Whole-request budget; a 1.1 GB model over a slow link needs room. */
  timeoutMs?: number
  maxRedirects?: number
}

export interface DownloadResult {
  path: string
  bytes: number
  resumed: boolean
  downloaded: number
}

async function sha256File(file: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function existingSize(file: string): Promise<number | undefined> {
  try {
    const info = await stat(file)
    return info.isFile() ? info.size : undefined
  } catch {
    return undefined
  }
}

async function fetchFollowing(
  fetcher: FetchLike,
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  maxRedirects: number,
): Promise<HttpResponseLike> {
  let current = url
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await fetcher(current, { method: 'GET', headers, redirect: 'manual', signal })
    if (response.status < 300 || response.status >= 400) return response
    const location = response.headers.get('location')
    await response.body?.cancel?.().catch(() => {})
    if (!location) throw new Error(`the download answered ${response.status} without a Location header`)
    current = new URL(location, current).toString()
  }
  throw new Error(`the download redirected more than ${maxRedirects} times; refusing to follow it`)
}

/**
 * Download one pinned artifact into `dir`, resuming a `.part` file when it is
 * there. The final file appears only after its SHA-256 matches the pin, so an
 * interrupted or tampered download can never be mistaken for an installed one.
 */
export async function downloadArtifact(pin: ArtifactPin, options: DownloadOptions): Promise<DownloadResult> {
  validateArtifact(pin, 'artifact')
  const dir = path.resolve(options.dir)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const finalPath = path.join(dir, pin.file)
  const partPath = `${finalPath}.part`

  const complete = await existingSize(finalPath)
  if (complete !== undefined) {
    if (complete === pin.bytes && (await sha256File(finalPath)) === pin.sha256) {
      return { path: finalPath, bytes: pin.bytes, resumed: false, downloaded: 0 }
    }
    // A file at the final path that does not match the pin is not evidence of
    // anything; remove it and download again.
    await rm(finalPath, { force: true })
  }

  let offset = await existingSize(partPath)
  if (offset !== undefined && (offset === 0 || offset > pin.bytes)) {
    await rm(partPath, { force: true })
    offset = undefined
  }
  const start = offset ?? 0
  const resumed = start > 0

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30 * 60_000)
  try {
    const headers: Record<string, string> = {}
    if (start > 0) headers.range = `bytes=${start}-`
    const response = await fetchFollowing(options.fetcher ?? defaultFetch, pin.url, headers, controller.signal, options.maxRedirects ?? 5)
    if (start > 0) {
      if (response.status !== 206) {
        await response.body?.cancel?.().catch(() => {})
        // A 200 means the server sent the whole file; appending it to the part
        // would corrupt the artifact, so the stale part is dropped instead.
        await rm(partPath, { force: true })
        throw new Error(`the download server answered ${response.status} to a resume request; it must answer 206 with a Content-Range`)
      }
      const contentRange = response.headers.get('content-range')
      const match = contentRange === null ? null : /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange.trim())
      if (match === null || Number(match[1]) !== start || (match[3] !== '*' && Number(match[3]) !== pin.bytes)) {
        await response.body?.cancel?.().catch(() => {})
        await rm(partPath, { force: true })
        throw new Error(`the download server sent an unusable Content-Range for a resume at byte ${start}: ${contentRange ?? '(missing)'}`)
      }
    } else if (response.status !== 200 && response.status !== 206) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`the download answered ${response.status} for ${pin.id}`)
    }
    if (response.body === null) throw new Error(`the download returned no body for ${pin.id}`)

    const handle = await open(partPath, 'a', 0o600)
    let received = 0
    try {
      const reader = response.body.getReader()
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        if (chunk.value === undefined || chunk.value.byteLength === 0) continue
        received += chunk.value.byteLength
        if (start + received > pin.bytes) throw new Error(`the download is larger than the pinned ${pin.bytes} bytes for ${pin.id}`)
        await handle.write(chunk.value)
      }
    } finally {
      await handle.close()
    }

    const expectedBody = pin.bytes - start
    if (received !== expectedBody) {
      throw new Error(`the download stopped after ${start + received} of ${pin.bytes} bytes for ${pin.id}; run it again to resume`)
    }
    const size = await existingSize(partPath)
    if (size !== pin.bytes) throw new Error(`the finished file is ${size ?? 0} bytes, not the pinned ${pin.bytes} for ${pin.id}`)
    const digest = await sha256File(partPath)
    if (digest !== pin.sha256) {
      await rm(partPath, { force: true })
      throw new Error(`checksum mismatch for ${pin.id}: got ${digest}, expected ${pin.sha256}; nothing was installed`)
    }
    await rename(partPath, finalPath)
    return { path: finalPath, bytes: pin.bytes, resumed, downloaded: received }
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`the download of ${pin.id} timed out; run the install again to resume`)
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// ── Install and health ─────────────────────────────────────────────────────

export interface LocalInstallOptions {
  root: string
  manifest?: LocalModelManifest
  platform?: NodeJS.Platform
  arch?: string
  probe?: HardwareProbe
  fetcher?: FetchLike
  timeoutMs?: number
  installStatePath?: string
}

export interface InstallState {
  manifestId: string
  version: string
  installedAt: string
  runtime: { file: string; bytes: number; sha256: string }
  model: { file: string; bytes: number; sha256: string }
}

export interface InstallSummary {
  manifestId: string
  version: string
  root: string
  statePath: string
  runtime: { path: string; bytes: number; resumed: boolean }
  model: { path: string; bytes: number; resumed: boolean }
  hardware: { cpuCount: number; memoryBytes: number; diskFreeBytes: number }
}

function resolveManifest(options: LocalInstallOptions): LocalModelManifest {
  if (options.manifest !== undefined) return validateManifest(options.manifest)
  const manifest = pinnedManifest(options.platform ?? process.platform, options.arch ?? process.arch)
  if (manifest === undefined) {
    throw new Error(
      `local model install refused: no pinned runtime for ${options.platform ?? process.platform}-${options.arch ?? process.arch}. ` +
      'Add a pin to PINNED_LOCAL_MANIFESTS or pass a manifest; guessing at "latest" would make the checksum a promise nobody keeps.',
    )
  }
  return validateManifest(manifest)
}

export async function installLocalModel(options: LocalInstallOptions): Promise<InstallSummary> {
  if (typeof options.root !== 'string' || !options.root.trim()) throw new Error('local model install refused: root is required')
  const root = path.resolve(options.root)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const manifest = resolveManifest(options)

  const verdict = await detectHardware(manifest.requires, options.probe ?? defaultHardwareProbe, root)
  if (!verdict.ok) {
    throw new Error(`local model install refused: ${verdict.refusals.join('; ')}`)
  }

  const artifacts = path.join(root, 'artifacts')
  const download = { dir: artifacts, ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }), ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }) }
  const runtime = await downloadArtifact(manifest.runtime, download)
  const model = await downloadArtifact(manifest.model, download)

  const statePath = path.resolve(options.installStatePath ?? path.join(root, 'install-state.json'))
  const state: InstallState = {
    manifestId: manifest.id,
    version: manifest.version,
    installedAt: new Date().toISOString(),
    runtime: { file: manifest.runtime.file, bytes: manifest.runtime.bytes, sha256: manifest.runtime.sha256 },
    model: { file: manifest.model.file, bytes: manifest.model.bytes, sha256: manifest.model.sha256 },
  }
  await mkdir(path.dirname(statePath), { recursive: true, mode: 0o700 })
  await writeFile(`${statePath}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(`${statePath}.tmp`, statePath)

  return {
    manifestId: manifest.id,
    version: manifest.version,
    root,
    statePath,
    runtime: { path: runtime.path, bytes: runtime.bytes, resumed: runtime.resumed },
    model: { path: model.path, bytes: model.bytes, resumed: model.resumed },
    hardware: { cpuCount: verdict.cpuCount, memoryBytes: verdict.memoryBytes, diskFreeBytes: verdict.diskFreeBytes },
  }
}

export interface HealthCheck {
  id: string
  ok: boolean
  detail: string
}

export interface ModelHealth {
  status: 'ready' | 'absent' | 'drifted' | 'unsupported'
  message: string
  checks: HealthCheck[]
}

export interface HealthOptions {
  root: string
  manifest?: LocalModelManifest
  platform?: NodeJS.Platform
  arch?: string
  installStatePath?: string
}

/**
 * Re-verify what is on disk. `ready` needs the manifest's bytes and digests to
 * match and the state file to name the same manifest; anything else is reported
 * with the action that fixes it.
 */
export async function modelHealth(options: HealthOptions): Promise<ModelHealth> {
  const resolved = options.manifest !== undefined
    ? (() => {
        try {
          return validateManifest(options.manifest)
        } catch (error) {
          return error instanceof Error ? error : new Error(String(error))
        }
      })()
    : pinnedManifest(options.platform ?? process.platform, options.arch ?? process.arch)
  if (resolved === undefined || resolved instanceof Error) {
    return {
      status: 'unsupported',
      message: resolved instanceof Error
        ? `the manifest is malformed: ${resolved.message}`
        : `no pinned local model exists for ${options.platform ?? process.platform}-${options.arch ?? process.arch}; install a supported platform or add a pin`,
      checks: [],
    }
  }

  const root = path.resolve(options.root)
  const artifacts = path.join(root, 'artifacts')
  const checks: HealthCheck[] = []
  let missing = false
  let drifted = false
  for (const pin of [resolved.runtime, resolved.model]) {
    const file = path.join(artifacts, pin.file)
    const size = await existingSize(file)
    if (size === undefined) {
      missing = true
      checks.push({ id: pin.id, ok: false, detail: `${pin.file} is not installed` })
      continue
    }
    if (size !== pin.bytes) {
      drifted = true
      checks.push({ id: pin.id, ok: false, detail: `${pin.file} is ${size} bytes, expected ${pin.bytes}` })
      continue
    }
    const digest = await sha256File(file)
    if (digest !== pin.sha256) {
      drifted = true
      checks.push({ id: pin.id, ok: false, detail: `${pin.file} has digest ${digest}, expected ${pin.sha256}` })
      continue
    }
    checks.push({ id: pin.id, ok: true, detail: `${pin.file} matches ${pin.sha256}` })
  }

  const statePath = path.resolve(options.installStatePath ?? path.join(root, 'install-state.json'))
  let state: InstallState | undefined
  try {
    state = JSON.parse(await readFile(statePath, 'utf8')) as InstallState
  } catch {
    state = undefined
  }
  if (state === undefined) {
    drifted = true
    checks.push({ id: 'install-state', ok: false, detail: `no install state at ${statePath}; run the install again` })
  } else if (state.manifestId !== resolved.id || state.version !== resolved.version) {
    drifted = true
    checks.push({ id: 'install-state', ok: false, detail: `state records ${state.manifestId}@${state.version}, expected ${resolved.id}@${resolved.version}` })
  } else {
    checks.push({ id: 'install-state', ok: true, detail: `state records ${resolved.id}@${resolved.version}` })
  }

  if (missing) return { status: 'absent', message: 'the pinned runtime or model is not installed; run the local model install', checks }
  if (drifted) return { status: 'drifted', message: 'an installed artifact or the install state does not match the pin; reinstall before inference', checks }
  return { status: 'ready', message: `${resolved.id}@${resolved.version} is installed and verified`, checks }
}
