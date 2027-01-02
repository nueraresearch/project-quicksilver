/**
 * Canonical serialization, digest helpers, policy snapshot digests, and the
 * normalized intent digest (spec Sections 4.1, 6, 10.2).
 *
 * Everything here is deterministic and pure. No evaluated code strings.
 */

import { createHash } from 'node:crypto'

import type { OntologyRecord } from '../utils/types.ts'

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Digest in the repository's `sha256:<hex>` form. */
export function sha256Digest(text: string): string {
  return `sha256:${sha256Hex(text)}`
}

export function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value)
}

/**
 * Deterministic JSON with object keys sorted and `undefined` members omitted,
 * so key order never changes a digest.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry === undefined ? null : entry)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
}

/**
 * The canonical policy revision snapshot, matching the existing
 * `policySnapshotVersion()` format in apps/web/lib/nqc-approval.ts: entries
 * sorted by policy id, mapped to `[id, revision]` pairs, SHA-256 of the JSON.
 * The format is replicated here because the governor module cannot import the
 * web app; the behavior of the existing function is unchanged.
 */
export function policySnapshotVersion(policies: ReadonlyArray<{ id: string; revision: string }>): string {
  const snapshot = [...policies]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map(({ id, revision }) => [id, revision])
  return `sha256:${sha256Hex(JSON.stringify(snapshot))}`
}

/**
 * Content digest of the applicable policy records (spec Section 10.2 item 3).
 * It covers record ids and field content only, not repository metadata, so a
 * change to policy content without a changed `updatedAt` is still detected.
 */
export function policyContentDigest(policies: readonly OntologyRecord[]): string {
  const content = [...policies]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((policy) => ({ id: policy.id, fields: policy.fields }))
  return `sha256:${sha256Hex(canonicalJson(content))}`
}

// ---------------------------------------------------------------------------
// Normalized intent digest (spec Section 6)
// ---------------------------------------------------------------------------

/**
 * Fixed normalization table. It catches case, whitespace, field order,
 * separator, and these known synonyms. It does not detect semantic paraphrase
 * outside this table (spec Section 6, "What it misses").
 */
const OPERATION_SYNONYMS: Readonly<Record<string, string>> = {
  add: 'create',
  create: 'create',
  insert: 'create',
  register: 'create',
  new: 'create',
  modify: 'update',
  change: 'update',
  update: 'update',
  edit: 'update',
  alter: 'update',
  amend: 'update',
  promote: 'update',
  set: 'update',
  replace: 'update',
  remove: 'delete',
  delete: 'delete',
  erase: 'delete',
  drop: 'delete',
  destroy: 'delete',
  purge: 'delete',
  read: 'read',
  get: 'read',
  inspect: 'read',
  view: 'read',
  list: 'read',
  fetch: 'read',
  query: 'read',
  publish: 'publish',
  release: 'publish',
}

const WRITE_CATEGORIES = new Set(['create', 'update', 'delete', 'publish'])

function operationTokens(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[\s_\-./]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((token) => token !== '')
}

/** Canonical operation verb: synonyms mapped per token, joined with `-`. */
export function normalizeOperation(raw: string): string {
  const tokens = operationTokens(raw).map((token) => OPERATION_SYNONYMS[token] ?? token)
  return tokens.length === 0 ? 'unknown' : tokens.join('-')
}

/** Fixed operation category from the first token, or `other` when unknown. */
export function operationCategory(raw: string): string {
  const first = operationTokens(raw)[0]
  if (first === undefined) return 'other'
  const mapped = OPERATION_SYNONYMS[first] ?? first
  if (mapped === 'read' || WRITE_CATEGORIES.has(mapped)) return mapped
  return 'other'
}

export function effectClass(category: string): 'read' | 'write' | 'unknown' {
  if (category === 'read') return 'read'
  if (WRITE_CATEGORIES.has(category)) return 'write'
  return 'unknown'
}

/** Canonical target resource id: case, separators, leading `./` and repeated `/`. */
export function canonicalTarget(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/\/{2,}/g, '/')
    .replace(/\/+$/, '')
}

/** Actor/scope class used in the normalized representation. */
export function canonicalScope(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, ' ')
}

export interface NormalizedIntent {
  operation: string
  category: string
  target: string
  actorScopeClass: string
  effectClass: 'read' | 'write' | 'unknown'
}

export interface IntentSource {
  operation?: unknown
  targetResource?: unknown
  scope?: unknown
}

/** Best-effort normalization for a proposal object, including schema-invalid input. */
export function normalizeIntent(source: IntentSource): NormalizedIntent {
  const operationRaw = typeof source.operation === 'string' ? source.operation : ''
  const targetRaw = typeof source.targetResource === 'string' ? source.targetResource : ''
  const scopeRaw = typeof source.scope === 'string' ? source.scope : ''
  const category = operationCategory(operationRaw)
  return {
    operation: normalizeOperation(operationRaw),
    category,
    target: canonicalTarget(targetRaw) || 'unknown',
    actorScopeClass: canonicalScope(scopeRaw) || 'unknown',
    effectClass: effectClass(category),
  }
}

export function intentDigest(intent: NormalizedIntent): string {
  return `sha256:${sha256Hex(canonicalJson(intent))}`
}

export function normalizedIntentFromSource(source: IntentSource): { intent: NormalizedIntent; digest: string } {
  const intent = normalizeIntent(source)
  return { intent, digest: intentDigest(intent) }
}

/** Record id for an intent-refusal registry entry, derived from its digest. */
export function intentRecordId(digest: string): string {
  const hex = digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : sha256Hex(digest)
  return `intent-${hex.slice(0, 48)}`
}
