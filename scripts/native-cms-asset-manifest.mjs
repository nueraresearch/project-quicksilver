#!/usr/bin/env node
/**
 * Asset manifest builder and verifier for the native CMS cutover.
 *
 * The asset plane is separate from JSONL content. This tool enumerates the
 * source asset documents, hashes each binary, checks reference closure from the
 * content export, and writes the deterministic private manifest described by
 * the C0 asset baseline and the cutover asset gate.
 *
 *   build  --assets <asset-documents.json> --content <source-raw.jsonl>
 *          --binaries <dir> --out <assets-manifest.json>
 *   verify --manifest <assets-manifest.json> --binaries <dir>
 *          [--content <source-raw.jsonl>]
 *
 * Each binary is stored in <dir> under the exact source asset `_id` filename.
 * Asset status comes from the source document's `status` or `lifecycle` field
 * (`active` by default); `purged` assets have metadata and a declared SHA-256
 * but no binary. The manifest is written only when every check passes.
 *
 * Exit: 0 pass · 1 divergence or verification failure · 2 invalid input.
 * This proves a manifest is complete and internally consistent. It does not
 * fetch Sanity documents, binaries or history, and it is not import evidence.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { legacySanitySelection } from '../quicksilver/engine/entityDirectory.ts'

const FORMAT = 'quicksilver-assets-manifest/1'
const ASSET_TYPES = new Set(['sanity.imageAsset', 'sanity.fileAsset'])
const ASSET_STATUSES = new Set(['active', 'tombstoned', 'purged', 'archived'])

class AssetInputError extends Error {}

function fail(message) {
  throw new AssetInputError(message)
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    )
  }
  return value
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function normalizeDigest(value, at) {
  if (typeof value !== 'string') fail(`${at} must be a SHA-256 digest`)
  const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(value)
  if (!match) fail(`${at} must be a SHA-256 digest`)
  return match[1]
}

/** Code-unit order, never locale collation, so digests are stable everywhere. */
const byCodeUnit = (left, right) => (left < right ? -1 : left > right ? 1 : 0)

function readText(file, label) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    fail(`cannot read ${label} ${file}: ${error.code === 'ENOENT' ? 'does not exist' : error.code ?? 'unreadable'}`)
  }
  if (!raw.trim()) fail(`${label} is empty: ${file}`)
  return raw
}

function parseAssetDocuments(file) {
  const raw = readText(file, 'asset documents')
  let parsed
  let jsonError = null
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    jsonError = error
  }
  if (jsonError === null) {
    if (Array.isArray(parsed)) return parsed
    if (isObject(parsed) && Array.isArray(parsed.documents)) return parsed.documents
    if (isObject(parsed) && typeof parsed._id === 'string') return [parsed]
    fail(`${file} must contain an array of asset documents or a JSON object with a documents array`)
  }
  const records = []
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    try {
      const record = JSON.parse(line)
      if (!isObject(record)) fail(`${file}:${index + 1} must be a JSON object`)
      records.push(record)
    } catch (error) {
      if (error instanceof AssetInputError) throw error
      fail(`${file}:${index + 1} is not valid JSON: ${error.message}`)
    }
  }
  if (records.length === 0) fail(`${file} contains no asset documents`)
  return records
}

function loadContentRecords(file) {
  const raw = readText(file, 'content export')
  const records = []
  const seen = new Set()
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      fail(`${file}:${index + 1} is not valid JSON: ${error.message}`)
    }
    if (!isObject(record)) fail(`${file}:${index + 1} must be a JSON object`)
    if (!isNonEmptyString(record._id)) fail(`${file}:${index + 1} has no non-empty _id`)
    if (seen.has(record._id)) fail(`${file} repeats _id ${record._id}`)
    seen.add(record._id)
    records.push(record)
  }
  if (records.length === 0) fail(`${file} contains no content records`)
  return records
}

function listBinaries(dir) {
  if (!existsSync(dir)) fail(`binary directory does not exist: ${dir}`)
  let stat
  try {
    stat = statSync(dir)
  } catch (error) {
    fail(`cannot read binary directory ${dir}: ${error.code ?? 'unreadable'}`)
  }
  if (!stat.isDirectory()) fail(`binary path is not a directory: ${dir}`)
  const files = new Set()
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) fail(`binary directory must be flat; found directory ${entry.name}`)
    if (!entry.isFile()) fail(`binary directory must contain regular files; found ${entry.name}`)
    files.add(entry.name)
  }
  return files
}

function validateAssetDocument(doc, index) {
  const at = `asset document ${index + 1}`
  if (!isObject(doc)) fail(`${at} must be an object`)
  if (!isNonEmptyString(doc._id)) fail(`${at} has no non-empty _id`)
  const id = doc._id.trim()
  if (id !== doc._id || /[\\/]/.test(id) || id === '.' || id === '..') {
    fail(`${at} has an _id that cannot be used as a binary filename`)
  }
  if (!ASSET_TYPES.has(doc._type)) fail(`${at} (${id}) must have _type sanity.imageAsset or sanity.fileAsset`)
  if (!isNonEmptyString(doc.mimeType)) fail(`${at} (${id}) has no mimeType`)
  const status = doc.status ?? doc.lifecycle ?? 'active'
  if (!ASSET_STATUSES.has(status)) fail(`${at} (${id}) has unknown status ${String(status)}`)
  const declaredSha256 = doc.sha256 === undefined || doc.sha256 === null ? null : normalizeDigest(doc.sha256, `${at} (${id}) sha256`)
  for (const field of ['size', 'byteSize']) {
    if (doc[field] !== undefined && (!Number.isInteger(doc[field]) || doc[field] < 0)) {
      fail(`${at} (${id}) ${field} must be a non-negative integer`)
    }
  }
  if (doc.size !== undefined && doc.byteSize !== undefined && doc.size !== doc.byteSize) {
    fail(`${at} (${id}) size and byteSize disagree`)
  }
  const declaredByteSize = doc.byteSize ?? doc.size ?? null
  if (doc.nativeAssetId !== undefined && doc.nativeAssetId !== null && typeof doc.nativeAssetId !== 'string') {
    fail(`${at} (${id}) nativeAssetId must be a string or null`)
  }
  for (const field of ['_createdAt', '_updatedAt', '_rev']) {
    if (doc[field] !== undefined && doc[field] !== null && typeof doc[field] !== 'string') {
      fail(`${at} (${id}) ${field} must be a string or null`)
    }
  }
  return { doc, id, status, declaredSha256, declaredByteSize }
}

function analyzeReferences(records, assetIds, assetStatuses = new Map()) {
  const refs = new Map([...assetIds].map((id) => [id, { active: 0, tombstoned: 0 }]))
  const tenants = new Map([...assetIds].map((id) => [id, new Set()]))
  const unresolved = []
  const inactiveReferences = []
  for (const record of records) {
    const tombstoned = record.tombstoned === true || record.deleted === true || record.state === 'tombstoned'
    const tenantId = isNonEmptyString(record.tenantId) ? record.tenantId.trim() : null
    const walk = (value) => {
      if (Array.isArray(value)) {
        for (const item of value) walk(item)
        return
      }
      if (!isObject(value)) return
      if (typeof value._ref === 'string') {
        const ref = value._ref
        if (assetIds.has(ref)) {
          const bucket = refs.get(ref)
          if (tombstoned) {
            bucket.tombstoned += 1
          } else {
            bucket.active += 1
            if (assetStatuses.has(ref) && assetStatuses.get(ref) !== 'active') {
              inactiveReferences.push({ documentId: record._id, reference: ref, status: assetStatuses.get(ref) })
            }
          }
          if (tenantId !== null) tenants.get(ref).add(tenantId)
        } else if (/^(?:image|file)-/.test(ref)) {
          unresolved.push({ documentId: record._id, reference: ref })
        }
      }
      for (const key of Object.keys(value)) walk(value[key])
    }
    walk(record)
  }
  return { refs, tenants, unresolved, inactiveReferences }
}

function digestProjection(entries) {
  return entries
    .slice()
    .sort((left, right) => byCodeUnit(left.sanityAssetId, right.sanityAssetId))
    .map((entry) => ({
      sanityAssetId: entry.sanityAssetId,
      status: entry.status,
      byteSize: entry.byteSize,
      sha256: entry.sha256,
      referenceCount: entry.referenceCount,
      verifyResult: entry.verifyResult,
    }))
}

function manifestDigest(entries) {
  return `sha256:${sha256Hex(JSON.stringify(canonical(digestProjection(entries))))}`
}

function countBy(values) {
  const counts = {}
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1
  return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => byCodeUnit(left, right)))
}

function summarizeEntries(entries) {
  const tenantCounts = new Map()
  let unresolvedTenantCount = 0
  for (const entry of entries) {
    if (entry.tenantIds.length === 0) unresolvedTenantCount += 1
    for (const tenantId of entry.tenantIds) tenantCounts.set(tenantId, (tenantCounts.get(tenantId) ?? 0) + 1)
  }
  const byTenant = Object.fromEntries([...tenantCounts.entries()].sort(([left], [right]) => byCodeUnit(left, right)))
  return {
    assetCount: entries.length,
    totalBytes: entries.reduce((sum, entry) => sum + entry.byteSize, 0),
    byType: countBy(entries.map((entry) => entry.assetType)),
    byStatus: countBy(entries.map((entry) => entry.status)),
    byMime: countBy(entries.map((entry) => entry.mimeType)),
    byTenant,
    unresolvedTenantCount,
    referenceCounts: {
      active: entries.reduce((sum, entry) => sum + entry.referenceCount.active, 0),
      tombstoned: entries.reduce((sum, entry) => sum + entry.referenceCount.tombstoned, 0),
    },
    duplicateCount: 0,
    unresolvedCount: 0,
    hashMismatchCount: 0,
    missingBinaryCount: 0,
    extraBinaryCount: 0,
    assetsManifestDigest: manifestDigest(entries),
  }
}

function printFailures(label, failures) {
  console.log(`${label} FAILED: ${failures.length} problem(s).`)
  for (const failure of failures.slice(0, 40)) console.log(`  - ${failure}`)
  if (failures.length > 40) console.log(`  ... and ${failures.length - 40} more`)
  console.log('This is not a pass. Do not import or cut over from this manifest.')
}

function build(options) {
  const documents = parseAssetDocuments(options.assets).map(validateAssetDocument)
  const byId = new Map()
  for (const item of documents) {
    if (byId.has(item.id)) fail(`asset documents repeat _id ${item.id}`)
    byId.set(item.id, item)
  }
  const contentRecords = loadContentRecords(options.content)
  const binaries = listBinaries(options.binaries)
  const assetIds = new Set(byId.keys())
  const assetStatuses = new Map([...byId.values()].map((item) => [item.id, item.status]))
  const { refs, tenants, unresolved, inactiveReferences } = analyzeReferences(contentRecords, assetIds, assetStatuses)

  const failures = []
  if (unresolved.length) {
    for (const item of unresolved.slice(0, 20)) {
      failures.push(`content record ${item.documentId} references missing asset ${item.reference}`)
    }
    if (unresolved.length > 20) failures.push(`${unresolved.length - 20} more unresolved asset reference(s)`)
  }
  for (const item of inactiveReferences.slice(0, 20)) {
    failures.push(`active content record ${item.documentId} references ${item.status} asset ${item.reference}`)
  }
  if (inactiveReferences.length > 20) failures.push(`${inactiveReferences.length - 20} more active reference(s) to non-active assets`)
  const extras = [...binaries].filter((name) => !assetIds.has(name)).sort(byCodeUnit)
  for (const name of extras) failures.push(`extra binary not represented by an asset document: ${name}`)

  const entries = []
  for (const { doc, id, status, declaredSha256, declaredByteSize } of [...byId.values()].sort((left, right) => byCodeUnit(left.id, right.id))) {
    const hasBinary = binaries.has(id)
    let byteSize = declaredByteSize
    let sha256 = declaredSha256
    if (status === 'purged') {
      if (hasBinary) failures.push(`purged asset ${id} still has a binary`)
      if (declaredSha256 === null) failures.push(`purged asset ${id} has no declared sha256`)
      if (declaredByteSize === null) failures.push(`purged asset ${id} has no declared byte size`)
      if (sha256 === null || byteSize === null) continue
    } else {
      if (!hasBinary) {
        failures.push(`missing binary for asset ${id}`)
        continue
      }
      const bytes = readFileSync(path.join(options.binaries, id))
      byteSize = bytes.length
      sha256 = sha256Hex(bytes)
      if (declaredSha256 !== null && declaredSha256 !== sha256) {
        failures.push(`asset ${id} binary hash does not match its declared sha256`)
      }
      if (declaredByteSize !== null && declaredByteSize !== byteSize) {
        failures.push(`asset ${id} binary size ${byteSize} does not match declared size ${declaredByteSize}`)
      }
    }
    const referenceCount = refs.get(id)
    entries.push({
      sanityAssetId: id,
      nativeAssetId: typeof doc.nativeAssetId === 'string' ? doc.nativeAssetId : null,
      assetType: doc._type,
      status,
      mimeType: doc.mimeType,
      byteSize,
      sha256,
      sourceUrl: doc.sourceUrl ?? doc.url ?? null,
      storageKey: doc.storageKey ?? null,
      originalFilename: doc.originalFilename ?? null,
      dimensions: doc.dimensions ?? null,
      metadata: doc.metadata ?? null,
      _createdAt: doc._createdAt ?? null,
      _updatedAt: doc._updatedAt ?? null,
      _rev: doc._rev ?? null,
      referenceCount: { active: referenceCount.active, tombstoned: referenceCount.tombstoned },
      tenantIds: [...tenants.get(id)].sort(byCodeUnit),
      verifyResult: 'pass',
    })
  }

  if (failures.length) {
    printFailures('ASSET MANIFEST', failures)
    return 1
  }

  entries.sort((left, right) => byCodeUnit(left.sanityAssetId, right.sanityAssetId))
  const manifest = { format: FORMAT, entries, summary: summarizeEntries(entries) }
  mkdirSync(path.dirname(options.out), { recursive: true })
  writeFileSync(options.out, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`assets: ${manifest.summary.assetCount}`)
  console.log(`bytes: ${manifest.summary.totalBytes}`)
  console.log(`references: ${manifest.summary.referenceCounts.active} active, ${manifest.summary.referenceCounts.tombstoned} tombstoned`)
  console.log(`asset manifest: ${options.out}`)
  console.log(`digest ${manifest.summary.assetsManifestDigest}`)
  console.log(`ASSET MANIFEST OK: ${manifest.summary.assetCount} assets, ${manifest.summary.totalBytes} bytes, digest ${manifest.summary.assetsManifestDigest}.`)
  return 0
}

function validateManifest(manifest) {
  if (!isObject(manifest)) fail('manifest must be a JSON object')
  if (manifest.format !== FORMAT) fail(`manifest format must be ${FORMAT}`)
  if (!Array.isArray(manifest.entries)) fail('manifest has no entries array')
  if (!isObject(manifest.summary)) fail('manifest has no summary object')
  const failures = []
  const seen = new Set()
  const entries = []
  for (const [index, entry] of manifest.entries.entries()) {
    const at = `manifest entry ${index + 1}`
    if (!isObject(entry)) fail(`${at} must be an object`)
    if (!isNonEmptyString(entry.sanityAssetId)) fail(`${at} has no sanityAssetId`)
    if (seen.has(entry.sanityAssetId)) fail(`manifest repeats sanityAssetId ${entry.sanityAssetId}`)
    seen.add(entry.sanityAssetId)
    if (entry.verifyResult !== 'pass') {
      failures.push(`${entry.sanityAssetId} has verifyResult ${String(entry.verifyResult)}`)
    }
    if (!ASSET_STATUSES.has(entry.status)) fail(`${at} has unknown status ${String(entry.status)}`)
    if (!ASSET_TYPES.has(entry.assetType)) fail(`${at} has unknown assetType ${String(entry.assetType)}`)
    if (!isNonEmptyString(entry.mimeType)) fail(`${at} has no mimeType`)
    if (!Number.isInteger(entry.byteSize) || entry.byteSize < 0) fail(`${at} has invalid byteSize`)
    normalizeDigest(entry.sha256, `${at} sha256`)
    if (!isObject(entry.referenceCount) || !Number.isInteger(entry.referenceCount.active) || entry.referenceCount.active < 0 || !Number.isInteger(entry.referenceCount.tombstoned) || entry.referenceCount.tombstoned < 0) {
      fail(`${at} has invalid referenceCount`)
    }
    if (!Array.isArray(entry.tenantIds) || entry.tenantIds.some((tenant) => !isNonEmptyString(tenant))) {
      fail(`${at} has invalid tenantIds`)
    }
    for (const field of ['_createdAt', '_updatedAt', '_rev']) {
      if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') {
        fail(`${at} ${field} must be a string or null`)
      }
    }
    entries.push(entry)
  }

  const expectedDigest = manifestDigest(entries)
  if (normalizeDigest(manifest.summary.assetsManifestDigest, 'summary.assetsManifestDigest') !== normalizeDigest(expectedDigest, 'computed digest')) {
    failures.push(`manifest digest ${manifest.summary.assetsManifestDigest} does not match entries ${expectedDigest}`)
  }
  const expectedSummary = summarizeEntries(entries)
  for (const key of [
    'assetCount',
    'totalBytes',
    'byType',
    'byStatus',
    'byMime',
    'byTenant',
    'unresolvedTenantCount',
    'referenceCounts',
    'duplicateCount',
    'unresolvedCount',
    'hashMismatchCount',
    'missingBinaryCount',
    'extraBinaryCount',
  ]) {
    if (JSON.stringify(canonical(manifest.summary[key])) !== JSON.stringify(canonical(expectedSummary[key]))) {
      failures.push(`summary.${key} does not match the manifest entries`)
    }
  }
  return { entries, failures }
}

function verify(options) {
  let manifest
  try {
    const raw = readText(options.manifest, 'asset manifest')
    manifest = JSON.parse(raw)
  } catch (error) {
    if (error instanceof AssetInputError) throw error
    fail(`asset manifest is not valid JSON: ${error.message}`)
  }
  const { entries, failures } = validateManifest(manifest)
  const binaries = listBinaries(options.binaries)
  const entryIds = new Set(entries.map((entry) => entry.sanityAssetId))
  for (const name of [...binaries].filter((file) => !entryIds.has(file)).sort(byCodeUnit)) {
    failures.push(`extra binary not represented by the manifest: ${name}`)
  }
  for (const entry of entries) {
    const hasBinary = binaries.has(entry.sanityAssetId)
    if (entry.status === 'purged') {
      if (hasBinary) failures.push(`purged asset ${entry.sanityAssetId} still has a binary`)
      continue
    }
    if (!hasBinary) {
      failures.push(`missing binary for asset ${entry.sanityAssetId}`)
      continue
    }
    const bytes = readFileSync(path.join(options.binaries, entry.sanityAssetId))
    if (bytes.length !== entry.byteSize) failures.push(`asset ${entry.sanityAssetId} size ${bytes.length} does not match manifest ${entry.byteSize}`)
    if (sha256Hex(bytes) !== entry.sha256) failures.push(`asset ${entry.sanityAssetId} hash does not match manifest`)
  }
  if (options.content) {
    const records = loadContentRecords(options.content)
    const assetStatuses = new Map(entries.map((entry) => [entry.sanityAssetId, entry.status]))
    const { refs, tenants, unresolved, inactiveReferences } = analyzeReferences(records, entryIds, assetStatuses)
    for (const item of unresolved.slice(0, 20)) failures.push(`content record ${item.documentId} references missing asset ${item.reference}`)
    for (const item of inactiveReferences.slice(0, 20)) {
      failures.push(`active content record ${item.documentId} references ${item.status} asset ${item.reference}`)
    }
    for (const entry of entries) {
      const actual = refs.get(entry.sanityAssetId)
      if (actual.active !== entry.referenceCount.active || actual.tombstoned !== entry.referenceCount.tombstoned) {
        failures.push(`asset ${entry.sanityAssetId} referenceCount does not match the content export`)
      }
      const actualTenants = [...tenants.get(entry.sanityAssetId)].sort(byCodeUnit)
      if (JSON.stringify(actualTenants) !== JSON.stringify([...entry.tenantIds].sort(byCodeUnit))) {
        failures.push(`asset ${entry.sanityAssetId} tenantIds do not match the content export`)
      }
    }
  }
  if (failures.length) {
    printFailures('ASSET MANIFEST VERIFY', failures)
    return 1
  }
  console.log(`assets: ${entries.length}`)
  console.log(`digest ${manifest.summary.assetsManifestDigest}`)
  console.log(`ASSET MANIFEST VERIFY OK: ${entries.length} assets, digest ${manifest.summary.assetsManifestDigest}.`)
  return 0
}

function parseOptions(args, allowed) {
  const options = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    if (!allowed.has(key)) fail(`unknown option --${key}`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) fail(`missing value for --${key}`)
    if (Object.hasOwn(options, key)) fail(`duplicate option --${key}`)
    options[key] = value
    index += 1
  }
  return options
}

function main() {
  const legacySelector = legacySanitySelection(process.env)
  if (legacySelector !== null) {
    fail(`${legacySelector}=sanity is retired; the asset manifest tool uses export files only.`)
  }
  const argv = process.argv.slice(2)
  const mode = argv[0]
  if (mode === 'build') {
    const options = parseOptions(argv.slice(1), new Set(['assets', 'content', 'binaries', 'out']))
    for (const required of ['assets', 'content', 'binaries', 'out']) {
      if (!options[required]) fail(`build needs --${required}`)
    }
    return build(options)
  }
  if (mode === 'verify') {
    const options = parseOptions(argv.slice(1), new Set(['manifest', 'binaries', 'content']))
    for (const required of ['manifest', 'binaries']) {
      if (!options[required]) fail(`verify needs --${required}`)
    }
    return verify(options)
  }
  fail('usage: build | verify (see the file header)')
}

try {
  process.exitCode = main()
} catch (error) {
  if (error instanceof AssetInputError) {
    console.error(`ASSET MANIFEST FAILED (input): ${error.message}`)
    console.error('This is not a pass.')
    process.exit(2)
  }
  throw error
}
