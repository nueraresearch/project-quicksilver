import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, test } from 'node:test'

// The asset manifest is the asset half of the cutover evidence. These cases
// prove reference closure, binary hashing, deterministic manifests, tamper
// detection and fail-closed exit codes against the real CLI.

const script = path.resolve('scripts/native-cms-asset-manifest.mjs')
const temp = mkdtempSync(path.join(tmpdir(), 'native-asset-manifest-'))
after(() => rmSync(temp, { recursive: true, force: true }))

let counter = 0
function workspace() {
  const dir = path.join(temp, `case-${++counter}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

const hash = (value) => createHash('sha256').update(value).digest('hex')

function run(args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: process.cwd(),
    encoding: 'utf8',
    env: { ...process.env, ...env },
  })
}

function fixture(dir, { assets, content, binaries = {} }) {
  const assetsPath = path.join(dir, 'asset-documents.json')
  const contentPath = path.join(dir, 'source-raw.jsonl')
  const binariesDir = path.join(dir, 'binaries')
  mkdirSync(binariesDir, { recursive: true })
  writeFileSync(assetsPath, typeof assets === 'string' ? assets : JSON.stringify(assets, null, 2))
  writeFileSync(contentPath, content.map((record) => JSON.stringify(record)).join('\n') + '\n')
  for (const [name, bytes] of Object.entries(binaries)) {
    writeFileSync(path.join(binariesDir, name), bytes)
  }
  return { assetsPath, contentPath, binariesDir }
}

function buildArgs(paths, out) {
  return [
    'build',
    '--assets',
    paths.assetsPath,
    '--content',
    paths.contentPath,
    '--binaries',
    paths.binariesDir,
    '--out',
    out,
  ]
}

test('build writes a deterministic verified manifest with separated reference and tenant counts', () => {
  const dir = workspace()
  const png = Buffer.from('png-fixture-bytes')
  const pdf = Buffer.from('%PDF-fixture-bytes')
  const orphanBytes = Buffer.from('orphan-fixture-bytes')
  const paths = fixture(dir, {
    assets: [
      {
        _id: 'image-main',
        _type: 'sanity.imageAsset',
        mimeType: 'image/png',
        originalFilename: 'main.png',
        size: png.length,
        sha256: hash(png),
        url: 'https://cdn.sanity.io/images/project/production/main.png',
        dimensions: { width: 10, height: 20 },
        metadata: { palette: 'light' },
        _createdAt: '2026-01-01T00:00:00Z',
        _updatedAt: '2026-01-02T00:00:00Z',
        _rev: 'rev-1',
      },
      {
        _id: 'file-doc',
        _type: 'sanity.fileAsset',
        mimeType: 'application/pdf',
        originalFilename: 'doc.pdf',
        size: pdf.length,
        url: 'https://cdn.sanity.io/files/project/production/doc.pdf',
      },
      {
        _id: 'image-orphan',
        _type: 'sanity.imageAsset',
        mimeType: 'image/png',
        originalFilename: 'orphan.png',
      },
    ],
    content: [
      { _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-main' } } },
      {
        _id: 'entity-2',
        _type: 'entity',
        tenantId: 'tenant-b',
        attachment: { asset: { _ref: 'image-main' } },
        file: { asset: { _ref: 'file-doc' } },
      },
      { _id: 'entity-3', _type: 'entity', tenantId: 'tenant-c', state: 'tombstoned', image: { asset: { _ref: 'image-main' } } },
    ],
    binaries: { 'image-main': png, 'file-doc': pdf, 'image-orphan': orphanBytes },
  })
  const out = path.join(dir, 'assets-manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.match(result.stdout, /ASSET MANIFEST OK: 3 assets/)
  assert.match(result.stdout, /digest sha256:[0-9a-f]{64}/)

  const manifest = JSON.parse(readFileSync(out, 'utf8'))
  assert.equal(manifest.format, 'quicksilver-assets-manifest/1')
  assert.deepEqual(
    manifest.entries.map((entry) => entry.sanityAssetId),
    ['file-doc', 'image-main', 'image-orphan'],
  )
  const image = manifest.entries.find((entry) => entry.sanityAssetId === 'image-main')
  assert.equal(image.sha256, hash(png))
  assert.equal(image.byteSize, png.length)
  assert.equal(image.verifyResult, 'pass')
  assert.deepEqual(image.referenceCount, { active: 2, tombstoned: 1 })
  assert.deepEqual(image.tenantIds, ['tenant-a', 'tenant-b', 'tenant-c'])
  assert.equal(image.sourceUrl, 'https://cdn.sanity.io/images/project/production/main.png')
  assert.deepEqual(image.dimensions, { width: 10, height: 20 })
  assert.equal(image._rev, 'rev-1')
  assert.equal(image._createdAt, '2026-01-01T00:00:00Z')
  const orphanEntry = manifest.entries.find((entry) => entry.sanityAssetId === 'image-orphan')
  assert.deepEqual(orphanEntry.tenantIds, [])
  assert.deepEqual(orphanEntry.referenceCount, { active: 0, tombstoned: 0 })
  assert.equal(manifest.summary.assetCount, 3)
  assert.equal(manifest.summary.totalBytes, png.length + pdf.length + orphanBytes.length)
  assert.deepEqual(manifest.summary.byStatus, { active: 3 })
  assert.deepEqual(manifest.summary.byType, { 'sanity.fileAsset': 1, 'sanity.imageAsset': 2 })
  assert.deepEqual(manifest.summary.referenceCounts, { active: 3, tombstoned: 1 })
  assert.deepEqual(manifest.summary.byTenant, { 'tenant-a': 1, 'tenant-b': 2, 'tenant-c': 1 })
  assert.equal(manifest.summary.unresolvedTenantCount, 1)
  assert.match(manifest.summary.assetsManifestDigest, /^sha256:[0-9a-f]{64}$/)

  const verify = run(['verify', '--manifest', out, '--binaries', paths.binariesDir, '--content', paths.contentPath])
  assert.equal(verify.status, 0, verify.stdout + verify.stderr)
  assert.match(verify.stdout, /ASSET MANIFEST VERIFY OK: 3 assets/)

  const second = path.join(dir, 'assets-manifest-2.json')
  assert.equal(run(buildArgs(paths, second)).status, 0)
  assert.equal(readFileSync(second, 'utf8'), readFileSync(out, 'utf8'), 'manifest output is deterministic')
})

test('a referenced asset with no asset document fails and writes no manifest', () => {
  const dir = workspace()
  const paths = fixture(dir, {
    assets: [{ _id: 'image-main', _type: 'sanity.imageAsset', mimeType: 'image/png' }],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-missing' } } }],
    binaries: { 'image-main': Buffer.from('bytes') },
  })
  const out = path.join(dir, 'manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /references missing asset image-missing/)
  assert.equal(existsSync(out), false)
})

test('a missing binary fails and writes no manifest', () => {
  const dir = workspace()
  const paths = fixture(dir, {
    assets: [{ _id: 'image-main', _type: 'sanity.imageAsset', mimeType: 'image/png' }],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-main' } } }],
  })
  const out = path.join(dir, 'manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /missing binary for asset image-main/)
  assert.equal(existsSync(out), false)
})

test('a hash mismatch fails at build and tampered manifests fail verification', () => {
  const dir = workspace()
  const declared = Buffer.from('original-bytes')
  const tampered = Buffer.from('tampered-bytes')
  const paths = fixture(dir, {
    assets: [
      {
        _id: 'image-main',
        _type: 'sanity.imageAsset',
        mimeType: 'image/png',
        size: declared.length,
        sha256: hash(declared),
      },
    ],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-main' } } }],
    binaries: { 'image-main': tampered },
  })
  const out = path.join(dir, 'manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /binary hash does not match its declared sha256/)
  assert.equal(existsSync(out), false)

  writeFileSync(path.join(paths.binariesDir, 'image-main'), declared)
  assert.equal(run(buildArgs(paths, out)).status, 0)
  writeFileSync(path.join(paths.binariesDir, 'image-main'), tampered)
  const tamperedBinary = run(['verify', '--manifest', out, '--binaries', paths.binariesDir])
  assert.equal(tamperedBinary.status, 1, tamperedBinary.stdout + tamperedBinary.stderr)
  assert.match(tamperedBinary.stdout, /hash does not match manifest/)

  writeFileSync(path.join(paths.binariesDir, 'image-main'), declared)
  const manifest = JSON.parse(readFileSync(out, 'utf8'))
  manifest.summary.assetsManifestDigest = `sha256:${'0'.repeat(64)}`
  writeFileSync(out, JSON.stringify(manifest))
  const tamperedManifest = run(['verify', '--manifest', out, '--binaries', paths.binariesDir])
  assert.equal(tamperedManifest.status, 1, tamperedManifest.stdout + tamperedManifest.stderr)
  assert.match(tamperedManifest.stdout, /does not match entries/)
})

test('verify with content detects changed references and tenant ownership', () => {
  const dir = workspace()
  const paths = fixture(dir, {
    assets: [{ _id: 'image-main', _type: 'sanity.imageAsset', mimeType: 'image/png' }],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-main' } } }],
    binaries: { 'image-main': Buffer.from('bytes') },
  })
  const out = path.join(dir, 'manifest.json')
  assert.equal(run(buildArgs(paths, out)).status, 0)
  writeFileSync(
    paths.contentPath,
    JSON.stringify({ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-b', image: { asset: { _ref: 'image-main' } } }) + '\n',
  )
  const verify = run(['verify', '--manifest', out, '--binaries', paths.binariesDir, '--content', paths.contentPath])
  assert.equal(verify.status, 1, verify.stdout + verify.stderr)
  assert.match(verify.stdout, /tenantIds do not match the content export/)
})

test('duplicate asset IDs, malformed input and legacy selectors exit 2', () => {
  const dir = workspace()
  const duplicate = fixture(dir, {
    assets: [
      { _id: 'image-main', _type: 'sanity.imageAsset', mimeType: 'image/png' },
      { _id: 'image-main', _type: 'sanity.imageAsset', mimeType: 'image/png' },
    ],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a' }],
    binaries: { 'image-main': Buffer.from('bytes') },
  })
  const duplicateResult = run(buildArgs(duplicate, path.join(dir, 'duplicate.json')))
  assert.equal(duplicateResult.status, 2, duplicateResult.stdout + duplicateResult.stderr)
  assert.match(duplicateResult.stderr, /repeat _id image-main/)
  assert.equal(existsSync(path.join(dir, 'duplicate.json')), false)

  const malformed = path.join(dir, 'bad.json')
  writeFileSync(malformed, '{not json')
  const malformedResult = run([
    'build',
    '--assets',
    malformed,
    '--content',
    duplicate.contentPath,
    '--binaries',
    duplicate.binariesDir,
    '--out',
    path.join(dir, 'malformed.json'),
  ])
  assert.equal(malformedResult.status, 2, malformedResult.stdout + malformedResult.stderr)

  const legacy = run(buildArgs(duplicate, path.join(dir, 'legacy.json')), { QUICKSILVER_CONTENT_SOURCE: 'sanity' })
  assert.equal(legacy.status, 2, legacy.stdout + legacy.stderr)
  assert.match(legacy.stderr, /QUICKSILVER_CONTENT_SOURCE=sanity is retired/)
  assert.equal(existsSync(path.join(dir, 'legacy.json')), false)
})

test('extra binaries fail build and verification', () => {
  const dir = workspace()
  const paths = fixture(dir, {
    assets: [{ _id: 'image-main', _type: 'sanity.imageAsset', mimeType: 'image/png' }],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-main' } } }],
    binaries: { 'image-main': Buffer.from('bytes'), 'rogue.bin': Buffer.from('extra') },
  })
  const out = path.join(dir, 'manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /extra binary not represented by an asset document: rogue\.bin/)
  assert.equal(existsSync(out), false)

  rmSync(path.join(paths.binariesDir, 'rogue.bin'))
  assert.equal(run(buildArgs(paths, out)).status, 0)
  writeFileSync(path.join(paths.binariesDir, 'rogue.bin'), Buffer.from('extra'))
  const verify = run(['verify', '--manifest', out, '--binaries', paths.binariesDir])
  assert.equal(verify.status, 1, verify.stdout + verify.stderr)
  assert.match(verify.stdout, /extra binary not represented by the manifest: rogue\.bin/)
})

test('active records may not reference tombstoned or purged assets', () => {
  const dir = workspace()
  const paths = fixture(dir, {
    assets: [
      { _id: 'image-live', _type: 'sanity.imageAsset', mimeType: 'image/png' },
      { _id: 'image-dead', _type: 'sanity.imageAsset', mimeType: 'image/png', status: 'tombstoned' },
      {
        _id: 'image-purged',
        _type: 'sanity.imageAsset',
        mimeType: 'image/png',
        status: 'purged',
        sha256: 'a'.repeat(64),
        byteSize: 10,
      },
    ],
    content: [
      { _id: 'active-doc', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-dead' } } },
      {
        _id: 'deleted-doc',
        _type: 'entity',
        tenantId: 'tenant-a',
        state: 'tombstoned',
        image: { asset: { _ref: 'image-dead' } },
      },
    ],
    binaries: { 'image-live': Buffer.from('live'), 'image-dead': Buffer.from('dead') },
  })
  const out = path.join(dir, 'manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 1, result.stdout + result.stderr)
  assert.match(result.stdout, /active content record active-doc references tombstoned asset image-dead/)
  assert.equal(existsSync(out), false)

  writeFileSync(
    paths.contentPath,
    JSON.stringify({ _id: 'active-doc', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-purged' } } }) + '\n',
  )
  const purged = run(buildArgs(paths, path.join(dir, 'manifest-purged.json')))
  assert.equal(purged.status, 1, purged.stdout + purged.stderr)
  assert.match(purged.stdout, /active content record active-doc references purged asset image-purged/)
})

test('purged assets keep metadata without a binary and fail if a binary reappears', () => {
  const dir = workspace()
  const live = Buffer.from('live-bytes')
  const paths = fixture(dir, {
    assets: [
      { _id: 'image-live', _type: 'sanity.imageAsset', mimeType: 'image/png' },
      {
        _id: 'image-old',
        _type: 'sanity.imageAsset',
        mimeType: 'image/jpeg',
        status: 'purged',
        sha256: 'a'.repeat(64),
        byteSize: 321,
      },
    ],
    content: [{ _id: 'entity-1', _type: 'entity', tenantId: 'tenant-a', image: { asset: { _ref: 'image-live' } } }],
    binaries: { 'image-live': live },
  })
  const out = path.join(dir, 'manifest.json')
  const result = run(buildArgs(paths, out))
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const manifest = JSON.parse(readFileSync(out, 'utf8'))
  const purged = manifest.entries.find((entry) => entry.sanityAssetId === 'image-old')
  assert.equal(purged.status, 'purged')
  assert.equal(purged.sha256, 'a'.repeat(64))
  assert.equal(purged.byteSize, 321)
  assert.equal(run(['verify', '--manifest', out, '--binaries', paths.binariesDir]).status, 0)

  writeFileSync(path.join(paths.binariesDir, 'image-old'), Buffer.from('resurrected'))
  const verify = run(['verify', '--manifest', out, '--binaries', paths.binariesDir])
  assert.equal(verify.status, 1, verify.stdout + verify.stderr)
  assert.match(verify.stdout, /purged asset image-old still has a binary/)
  const rebuild = run(buildArgs(paths, path.join(dir, 'manifest-2.json')))
  assert.equal(rebuild.status, 1, rebuild.stdout + rebuild.stderr)
  assert.match(rebuild.stdout, /purged asset image-old still has a binary/)
})
