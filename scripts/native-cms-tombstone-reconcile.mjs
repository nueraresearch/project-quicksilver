#!/usr/bin/env node
/**
 * Deletion evidence and native tombstone reconciliation for the native CMS.
 *
 * This is the §5.6 / ADR 0004 gate. It compares a frozen source baseline, the
 * current export, immutable deletion/creation evidence, native tombstone events
 * and (for restored records) content audit events. It never writes to the
 * content plane; it only reports counts and classifications.
 *
 *   reconcile --baseline <baseline.jsonl> --current <current.jsonl>
 *             --deletions <deletions.jsonl> --tombstones <native-tombstones.jsonl>
 *             [--creations <creations.jsonl>] [--audit <audit-events.jsonl>]
 *             [--scope <baseline-scope.json>] [--current-scope <scope.json>]
 *             [--json]
 *
 * Baseline/current records need `_id`, `_type` and an explicit `tenantId`.
 * Each deletion evidence record needs `deletionId`, `documentId`,
 * `documentType`, `tenantId`, `deletedAt`, `deletedBy`, `source`,
 * `preDeleteDigest`, `tombstoneDigest`, `reason`, `evidenceRef`, `recordedAt`
 * and `recordedBy`. `source` must be sanity-history, operator-confirmed or
 * retention-policy; export-diff is never evidence. `tombstoneDigest` is
 * verified against SHA-256 of the canonical object `{documentId, tenantId,
 * preDeleteDigest, deletedAt, deletedBy, reason, source}`.
 *
 * Exit: 0 verified pass only when every blocker count is zero · 1 reconciliation
 * blockers or digest/audit/tombstone disagreement · 2 invalid input.
 * This does not fetch Sanity history and does not apply tombstones.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

import { legacySanitySelection } from '../quicksilver/engine/entityDirectory.ts'

const DELETION_SOURCES = new Set(['sanity-history', 'operator-confirmed', 'retention-policy'])
const TOMBSTONE_STATES = new Set(['deleted', 'restored'])
const AUDIT_EVENTS = new Set([
  'content.delete.requested',
  'content.delete.applied',
  'content.restore.requested',
  'content.restored',
  'content.purge.requested',
  'content.purged',
])
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/

class ReconcileInputError extends Error {}

function fail(message) {
  throw new ReconcileInputError(message)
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

function recordDigest(record) {
  return sha256Hex(JSON.stringify(canonical(record)))
}

function evidenceTombstoneDigest(evidence) {
  return sha256Hex(
    JSON.stringify(
      canonical({
        documentId: evidence.documentId,
        tenantId: evidence.tenantId,
        preDeleteDigest: evidence.preDeleteDigest,
        deletedAt: evidence.deletedAt,
        deletedBy: evidence.deletedBy,
        reason: evidence.reason,
        source: evidence.source,
      }),
    ),
  )
}

function normalizeDigest(value, at) {
  if (typeof value !== 'string') fail(`${at} must be a SHA-256 digest`)
  const match = /^(?:sha256:)?([0-9a-f]{64})$/.exec(value)
  if (!match) fail(`${at} must be a SHA-256 digest`)
  return match[1]
}

function requireString(record, field, at) {
  const value = record[field]
  if (!isNonEmptyString(value)) fail(`${at} needs a non-empty ${field}`)
  return value
}

function requireTimestamp(record, field, at) {
  const value = record[field]
  if (typeof value !== 'string' || !ISO_TIMESTAMP.test(value) || Number.isNaN(Date.parse(value))) {
    fail(`${at} ${field} must be an ISO-8601 timestamp with a timezone`)
  }
  return { value, ms: Date.parse(value) }
}

function optionalDigest(record, field, at) {
  const value = record[field]
  if (value === undefined || value === null || value === '') return null
  return normalizeDigest(value, `${at} ${field}`)
}

function byCodeUnit(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function keyOf(tenantId, documentId) {
  return `${tenantId}\u0000${documentId}`
}

function readRaw(file, label) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    fail(`cannot read ${label} ${file}: ${error.code === 'ENOENT' ? 'does not exist' : error.code ?? 'unreadable'}`)
  }
  if (!raw.trim()) fail(`${label} is empty: ${file}`)
  return raw
}

function loadJsonl(file, label, { allowEmpty = false } = {}) {
  if (!existsSync(file)) fail(`${label} does not exist: ${file}`)
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    fail(`cannot read ${label} ${file}: ${error.code ?? 'unreadable'}`)
  }
  if (!raw.trim()) {
    if (allowEmpty) return []
    fail(`${label} is empty: ${file}`)
  }
  const records = []
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    let record
    try {
      record = JSON.parse(line)
    } catch (error) {
      fail(`${file}:${index + 1} is not valid JSON: ${error.message}`)
    }
    if (!isObject(record)) fail(`${file}:${index + 1} must be a JSON object`)
    records.push(record)
  }
  if (records.length === 0 && !allowEmpty) fail(`${label} is empty: ${file}`)
  return records
}

function loadDataset(file, label) {
  const records = loadJsonl(file, label)
  const map = new Map()
  const byDocument = new Map()
  for (const [index, record] of records.entries()) {
    const at = `${label} record ${index + 1}`
    if (!isNonEmptyString(record._id)) fail(`${at} needs a non-empty _id`)
    if (!isNonEmptyString(record._type)) fail(`${at} (${record._id}) needs a non-empty _type`)
    if (!isNonEmptyString(record.tenantId)) fail(`${at} (${record._id}) needs an explicit tenantId`)
    if (record.tenantId === 'unresolved') fail(`${at} (${record._id}) has unresolved tenantId; resolve ownership before reconciliation`)
    const key = keyOf(record.tenantId, record._id)
    if (map.has(key)) fail(`${label} repeats ${record.tenantId}/${record._id}`)
    const item = {
      id: record._id,
      tenantId: record.tenantId,
      type: record._type,
      digest: recordDigest(record),
      record,
    }
    map.set(key, item)
    if (!byDocument.has(record._id)) byDocument.set(record._id, new Set())
    byDocument.get(record._id).add(record.tenantId)
  }
  if (map.size === 0) fail(`${label} contains no records`)
  return { records: map, byDocument, count: records.length }
}

function loadScope(file, label) {
  if (!file) return null
  const raw = readRaw(file, label)
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`)
  }
  if (!isObject(parsed)) fail(`${label} must be a JSON object`)
  let exportStartedAtMs = null
  if (parsed.exportStartedAt !== undefined) {
    const timestamp = requireTimestamp(parsed, 'exportStartedAt', label)
    exportStartedAtMs = timestamp.ms
  }
  for (const field of ['projectId', 'dataset', 'draftPolicy']) {
    if (parsed[field] !== undefined && typeof parsed[field] !== 'string') fail(`${label} ${field} must be a string`)
  }
  if (parsed.scopeTypes !== undefined && (!Array.isArray(parsed.scopeTypes) || parsed.scopeTypes.some((value) => typeof value !== 'string'))) {
    fail(`${label} scopeTypes must be an array of strings`)
  }
  return { ...parsed, exportStartedAtMs }
}

function loadDeletions(file, baselineStartMs) {
  const records = loadJsonl(file, 'deletion evidence', { allowEmpty: true })
  const all = []
  const eligible = []
  const preBaseline = []
  const seen = new Set()
  for (const [index, record] of records.entries()) {
    const at = `deletion evidence record ${index + 1}`
    const deletionId = record.deletionId ?? record.evidenceId ?? record.id
    if (!isNonEmptyString(deletionId)) fail(`${at} needs a non-empty deletionId`)
    if (seen.has(deletionId)) fail(`deletion evidence repeats deletionId ${deletionId}`)
    seen.add(deletionId)
    const documentId = requireString(record, 'documentId', at)
    const documentType = requireString(record, 'documentType', at)
    const tenantId = requireString(record, 'tenantId', at)
    if (tenantId === 'unresolved') fail(`${at} (${deletionId}) has unresolved tenantId; tenant-specific deletion claims need an explicit tenant`)
    const deletedAt = requireTimestamp(record, 'deletedAt', at)
    const deletedBy = requireString(record, 'deletedBy', at)
    const source = requireString(record, 'source', at)
    if (!DELETION_SOURCES.has(source)) fail(`${at} (${deletionId}) has invalid source ${source}; export-diff and self-asserted diffs are not evidence`)
    if (deletedBy === 'unknown' && source !== 'operator-confirmed') fail(`${at} (${deletionId}) deletedBy unknown needs operator-confirmed source and confirmation`)
    const preDeleteDigest = normalizeDigest(record.preDeleteDigest, `${at} preDeleteDigest`)
    const tombstoneDigest = normalizeDigest(record.tombstoneDigest, `${at} tombstoneDigest`)
    const reason = requireString(record, 'reason', at)
    const evidenceRef = requireString(record, 'evidenceRef', at)
    const recordedAt = requireTimestamp(record, 'recordedAt', at)
    const recordedBy = requireString(record, 'recordedBy', at)
    if (record.preDeleteRev !== undefined && record.preDeleteRev !== null && typeof record.preDeleteRev !== 'string') {
      fail(`${at} preDeleteRev must be a string or null`)
    }
    const item = {
      deletionId,
      documentId,
      documentType,
      tenantId,
      deletedAt: deletedAt.value,
      deletedAtMs: deletedAt.ms,
      deletedBy,
      source,
      preDeleteDigest,
      tombstoneDigest,
      preDeleteRev: record.preDeleteRev ?? null,
      reason,
      evidenceRef,
      recordedAt: recordedAt.value,
      recordedAtMs: recordedAt.ms,
      recordedBy,
      index,
    }
    item.tombstoneDigestValid = evidenceTombstoneDigest(item) === item.tombstoneDigest
    all.push(item)
    if (baselineStartMs !== null && item.deletedAtMs < baselineStartMs) preBaseline.push(item)
    else eligible.push(item)
  }
  return { all, eligible, preBaseline }
}

function loadCreations(file) {
  if (!file) return new Map()
  const records = loadJsonl(file, 'creation evidence', { allowEmpty: true })
  const map = new Map()
  const seen = new Set()
  for (const [index, record] of records.entries()) {
    const at = `creation evidence record ${index + 1}`
    const creationId = record.creationId ?? record.evidenceId ?? record.id
    if (!isNonEmptyString(creationId)) fail(`${at} needs a non-empty creationId`)
    if (seen.has(creationId)) fail(`creation evidence repeats creationId ${creationId}`)
    seen.add(creationId)
    const documentId = requireString(record, 'documentId', at)
    const documentType = requireString(record, 'documentType', at)
    const tenantId = requireString(record, 'tenantId', at)
    if (tenantId === 'unresolved') fail(`${at} (${creationId}) has unresolved tenantId`)
    const createdAt = requireTimestamp(record, 'createdAt', at)
    const source = requireString(record, 'source', at)
    const initialDigest = normalizeDigest(record.initialDigest ?? record.digest ?? record.creationDigest, `${at} initialDigest`)
    const key = keyOf(tenantId, documentId)
    if (map.has(key)) fail(`creation evidence repeats ${tenantId}/${documentId}`)
    map.set(key, {
      creationId,
      documentId,
      documentType,
      tenantId,
      createdAt: createdAt.value,
      createdAtMs: createdAt.ms,
      initialDigest,
      source,
      index,
    })
  }
  return map
}

function loadTombstones(file) {
  const records = loadJsonl(file, 'native tombstones', { allowEmpty: true })
  const seen = new Set()
  const groups = new Map()
  let eventCount = 0
  for (const [index, record] of records.entries()) {
    const at = `tombstone event ${index + 1}`
    const tombstoneId = requireString(record, 'tombstoneId', at)
    if (seen.has(tombstoneId)) fail(`native tombstones repeat tombstoneId ${tombstoneId}`)
    seen.add(tombstoneId)
    const tenantId = requireString(record, 'tenantId', at)
    const documentId = requireString(record, 'documentId', at)
    const documentType = requireString(record, 'documentType', at)
    const state = requireString(record, 'state', at)
    if (!TOMBSTONE_STATES.has(state)) fail(`${at} state must be deleted or restored`)
    const deletedAt = requireTimestamp(record, 'deletedAt', at)
    const deletedBy = requireString(record, 'deletedBy', at)
    const deletionReason = requireString(record, 'deletionReason', at)
    const deletionSource = requireString(record, 'deletionSource', at)
    const preDeleteDigest = normalizeDigest(record.preDeleteDigest, `${at} preDeleteDigest`)
    const tombstoneDigest = normalizeDigest(record.tombstoneDigest, `${at} tombstoneDigest`)
    const previousEventDigest = optionalDigest(record, 'previousEventDigest', at)
    if (record.preDeleteRev !== undefined && record.preDeleteRev !== null && typeof record.preDeleteRev !== 'string') {
      fail(`${at} preDeleteRev must be a string or null`)
    }
    let restoredAt = null
    let restoredBy = null
    let approvalId = null
    if (state === 'restored') {
      restoredAt = requireTimestamp(record, 'restoredAt', at)
      restoredBy = requireString(record, 'restoredBy', at)
      approvalId = requireString(record, 'approvalId', at)
    } else if (record.approvalId !== undefined && record.approvalId !== null && typeof record.approvalId !== 'string') {
      fail(`${at} approvalId must be a string or null`)
    }
    const event = {
      tombstoneId,
      tenantId,
      documentId,
      documentType,
      state,
      deletedAt: deletedAt.value,
      deletedAtMs: deletedAt.ms,
      deletedBy,
      deletionReason,
      deletionSource,
      preDeleteRev: record.preDeleteRev ?? null,
      preDeleteDigest,
      tombstoneDigest,
      previousEventDigest,
      restoredAt: restoredAt?.value ?? null,
      restoredAtMs: restoredAt?.ms ?? null,
      restoredBy,
      approvalId,
      index,
    }
    const key = keyOf(tenantId, documentId)
    if (!groups.has(key)) groups.set(key, { key, tenantId, documentId, documentType, events: [], latest: null })
    const group = groups.get(key)
    if (group.documentType !== documentType) fail(`native tombstones disagree on documentType for ${tenantId}/${documentId}`)
    group.events.push(event)
    eventCount += 1
  }
  for (const group of groups.values()) {
    group.latest = group.events[group.events.length - 1]
  }
  return { groups, eventCount }
}

function loadAudit(file) {
  if (!file) return new Map()
  const records = loadJsonl(file, 'content audit events', { allowEmpty: true })
  const byKey = new Map()
  const seen = new Set()
  for (const [index, record] of records.entries()) {
    const at = `audit event ${index + 1}`
    const eventId = requireString(record, 'eventId', at)
    if (seen.has(eventId)) fail(`audit events repeat eventId ${eventId}`)
    seen.add(eventId)
    const eventName = record.event ?? record.eventType
    if (!isNonEmptyString(eventName) || !AUDIT_EVENTS.has(eventName)) {
      fail(`${at} (${eventId}) has unknown event name ${String(eventName)}`)
    }
    const tenantId = requireString(record, 'tenantId', at)
    const documentId = requireString(record, 'documentId', at)
    const documentType = requireString(record, 'documentType', at)
    const occurredAt = requireTimestamp({ at: record.occurredAt ?? record.at ?? record.timestamp }, 'at', at)
    const actor = requireString(record, 'actor', at)
    const actorKind = requireString(record, 'actorKind', at)
    const correlationId = requireString(record, 'correlationId', at)
    const beforeDigest = optionalDigest(record, 'beforeDigest', at)
    const afterDigest = optionalDigest(record, 'afterDigest', at)
    if (record.approvalId !== undefined && record.approvalId !== null && typeof record.approvalId !== 'string') {
      fail(`${at} approvalId must be a string or null`)
    }
    if (record.tombstoneDigest !== undefined && record.tombstoneDigest !== null) {
      normalizeDigest(record.tombstoneDigest, `${at} tombstoneDigest`)
    }
    const item = {
      eventId,
      eventName,
      tenantId,
      documentId,
      documentType,
      occurredAt: occurredAt.value,
      occurredAtMs: occurredAt.ms,
      actor,
      actorKind,
      correlationId,
      beforeDigest,
      afterDigest,
      approvalId: record.approvalId ?? null,
      tombstoneId: typeof record.tombstoneId === 'string' ? record.tombstoneId : null,
      tombstoneDigest: record.tombstoneDigest ? normalizeDigest(record.tombstoneDigest, `${at} tombstoneDigest`) : null,
      index,
    }
    const key = keyOf(tenantId, documentId)
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(item)
  }
  return byKey
}

function parseOptions(args, allowed, flags = new Set()) {
  const options = {}
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    if (!allowed.has(key)) fail(`unknown option --${key}`)
    if (Object.hasOwn(options, key)) fail(`duplicate option --${key}`)
    if (flags.has(key)) {
      options[key] = true
      continue
    }
    const value = args[index + 1]
    if (!value || value.startsWith('--')) fail(`missing value for --${key}`)
    options[key] = value
    index += 1
  }
  return options
}

function main() {
  const legacySelector = legacySanitySelection(process.env)
  if (legacySelector !== null) {
    fail(`${legacySelector}=sanity is retired; tombstone reconciliation uses local evidence files only.`)
  }
  const argv = process.argv.slice(2)
  if (argv[0] !== 'reconcile') fail('usage: reconcile --baseline ... --current ... --deletions ... --tombstones ...')
  const options = parseOptions(
    argv.slice(1),
    new Set(['baseline', 'current', 'deletions', 'tombstones', 'creations', 'audit', 'scope', 'current-scope', 'json']),
    new Set(['json']),
  )
  for (const required of ['baseline', 'current', 'deletions', 'tombstones']) {
    if (!options[required]) fail(`reconcile needs --${required}`)
  }

  const scope = loadScope(options.scope, 'baseline scope')
  const currentScope = loadScope(options['current-scope'], 'current scope')
  if ((scope === null) !== (currentScope === null)) fail('--scope and --current-scope must be provided together so scope changes fail closed')
  const baselineStartMs = scope?.exportStartedAtMs ?? null
  const baseline = loadDataset(options.baseline, 'baseline')
  const current = loadDataset(options.current, 'current export')
  const deletions = loadDeletions(options.deletions, baselineStartMs)
  const creations = loadCreations(options.creations)
  const tombstones = loadTombstones(options.tombstones)
  const auditByKey = loadAudit(options.audit)

  const counts = {
    active: 0,
    created: 0,
    deleted: 0,
    createdThenDeleted: 0,
    restored: 0,
    preBaseline: deletions.preBaseline.length,
    scopeExcluded: 0,
    unexplainedMissing: 0,
    unexpectedDeletions: 0,
    restoredMissing: 0,
    restoreAuditMismatches: 0,
    resurrected: 0,
    tombstoneMismatches: 0,
    changed: 0,
    unexplainedExtras: 0,
    creationGaps: 0,
    duplicateTombstones: 0,
    crossTenant: 0,
  }
  const issues = {}
  const addIssue = (bucket, message) => {
    counts[bucket] += 1
    if (!issues[bucket]) issues[bucket] = []
    if (issues[bucket].length < 20) issues[bucket].push(message)
  }

  if (scope && currentScope) {
    const volatileScopeFields = new Set([
      'exportStartedAt',
      'exportStartedAtMs',
      'exportTime',
      'exportedAt',
      'generatedAt',
      'counts',
      'exportedCount',
      'recordCount',
      'recordCounts',
      'scopeDigest',
    ])
    const comparable = (value) => {
      const result = {}
      for (const key of Object.keys(value).sort(byCodeUnit)) {
        if (volatileScopeFields.has(key)) continue
        result[key] = canonical(value[key])
      }
      return result
    }
    const left = comparable(scope)
    const right = comparable(currentScope)
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      const changed = [...new Set([...Object.keys(left), ...Object.keys(right)])]
        .filter((key) => JSON.stringify(left[key]) !== JSON.stringify(right[key]))
        .sort(byCodeUnit)
      addIssue('scopeExcluded', `baseline and current export scope differ on ${changed.join(', ') || 'scope fields'}`)
    }
  }

  for (const evidence of deletions.eligible) {
    if (!evidence.tombstoneDigestValid) {
      addIssue('tombstoneMismatches', `deletion evidence ${evidence.deletionId} tombstoneDigest does not match its canonical fields`)
    }
  }

  const checkCrossTenant = (tenantId, documentId, source) => {
    const collisions = []
    for (const [label, dataset] of [['baseline', baseline], ['current', current]]) {
      const tenants = dataset.byDocument.get(documentId)
      if (tenants && [...tenants].some((other) => other !== tenantId)) collisions.push(label)
    }
    if (collisions.length) {
      addIssue('crossTenant', `${source} for ${tenantId}/${documentId} collides with another tenant in ${collisions.join(' and ')}`)
    }
  }
  for (const deletion of deletions.all) checkCrossTenant(deletion.tenantId, deletion.documentId, `deletion evidence ${deletion.deletionId}`)
  for (const creation of creations.values()) checkCrossTenant(creation.tenantId, creation.documentId, `creation evidence ${creation.creationId}`)

  for (const group of tombstones.groups.values()) {
    checkCrossTenant(group.tenantId, group.documentId, 'native tombstone')
    const events = group.events
    for (let index = 1; index < events.length; index += 1) {
      const previous = events[index - 1]
      const event = events[index]
      if (event.previousEventDigest !== previous.tombstoneDigest) {
        addIssue('tombstoneMismatches', `tombstone chain for ${group.tenantId}/${group.documentId} breaks at ${event.tombstoneId}`)
      }
      if (event.state === previous.state) {
        addIssue('duplicateTombstones', `native tombstone for ${group.tenantId}/${group.documentId} repeats state ${event.state} without a transition`)
      }
    }
    if (group.latest.state === 'restored') {
      const previous = events[events.length - 2]
      if (!previous || previous.state !== 'deleted') {
        addIssue('tombstoneMismatches', `restored tombstone for ${group.tenantId}/${group.documentId} has no preceding deleted event`)
      } else if (group.latest.preDeleteDigest !== previous.preDeleteDigest) {
        addIssue('tombstoneMismatches', `restored tombstone for ${group.tenantId}/${group.documentId} changes preDeleteDigest`)
      }
    }
  }

  const eligibleByKey = new Map()
  const preBaselineKeys = new Set()
  for (const deletion of deletions.eligible) {
    const key = keyOf(deletion.tenantId, deletion.documentId)
    if (!eligibleByKey.has(key)) eligibleByKey.set(key, [])
    eligibleByKey.get(key).push(deletion)
  }
  for (const list of eligibleByKey.values()) list.sort((left, right) => left.deletedAtMs - right.deletedAtMs || left.index - right.index)
  for (const deletion of deletions.preBaseline) preBaselineKeys.add(keyOf(deletion.tenantId, deletion.documentId))

  const latestDeletion = (key) => {
    const list = eligibleByKey.get(key)
    return list && list.length ? list[list.length - 1] : null
  }
  const tombstoneMatches = (latest, evidence, documentType) =>
    Boolean(latest) &&
    latest.state === 'deleted' &&
    latest.tenantId === evidence.tenantId &&
    latest.documentId === evidence.documentId &&
    latest.documentType === evidence.documentType &&
    latest.documentType === documentType &&
    latest.deletedAtMs === evidence.deletedAtMs &&
    latest.deletedBy === evidence.deletedBy &&
    latest.deletionReason === evidence.reason &&
    latest.deletionSource === evidence.source &&
    latest.preDeleteDigest === evidence.preDeleteDigest &&
    latest.tombstoneDigest === evidence.tombstoneDigest

  const restoreAuditValid = (group, currentRecord) => {
    const events = group.events
    const latest = group.latest
    const previous = events[events.length - 2]
    if (!previous || previous.state !== 'deleted') return { ok: false, reason: 'no preceding deletion event' }
    const audits = (auditByKey.get(group.key) ?? []).filter(
      (event) => event.occurredAtMs >= previous.deletedAtMs && event.occurredAtMs <= latest.restoredAtMs,
    )
    const deleteApplied = audits.filter(
      (event) =>
        event.eventName === 'content.delete.applied' &&
        ((event.tombstoneId !== null && event.tombstoneId === previous.tombstoneId) ||
          (event.tombstoneDigest !== null && event.tombstoneDigest === previous.tombstoneDigest)),
    )
    const requests = audits.filter((event) => event.eventName === 'content.restore.requested')
    const restoredEvents = audits.filter((event) => event.eventName === 'content.restored')
    if (deleteApplied.length !== 1) return { ok: false, reason: 'missing or duplicate content.delete.applied audit event' }
    if (requests.length !== 1) return { ok: false, reason: 'missing or duplicate content.restore.requested audit event' }
    if (restoredEvents.length !== 1) return { ok: false, reason: 'missing or duplicate content.restored audit event' }
    const deletedAudit = deleteApplied[0]
    const request = requests[0]
    const restored = restoredEvents[0]
    const matchesTarget = (event) =>
      event.tenantId === group.tenantId &&
      event.documentId === group.documentId &&
      event.documentType === latest.documentType &&
      event.documentType === currentRecord.type
    if (!matchesTarget(deletedAudit) || !matchesTarget(request) || !matchesTarget(restored)) {
      return { ok: false, reason: 'restore audit tenant, document or type disagrees with the tombstone' }
    }
    if (deletedAudit.occurredAtMs !== previous.deletedAtMs) return { ok: false, reason: 'delete audit timestamp disagrees with the tombstone' }
    if (restored.occurredAtMs !== latest.restoredAtMs) return { ok: false, reason: 'restore audit timestamp disagrees with the tombstone' }
    if (request.occurredAtMs < deletedAudit.occurredAtMs || restored.occurredAtMs < request.occurredAtMs) {
      return { ok: false, reason: 'restore audit events are out of order' }
    }
    if (restored.actor !== latest.restoredBy) return { ok: false, reason: 'restore actor disagrees with the tombstone' }
    if (request.actorKind !== 'human' || restored.actorKind !== 'human') return { ok: false, reason: 'restore audit actor must be human' }
    if (!latest.approvalId || request.approvalId !== latest.approvalId || restored.approvalId !== latest.approvalId) {
      return { ok: false, reason: 'restore approval reference disagrees with the tombstone' }
    }
    if (request.correlationId !== restored.correlationId) return { ok: false, reason: 'restore audit correlationId differs between request and restored' }
    if (restored.afterDigest === null || restored.afterDigest !== currentRecord.digest) {
      return { ok: false, reason: 'restored audit afterDigest disagrees with the current record digest' }
    }
    if (restored.beforeDigest !== null && restored.beforeDigest !== previous.tombstoneDigest) {
      return { ok: false, reason: 'restored audit beforeDigest disagrees with the tombstone digest' }
    }
    if (request.beforeDigest !== null && request.beforeDigest !== previous.tombstoneDigest) {
      return { ok: false, reason: 'restore request beforeDigest disagrees with the tombstone digest' }
    }
    if (deletedAudit.beforeDigest !== null && deletedAudit.beforeDigest !== previous.preDeleteDigest) {
      return { ok: false, reason: 'delete audit beforeDigest disagrees with the pre-delete digest' }
    }
    if (deletedAudit.afterDigest !== null && deletedAudit.afterDigest !== previous.tombstoneDigest) {
      return { ok: false, reason: 'delete audit afterDigest disagrees with the tombstone digest' }
    }
    return { ok: true, reason: null }
  }

  const keys = new Set([
    ...baseline.records.keys(),
    ...current.records.keys(),
    ...eligibleByKey.keys(),
    ...creations.keys(),
    ...tombstones.groups.keys(),
  ])
  for (const key of [...keys].sort(byCodeUnit)) {
    const baselineRecord = baseline.records.get(key)
    const currentRecord = current.records.get(key)
    const creation = creations.get(key)
    const evidence = latestDeletion(key)
    const group = tombstones.groups.get(key)
    const latest = group?.latest ?? null
    const label = `${baselineRecord?.tenantId ?? currentRecord?.tenantId ?? evidence?.tenantId ?? group?.tenantId}/${baselineRecord?.id ?? currentRecord?.id ?? evidence?.documentId ?? group?.documentId}`

    if (latest?.state === 'deleted' && currentRecord) {
      addIssue('resurrected', `${label} is present in the current export while its latest tombstone is deleted`)
      continue
    }
    if (latest?.state === 'restored') {
      if (!currentRecord) {
        addIssue('restoredMissing', `${label} has a restored tombstone but is absent from the current export`)
        continue
      }
      const audit = restoreAuditValid(group, currentRecord)
      if (!audit.ok) {
        addIssue('restoreAuditMismatches', `${label}: ${audit.reason}`)
        continue
      }
      counts.restored += 1
      continue
    }
    if (baselineRecord && currentRecord) {
      if (baselineRecord.digest !== currentRecord.digest) {
        addIssue('changed', `${label} is present on both sides with a changed digest`)
        continue
      }
      if (evidence) {
        addIssue('unexpectedDeletions', `${label} has deletion evidence but is active in the current export`)
        continue
      }
      counts.active += 1
      continue
    }
    if (baselineRecord && !currentRecord) {
      if (!evidence) {
        addIssue('unexplainedMissing', `${label} is absent from the current export with no eligible deletion evidence`)
        continue
      }
      if (evidence.documentType !== baselineRecord.type || evidence.preDeleteDigest !== baselineRecord.digest) {
        addIssue('unexplainedMissing', `${label} deletion evidence does not match the baseline type and pre-delete digest`)
        continue
      }
      if (!evidence.tombstoneDigestValid) continue
      if (!tombstoneMatches(latest, evidence, baselineRecord.type)) {
        addIssue('tombstoneMismatches', `${label} has no matching latest deleted native tombstone (tenant, type or digests differ)`)
        continue
      }
      counts.deleted += 1
      continue
    }
    if (!baselineRecord && currentRecord) {
      if (evidence) {
        addIssue('unexpectedDeletions', `${label} is present and active with deletion evidence and no restore`)
        continue
      }
      const creationValid =
        creation &&
        creation.tenantId === currentRecord.tenantId &&
        creation.documentId === currentRecord.id &&
        creation.documentType === currentRecord.type &&
        (baselineStartMs === null || creation.createdAtMs >= baselineStartMs)
      if (creationValid) {
        counts.created += 1
        continue
      }
      addIssue('unexplainedExtras', `${label} is a current-only record with no valid post-baseline creation record`)
      continue
    }
    // Absent from both exports: a created-then-deleted record or a stray tombstone.
    if (evidence) {
      if (!creation) {
        addIssue('unexpectedDeletions', `${label} has deletion evidence but no baseline or creation record`)
        continue
      }
      const creationValid =
        creation.tenantId === evidence.tenantId &&
        creation.documentId === evidence.documentId &&
        creation.documentType === evidence.documentType &&
        (baselineStartMs === null || creation.createdAtMs >= baselineStartMs)
      if (!creationValid) {
        addIssue('unexpectedDeletions', `${label} deletion evidence has no valid post-baseline creation record`)
        continue
      }
      if (evidence.preDeleteDigest !== creation.initialDigest) {
        addIssue('tombstoneMismatches', `${label} preDeleteDigest does not match the creation digest`)
        continue
      }
      if (!evidence.tombstoneDigestValid) continue
      if (!tombstoneMatches(latest, evidence, creation.documentType)) {
        addIssue('tombstoneMismatches', `${label} created-then-deleted record has no matching latest deleted tombstone`)
        continue
      }
      counts.createdThenDeleted += 1
      continue
    }
    if (creation) {
      addIssue('creationGaps', `${label} has a post-baseline creation record but is absent from the current export without deletion evidence`)
      continue
    }
    if (group) {
      if (preBaselineKeys.has(key)) continue
      addIssue('tombstoneMismatches', `${label} has a native tombstone without baseline, current, creation or eligible deletion evidence`)
    }
  }

  const blockers = {
    unexplainedMissing: counts.unexplainedMissing,
    unexpectedDeletions: counts.unexpectedDeletions,
    restoredMissing: counts.restoredMissing,
    restoreAuditMismatches: counts.restoreAuditMismatches,
    resurrected: counts.resurrected,
    tombstoneMismatches: counts.tombstoneMismatches,
    changed: counts.changed,
    unexplainedExtras: counts.unexplainedExtras,
    creationGaps: counts.creationGaps,
    duplicateTombstones: counts.duplicateTombstones,
    scopeExcluded: counts.scopeExcluded,
    crossTenant: counts.crossTenant,
  }
  const blockerTotal = Object.values(blockers).reduce((sum, value) => sum + value, 0)
  const ok = blockerTotal === 0
  const latestStates = [...tombstones.groups.values()].reduce(
    (acc, group) => {
      acc[group.latest.state] += 1
      return acc
    },
    { deleted: 0, restored: 0 },
  )

  if (options.json) {
    console.log(JSON.stringify({
      ok,
      baselineCount: baseline.count,
      currentCount: current.count,
      deletions: { total: deletions.all.length, eligible: deletions.eligible.length, preBaseline: deletions.preBaseline.length },
      creationCount: creations.size,
      tombstoneEvents: tombstones.eventCount,
      tombstoneGroups: tombstones.groups.size,
      latestTombstones: latestStates,
      counts,
      blockers,
      blockerTotal,
      issues,
    }, null, 2))
    return ok ? 0 : 1
  }

  console.log('TOMBSTONE RECONCILIATION')
  console.log(`baseline: ${baseline.count} record(s)`)
  console.log(`current: ${current.count} record(s)`)
  console.log(`deletions: ${deletions.all.length} record(s) (${deletions.eligible.length} eligible, ${deletions.preBaseline.length} pre-baseline excluded)`)
  console.log(`creations: ${creations.size} record(s)`)
  console.log(`tombstones: ${tombstones.eventCount} event(s) across ${tombstones.groups.size} key(s) (${latestStates.deleted} latest deleted, ${latestStates.restored} latest restored)`)
  console.log(`classifications: active ${counts.active}, created ${counts.created}, deleted ${counts.deleted}, created_then_deleted ${counts.createdThenDeleted}, restored ${counts.restored}, pre_baseline ${counts.preBaseline}`)
  console.log(`blockers: unexplained_missing ${counts.unexplainedMissing}, unexpected_deletion ${counts.unexpectedDeletions}, restored_missing ${counts.restoredMissing}, restore_audit_mismatch ${counts.restoreAuditMismatches}, resurrected ${counts.resurrected}, tombstone_mismatch ${counts.tombstoneMismatches}, changed ${counts.changed}, unexplained_extra ${counts.unexplainedExtras}, creation_gap ${counts.creationGaps}, duplicate_tombstone ${counts.duplicateTombstones}, scope_excluded ${counts.scopeExcluded}, cross_tenant ${counts.crossTenant}`)
  for (const [bucket, list] of Object.entries(issues)) {
    for (const message of list) console.log(`  - ${bucket}: ${message}`)
  }
  if (ok) {
    console.log(`TOMBSTONE RECONCILIATION OK: ${counts.active + counts.created + counts.deleted + counts.createdThenDeleted + counts.restored + counts.preBaseline} classified record(s), 0 blockers.`)
  } else {
    console.log(`TOMBSTONE RECONCILIATION FAILED: ${blockerTotal} blocker(s). This is not a pass; cutover stays blocked.`)
  }
  return ok ? 0 : 1
}

try {
  process.exitCode = main()
} catch (error) {
  if (error instanceof ReconcileInputError) {
    console.error(`TOMBSTONE RECONCILIATION FAILED (input): ${error.message}`)
    console.error('This is not a pass.')
    process.exit(2)
  }
  throw error
}
