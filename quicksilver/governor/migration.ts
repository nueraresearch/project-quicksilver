/**
 * Gate 1 storage migration (Phase 2 storage foundation, step 3).
 *
 * Copies existing Gate 1 governor records and audit history into the new
 * locked `stateDir` without changing originals. Originals are never moved,
 * deleted, overwritten, or discarded. Migration only reads source files and
 * writes new target files inside `stateDir`.
 *
 * Commit point: `<stateDir>/gate1-migration.receipt.json`. It is written only
 * after publish and target verification. Partial target data or staging left
 * by an interrupted run is never cleaned automatically and is refused on
 * rerun and classified as ambiguous at startup.
 *
 * Source quiescence is operator-backed. The target lock does not protect the
 * source. The declaration at `<stateDir>/gate1-migration.input.json` must name
 * either `stopped-writer` (with the stop time) or `exclusive-snapshot` (with
 * the snapshot identity).
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeSync,
  type Stats,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { fieldsDigestOf, isValidAppliedWriteToken } from '../repository/index.ts'
import { errorMessage, isPlainObject, QuicksilverRefusal, refuse } from '../utils/refusal.ts'
import { ONTOLOGY_TYPES, RECORD_ID_PATTERN, type OntologyType } from '../utils/types.ts'
import {
  GOVERNOR_AUDIT_GENESIS,
  verifyAuditReadOnly,
  type GovernorAuditVerification,
} from './audit.ts'
import { canonicalJson, sha256Hex } from './canonical.ts'
import { GOVERNOR_TENANT_ID } from './types.ts'

export const MIGRATION_INPUT_SCHEMA = 'gate1-migration-input-v1'
export const MIGRATION_RECEIPT_VERSION = 'gate1-migration-receipt-v1'
export const GATE1_MIGRATION_BASELINE = '4575de65757247f553d0a6ae9f62e1bc1186c4a1'

export interface GovernorMigrationConfig {
  dataDir: string
  operatorDataDir?: string
  governor?: {
    auditPath?: string
  }
}

export interface GovernorStoragePaths {
  dataDir: string
  operatorDataDir: string
  stateDir: string
  recordsDir: string
  auditPath: string
  headPath: string
  failurePath: string
  recoveryLogPath: string
  recoveryHeadPath: string
  lockPath: string
  receiptPath: string
  inputPath: string
  stagingRoot: string
  sourceRecordsRoot: string
  defaultSourceAuditPath: string
}

export type MigrationQuiescence =
  | { mode: 'stopped-writer'; stoppedAt: string }
  | { mode: 'exclusive-snapshot'; snapshotId: string }

export interface MigrationInputDeclaration {
  schema: typeof MIGRATION_INPUT_SCHEMA
  sourceAudit: { kind: 'default'; path: null } | { kind: 'external'; path: string }
  quiescence: MigrationQuiescence
}

export interface MigrationInputRead {
  path: string
  sha256: string
  declaration: MigrationInputDeclaration
}

export type MigrationStage =
  | 'before-copy'
  | 'after-copy'
  | 'after-staged-verify'
  | 'before-publish'
  | 'after-publish'
  | 'receipt-write'

export interface MigrationFaultInput {
  stage: MigrationStage
  paths: GovernorStoragePaths
  runId: string
  stagingRunDir: string
}

export type MigrationFaultInjector = (input: MigrationFaultInput) => void | Error

export interface MigrationOptions {
  config: GovernorMigrationConfig
  clock?: () => Date
  fault?: MigrationFaultInjector
  baselineCommit?: string
}

export interface MigrationAuditSummary {
  valid: boolean
  errors: string[]
  entryCount: number
  headSequence: number
  headHash: string | null
}

export interface MigrationReceipt {
  markerVersion: typeof MIGRATION_RECEIPT_VERSION
  status: 'complete'
  runId: string
  startedAt: string
  completedAt: string
  baselineCommit: string
  sourcePaths: {
    dataDir: string
    operatorDataDir: string
    sourceRecordsRoot: string
    defaultSourceAuditPath: string
  }
  targetPaths: {
    stateDir: string
    recordsDir: string
    auditPath: string
    headPath: string
    failurePath: string
  }
  counts: Record<string, number>
  records: Array<{ type: string; id: string; sha256: string }>
  migrationInput: {
    path: string
    sha256: string
    schema: typeof MIGRATION_INPUT_SCHEMA
  }
  sourceQuiescence: MigrationQuiescence
  sourceManifestSha256: string
  auditConfig: {
    configuredPathAtMigration: string
    acceptedTargetPath: string
    sourceKind: 'default' | 'external'
    declaredSourcePath: string | null
    resolvedSourcePath: string
  }
  sourceAudit: {
    state: 'present' | 'absent'
    logPath: string
    headPath: string
    failurePath: string
    logSha256: string | null
    headSha256: string | null
    failureSha256: string | null
    entryCount: number
    headSequence: number
    headHash: string | null
  }
  targetAudit: {
    logPath: string
    headPath: string
    failurePath: string
    logSha256: string | null
    headSha256: string | null
    failureSha256: string | null
  }
  readOnlyVerification: {
    source: MigrationAuditSummary
    staged: MigrationAuditSummary
  }
}

export interface MigrationResult {
  status: 'migrated' | 'already-migrated'
  wrote: boolean
  receipt: MigrationReceipt
  receiptPath: string
  stagingRunDir?: string
}

export type GovernorMigrationStartupState = 'unmigrated' | 'fresh' | 'migrated' | 'ambiguous'

export interface GovernorMigrationStateReport {
  state: GovernorMigrationStartupState
  reasons: string[]
  receiptPath: string
  receipt?: MigrationReceipt
}

interface ParsedRecord {
  type: OntologyType
  id: string
  relativePath: string
  path: string
  sha256: string
  size: number
  tenantId: string
  fieldsDigest: string
  recordRev: number
  createdAt: string
  updatedAt: string
  hasToken: boolean
}

interface ManifestEntry {
  path: string
  kind: 'directory' | 'file' | 'symlink' | 'other'
  size: number
  mtimeMs: number
  sha256: string | null
}

interface AuditFileSnapshot {
  role: 'log' | 'head' | 'failure'
  path: string
  size: number
  mtimeMs: number
  sha256: string
}

interface SourceAuditSnapshot {
  state: 'present' | 'absent'
  logPath: string
  headPath: string
  failurePath: string
  logSha256: string | null
  headSha256: string | null
  failureSha256: string | null
  hasFailure: boolean
  entryCount: number
  headSequence: number
  headHash: string | null
  verification: MigrationAuditSummary
  files: AuditFileSnapshot[]
}

interface SourceManifest {
  recordsRoot: string
  records: ManifestEntry[]
  audit: {
    state: 'present' | 'absent'
    files: Array<{ role: 'log' | 'head' | 'failure'; path: string; size: number; mtimeMs: number; sha256: string }>
  }
}

// ---------------------------------------------------------------------------
// Path resolution and small filesystem helpers
// ---------------------------------------------------------------------------

export function resolveGovernorStoragePaths(config: GovernorMigrationConfig): GovernorStoragePaths {
  if (!isPlainObject(config) || typeof config.dataDir !== 'string' || config.dataDir.trim() === '') {
    refuse('invalid-input', 'Governor migration needs a host config with a dataDir.')
  }
  if (
    config.operatorDataDir !== undefined &&
    (typeof config.operatorDataDir !== 'string' || config.operatorDataDir.trim() === '')
  ) {
    refuse('invalid-input', 'Governor migration operatorDataDir must be a directory.')
  }
  if (
    config.governor !== undefined &&
    config.governor.auditPath !== undefined &&
    (typeof config.governor.auditPath !== 'string' || config.governor.auditPath.trim() === '')
  ) {
    refuse('invalid-input', 'Governor migration configured auditPath must be a file path.')
  }
  const dataDir = resolve(config.dataDir)
  const operatorDataDir = resolve(config.operatorDataDir ?? config.dataDir)
  const stateDir = join(operatorDataDir, 'governor-state')
  const auditPath = join(stateDir, 'governor-audit.jsonl')
  return {
    dataDir,
    operatorDataDir,
    stateDir,
    recordsDir: join(stateDir, 'records'),
    auditPath,
    headPath: `${auditPath}.head`,
    failurePath: `${auditPath}.integrity-failures`,
    recoveryLogPath: join(stateDir, 'recovery-log.jsonl'),
    recoveryHeadPath: join(stateDir, 'recovery-log.jsonl.head'),
    lockPath: join(stateDir, 'governor.lock'),
    receiptPath: join(stateDir, 'gate1-migration.receipt.json'),
    inputPath: join(stateDir, 'gate1-migration.input.json'),
    stagingRoot: join(stateDir, '.migration-staging'),
    sourceRecordsRoot: join(dataDir, 'governor'),
    defaultSourceAuditPath: join(operatorDataDir, 'governor-audit.jsonl'),
  }
}

function sha256Bytes(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function fsyncDirectorySync(path: string): void {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    fsyncSync(fd)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function lstatSafe(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    refuse('store-failure', `Could not inspect migration path ${path}: ${errorMessage(error)}`)
  }
}

function isInsideOrEqual(parent: string, candidate: string): boolean {
  const rel = relative(parent, candidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..'))
}

function isRefusal(error: unknown): error is QuicksilverRefusal {
  return error instanceof QuicksilverRefusal
}

function runFault(
  injector: MigrationFaultInjector | undefined,
  stage: MigrationStage,
  paths: GovernorStoragePaths,
  runId: string,
  stagingRunDir: string,
): void {
  if (injector === undefined) return
  const result = injector({ stage, paths, runId, stagingRunDir })
  if (result instanceof Error) {
    if (result instanceof QuicksilverRefusal) throw result
    refuse('store-failure', `Governor migration failed at ${stage}: ${result.message}`)
  }
}

function writeDurableFile(path: string, data: string | Uint8Array, mode = 0o600): void {
  const fd = openSync(path, 'wx', mode)
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  fsyncDirectorySync(dirname(path))
}

function ensureDirectory(path: string): void {
  const existing = lstatSafe(path)
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      refuse('store-failure', `Migration path is not a directory: ${path}`)
    }
    return
  }
  const parent = dirname(path)
  ensureDirectory(parent)
  mkdirSync(path, { mode: 0o700 })
  fsyncDirectorySync(parent)
  fsyncDirectorySync(path)
}

// ---------------------------------------------------------------------------
// Input declaration
// ---------------------------------------------------------------------------

function parseQuiescence(value: unknown): MigrationQuiescence {
  if (!isPlainObject(value)) refuse('invalid-input', 'The migration declaration needs a quiescence object.')
  for (const key of Object.keys(value)) {
    if (key !== 'mode' && key !== 'stoppedAt' && key !== 'snapshotId') {
      refuse('invalid-input', `The migration declaration quiescence has an unknown field ${key}.`)
    }
  }
  if (value.mode === 'stopped-writer') {
    if (typeof value.stoppedAt !== 'string' || value.stoppedAt.trim() === '' || Number.isNaN(Date.parse(value.stoppedAt))) {
      refuse('invalid-input', 'A stopped-writer quiescence declaration needs a valid stoppedAt timestamp.')
    }
    if (value.snapshotId !== undefined) {
      refuse('invalid-input', 'A stopped-writer quiescence declaration must not carry snapshotId.')
    }
    return { mode: 'stopped-writer', stoppedAt: value.stoppedAt }
  }
  if (value.mode === 'exclusive-snapshot') {
    if (typeof value.snapshotId !== 'string' || value.snapshotId.trim() === '') {
      refuse('invalid-input', 'An exclusive-snapshot quiescence declaration needs a snapshotId.')
    }
    if (value.stoppedAt !== undefined) {
      refuse('invalid-input', 'An exclusive-snapshot quiescence declaration must not carry stoppedAt.')
    }
    return { mode: 'exclusive-snapshot', snapshotId: value.snapshotId }
  }
  refuse('invalid-input', 'The migration declaration quiescence mode must be stopped-writer or exclusive-snapshot.')
}

export function parseMigrationInput(value: unknown): MigrationInputDeclaration {
  if (!isPlainObject(value)) refuse('invalid-input', 'The migration declaration must be a JSON object.')
  for (const key of Object.keys(value)) {
    if (key !== 'schema' && key !== 'sourceAudit' && key !== 'quiescence') {
      refuse('invalid-input', `The migration declaration has an unknown field ${key}.`)
    }
  }
  if (value.schema !== MIGRATION_INPUT_SCHEMA) {
    refuse('invalid-input', `The migration declaration schema must be ${MIGRATION_INPUT_SCHEMA}.`)
  }
  if (!isPlainObject(value.sourceAudit)) refuse('invalid-input', 'The migration declaration needs a sourceAudit object.')
  for (const key of Object.keys(value.sourceAudit)) {
    if (key !== 'kind' && key !== 'path') {
      refuse('invalid-input', `The migration declaration sourceAudit has an unknown field ${key}.`)
    }
  }
  let sourceAudit: MigrationInputDeclaration['sourceAudit']
  if (value.sourceAudit.kind === 'default') {
    if (value.sourceAudit.path !== null && value.sourceAudit.path !== undefined) {
      refuse('invalid-input', 'A default sourceAudit declaration must have path null or absent.')
    }
    sourceAudit = { kind: 'default', path: null }
  } else if (value.sourceAudit.kind === 'external') {
    if (typeof value.sourceAudit.path !== 'string' || value.sourceAudit.path.trim() === '' || !isAbsolute(value.sourceAudit.path)) {
      refuse('invalid-input', 'An external sourceAudit declaration needs an absolute path.')
    }
    sourceAudit = { kind: 'external', path: value.sourceAudit.path }
  } else {
    refuse('invalid-input', 'The migration declaration sourceAudit.kind must be default or external.')
  }
  return {
    schema: MIGRATION_INPUT_SCHEMA,
    sourceAudit,
    quiescence: parseQuiescence(value.quiescence),
  }
}

function readMigrationInput(paths: GovernorStoragePaths): MigrationInputRead {
  const info = lstatSafe(paths.inputPath)
  if (info === undefined) {
    refuse('conflict', `The migration declaration is missing: ${paths.inputPath}`)
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    refuse('invalid-input', `The migration declaration must be a regular file: ${paths.inputPath}`)
  }
  let raw: Buffer
  try {
    raw = readFileSync(paths.inputPath)
  } catch (error) {
    refuse('invalid-input', `The migration declaration could not be read: ${errorMessage(error)}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch (error) {
    refuse('invalid-input', `The migration declaration is not valid JSON: ${errorMessage(error)}`)
  }
  return {
    path: paths.inputPath,
    sha256: sha256Bytes(raw),
    declaration: parseMigrationInput(parsed),
  }
}

// ---------------------------------------------------------------------------
// Record and audit inspection (read-only)
// ---------------------------------------------------------------------------

function parseRecordText(text: string, type: OntologyType, id: string): {
  tenantId: string
  fieldsDigest: string
  recordRev: number
  createdAt: string
  updatedAt: string
  hasToken: boolean
} {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    refuse('store-failure', `Source record ${type} ${id} is not valid JSON.`)
  }
  if (!isPlainObject(value)) refuse('store-failure', `Source record ${type} ${id} is not an object.`)
  if (value.id !== id || value.type !== type) {
    refuse('store-failure', `Source record ${type} ${id} does not match its path.`)
  }
  if (value.tenantId !== GOVERNOR_TENANT_ID) {
    refuse('store-failure', `Source record ${type} ${id} is not in tenant ${GOVERNOR_TENANT_ID}.`)
  }
  if (!isPlainObject(value.fields)) refuse('store-failure', `Source record ${type} ${id} has no fields object.`)
  if (typeof value.createdAt !== 'string' || typeof value.updatedAt !== 'string') {
    refuse('store-failure', `Source record ${type} ${id} has no timestamps.`)
  }
  let recordRev = 1
  if (value.recordRev !== undefined) {
    if (typeof value.recordRev !== 'number' || !Number.isInteger(value.recordRev) || value.recordRev < 1) {
      refuse('store-failure', `Source record ${type} ${id} has a malformed recordRev.`)
    }
    recordRev = value.recordRev
  }
  let hasToken = false
  if (value.appliedWrite !== undefined) {
    if (!isValidAppliedWriteToken(value.appliedWrite)) {
      refuse('store-failure', `Source record ${type} ${id} has a malformed appliedWrite token.`)
    }
    if (fieldsDigestOf(value.fields) !== value.appliedWrite.fieldsDigest) {
      refuse('store-failure', `Source record ${type} ${id} fields do not match its appliedWrite token.`)
    }
    hasToken = true
  }
  return {
    tenantId: value.tenantId,
    fieldsDigest: fieldsDigestOf(value.fields),
    recordRev,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    hasToken,
  }
}

function collectRecordTree(governorRoot: string, allowAbsentRoot: boolean): ParsedRecord[] {
  const rootInfo = lstatSafe(governorRoot)
  if (rootInfo === undefined) {
    if (allowAbsentRoot) return []
    refuse('store-failure', `The target governor record directory is missing: ${governorRoot}`)
  }
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    refuse('store-failure', `The governor record root must be a directory: ${governorRoot}`)
  }
  const records: ParsedRecord[] = []
  const types = readdirSync(governorRoot).sort()
  for (const typeName of types) {
    const typeDir = join(governorRoot, typeName)
    const typeInfo = lstatSafe(typeDir)
    if (typeInfo === undefined) continue
    if (typeInfo.isSymbolicLink()) {
      refuse('store-failure', `A source governor entry must not be a symlink: ${typeDir}`)
    }
    if (!typeInfo.isDirectory()) {
      refuse('store-failure', `Unexpected file in the governor record root: ${typeDir}`)
    }
    if (!(ONTOLOGY_TYPES as readonly string[]).includes(typeName)) {
      refuse('store-failure', `Unknown governor record type directory: ${typeName}`)
    }
    const type = typeName as OntologyType
    for (const name of readdirSync(typeDir).sort()) {
      const filePath = join(typeDir, name)
      const info = lstatSafe(filePath)
      if (info === undefined) continue
      if (info.isSymbolicLink()) refuse('store-failure', `A source record must not be a symlink: ${filePath}`)
      if (!info.isFile()) refuse('store-failure', `Unexpected non-file entry in governor type directory: ${filePath}`)
      if (!name.endsWith('.json')) refuse('store-failure', `Unexpected file in governor type directory: ${filePath}`)
      const id = name.slice(0, -'.json'.length)
      if (!RECORD_ID_PATTERN.test(id)) {
        refuse('store-failure', `Source record file name is not a valid record id: ${filePath}`)
      }
      let bytes: Buffer
      try {
        bytes = readFileSync(filePath)
      } catch (error) {
        refuse('store-failure', `Source record ${type} ${id} could not be read: ${errorMessage(error)}`)
      }
      const parsed = parseRecordText(bytes.toString('utf8'), type, id)
      records.push({
        type,
        id,
        relativePath: `${type}/${name}`,
        path: filePath,
        sha256: sha256Bytes(bytes),
        size: bytes.length,
        ...parsed,
      })
    }
  }
  records.sort((left, right) => left.type.localeCompare(right.type) || left.id.localeCompare(right.id))
  return records
}

function collectManifestEntries(root: string): ManifestEntry[] {
  const info = lstatSafe(root)
  if (info === undefined) return []
  if (info.isSymbolicLink() || !info.isDirectory()) {
    refuse('store-failure', `The source governor record root must be a directory: ${root}`)
  }
  const entries: ManifestEntry[] = []
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const rel = prefix === '' ? name : `${prefix}/${name}`
      const entryInfo = lstatSafe(full)
      if (entryInfo === undefined) continue
      if (entryInfo.isSymbolicLink()) {
        entries.push({ path: rel, kind: 'symlink', size: entryInfo.size, mtimeMs: entryInfo.mtimeMs, sha256: null })
        continue
      }
      if (entryInfo.isDirectory()) {
        entries.push({ path: rel, kind: 'directory', size: entryInfo.size, mtimeMs: entryInfo.mtimeMs, sha256: null })
        walk(full, rel)
        continue
      }
      if (entryInfo.isFile()) {
        let bytes: Buffer
        try {
          bytes = readFileSync(full)
        } catch (error) {
          refuse('store-failure', `Source file ${full} could not be read for the migration manifest: ${errorMessage(error)}`)
        }
        entries.push({
          path: rel,
          kind: 'file',
          size: entryInfo.size,
          mtimeMs: entryInfo.mtimeMs,
          sha256: sha256Bytes(bytes),
        })
        continue
      }
      entries.push({ path: rel, kind: 'other', size: entryInfo.size, mtimeMs: entryInfo.mtimeMs, sha256: null })
    }
  }
  walk(root, '')
  return entries
}

function auditSummary(verification: GovernorAuditVerification): MigrationAuditSummary {
  const head = verification.entries.at(-1)
  return {
    valid: verification.valid,
    errors: [...verification.errors],
    entryCount: verification.entries.length,
    headSequence: head?.seq ?? 0,
    headHash: head?.hash ?? (verification.valid ? GOVERNOR_AUDIT_GENESIS : null),
  }
}

function readAuditFileSnapshot(role: AuditFileSnapshot['role'], path: string): AuditFileSnapshot {
  const info = lstatSafe(path)
  if (info === undefined) refuse('store-failure', `Missing migration audit file ${role}: ${path}`)
  if (info.isSymbolicLink() || !info.isFile()) {
    refuse('store-failure', `Migration audit file ${role} must be a regular file: ${path}`)
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(path)
  } catch (error) {
    refuse('store-failure', `Migration audit file ${role} could not be read: ${errorMessage(error)}`)
  }
  return { role, path, size: bytes.length, mtimeMs: info.mtimeMs, sha256: sha256Bytes(bytes) }
}

function resolveSourceAudit(
  paths: GovernorStoragePaths,
  declaration: MigrationInputDeclaration,
  config: GovernorMigrationConfig,
): { logPath: string; headPath: string; failurePath: string; present: boolean; declaredPath: string | null } {
  if (declaration.sourceAudit.kind === 'default') {
    const logPath = paths.defaultSourceAuditPath
    const headPath = `${logPath}.head`
    const failurePath = `${logPath}.integrity-failures`
    const hasLog = lstatSafe(logPath) !== undefined
    const hasHead = lstatSafe(headPath) !== undefined
    const hasFailure = lstatSafe(failurePath) !== undefined
    if (!hasLog && !hasHead) {
      if (hasFailure) refuse('store-failure', `The default source audit failure file exists without an audit log: ${failurePath}`)
      checkDisjoint(paths, logPath, headPath, failurePath, paths.sourceRecordsRoot)
      return { logPath, headPath, failurePath, present: false, declaredPath: null }
    }
    checkDisjoint(paths, logPath, headPath, failurePath, paths.sourceRecordsRoot)
    return { logPath, headPath, failurePath, present: true, declaredPath: null }
  }

  const declared = declaration.sourceAudit.path
  if (!isAbsolute(declared)) refuse('invalid-input', 'An external source audit path must be absolute.')
  const parentInfo = lstatSafe(dirname(declared))
  if (parentInfo === undefined || parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    refuse('store-failure', `The external source audit parent directory is missing or not a directory: ${dirname(declared)}`)
  }
  const logInfo = lstatSafe(declared)
  if (logInfo === undefined) refuse('store-failure', `The external source audit log is missing: ${declared}`)
  if (logInfo.isSymbolicLink() || !logInfo.isFile()) {
    refuse('store-failure', `The external source audit log must be a regular file: ${declared}`)
  }
  const resolvedParent = realpathSync(dirname(declared))
  const logPath = join(resolvedParent, basename(declared))
  const headPath = `${logPath}.head`
  const failurePath = `${logPath}.integrity-failures`
  for (const [role, path] of [['head', headPath], ['failure', failurePath]] as const) {
    const info = lstatSafe(path)
    if (info === undefined) continue
    if (info.isSymbolicLink() || !info.isFile()) {
      refuse('store-failure', `The external source audit ${role} path must be a regular file: ${path}`)
    }
  }
  checkDisjoint(paths, logPath, headPath, failurePath, paths.sourceRecordsRoot)
  void config
  return { logPath, headPath, failurePath, present: true, declaredPath: declared }
}

function checkDisjoint(
  paths: GovernorStoragePaths,
  logPath: string,
  headPath: string,
  failurePath: string,
  sourceRecordsRoot: string,
): void {
  for (const sourcePath of [logPath, headPath, failurePath, sourceRecordsRoot]) {
    const resolved = resolve(sourcePath)
    if (isInsideOrEqual(paths.stateDir, resolved)) {
      refuse('conflict', `A migration source path must not equal or lie inside the target state directory: ${resolved}`)
    }
    if (
      resolved === resolve(paths.auditPath) ||
      resolved === resolve(paths.headPath) ||
      resolved === resolve(paths.failurePath) ||
      resolved === resolve(paths.recordsDir)
    ) {
      refuse('conflict', `A migration source path must not equal a target path: ${resolved}`)
    }
  }
}

function inspectSourceAudit(
  paths: GovernorStoragePaths,
  sourceAudit: { logPath: string; headPath: string; failurePath: string; present: boolean },
): SourceAuditSnapshot {
  const base = {
    logPath: sourceAudit.logPath,
    headPath: sourceAudit.headPath,
    failurePath: sourceAudit.failurePath,
  }
  if (!sourceAudit.present) {
    return {
      ...base,
      state: 'absent',
      logSha256: null,
      headSha256: null,
      failureSha256: null,
      hasFailure: false,
      entryCount: 0,
      headSequence: 0,
      headHash: null,
      verification: { valid: true, errors: [], entryCount: 0, headSequence: 0, headHash: null },
      files: [],
    }
  }
  const files: AuditFileSnapshot[] = []
  files.push(readAuditFileSnapshot('log', sourceAudit.logPath))
  const headInfo = lstatSafe(sourceAudit.headPath)
  if (headInfo !== undefined) files.push(readAuditFileSnapshot('head', sourceAudit.headPath))
  const failureInfo = lstatSafe(sourceAudit.failurePath)
  if (failureInfo !== undefined) files.push(readAuditFileSnapshot('failure', sourceAudit.failurePath))
  const verification = verifyAuditReadOnly(sourceAudit.logPath)
  const summary = auditSummary(verification)
  if (!summary.valid) {
    refuse('conflict', `Source audit verification failed: ${summary.errors.join(' ')}`)
  }
  const byRole = (role: AuditFileSnapshot['role']): AuditFileSnapshot | undefined => files.find((file) => file.role === role)
  void paths
  return {
    ...base,
    state: 'present',
    logSha256: byRole('log')?.sha256 ?? null,
    headSha256: byRole('head')?.sha256 ?? null,
    failureSha256: byRole('failure')?.sha256 ?? null,
    hasFailure: failureInfo !== undefined,
    entryCount: summary.entryCount,
    headSequence: summary.headSequence,
    headHash: summary.headHash,
    verification: summary,
    files,
  }
}

function buildManifest(paths: GovernorStoragePaths, audit: SourceAuditSnapshot): SourceManifest {
  return {
    recordsRoot: paths.sourceRecordsRoot,
    records: collectManifestEntries(paths.sourceRecordsRoot),
    audit: {
      state: audit.state,
      files: audit.files.map((file) => ({
        role: file.role,
        path: file.path,
        size: file.size,
        mtimeMs: file.mtimeMs,
        sha256: file.sha256,
      })),
    },
  }
}

function manifestDigest(manifest: SourceManifest): string {
  return sha256Hex(canonicalJson(manifest))
}

// ---------------------------------------------------------------------------
// Staging copy and verification
// ---------------------------------------------------------------------------

function copyBytesReadOnly(sourcePath: string, targetPath: string): Buffer {
  const info = lstatSafe(sourcePath)
  if (info === undefined) refuse('store-failure', `Source file disappeared during migration: ${sourcePath}`)
  if (info.isSymbolicLink() || !info.isFile()) {
    refuse('store-failure', `Source file must be a regular file: ${sourcePath}`)
  }
  let bytes: Buffer
  try {
    bytes = readFileSync(sourcePath)
  } catch (error) {
    refuse('store-failure', `Source file could not be read: ${errorMessage(error)}`)
  }
  ensureDirectory(dirname(targetPath))
  writeDurableFile(targetPath, bytes)
  return bytes
}

function verifyStaged(
  stagingGovernorRoot: string,
  stagedAuditPath: string,
  stagedHeadPath: string,
  stagedFailurePath: string,
  sourceRecords: ParsedRecord[],
  sourceAudit: SourceAuditSnapshot,
  auditPresent: boolean,
): MigrationAuditSummary {
  const stagedRecords = collectRecordTree(stagingGovernorRoot, false)
  if (stagedRecords.length !== sourceRecords.length) {
    refuse('store-failure', `Staged record count ${stagedRecords.length} does not match source count ${sourceRecords.length}.`)
  }
  for (const [index, source] of sourceRecords.entries()) {
    const staged = stagedRecords[index]
    if (staged === undefined) refuse('store-failure', `Staged record missing at index ${index}.`)
    if (staged.type !== source.type || staged.id !== source.id) {
      refuse('store-failure', `Staged record ${staged.type} ${staged.id} does not match source ${source.type} ${source.id}.`)
    }
    if (staged.sha256 !== source.sha256 || staged.size !== source.size) {
      refuse('store-failure', `Staged record ${source.type} ${source.id} bytes do not match source.`)
    }
    if (
      staged.tenantId !== source.tenantId ||
      staged.fieldsDigest !== source.fieldsDigest ||
      staged.recordRev !== source.recordRev ||
      staged.createdAt !== source.createdAt ||
      staged.updatedAt !== source.updatedAt
    ) {
      refuse('store-failure', `Staged record ${source.type} ${source.id} parsed content does not match source.`)
    }
  }

  if (sourceAudit.state === 'absent') {
    if (lstatSafe(stagedAuditPath) !== undefined || lstatSafe(stagedHeadPath) !== undefined) {
      refuse('store-failure', 'Staged audit files exist for an absent source audit.')
    }
    if (lstatSafe(stagedFailurePath) !== undefined) {
      refuse('store-failure', 'Staged audit failure file exists for an absent source audit.')
    }
    return { valid: true, errors: [], entryCount: 0, headSequence: 0, headHash: null }
  }
  if (!auditPresent) refuse('store-failure', 'The staged audit log is missing for a present source audit.')
  for (const file of sourceAudit.files) {
    const stagedPath =
      file.role === 'log' ? stagedAuditPath : file.role === 'head' ? stagedHeadPath : stagedFailurePath
    const staged = lstatSafe(stagedPath)
    if (staged === undefined) refuse('store-failure', `Staged audit ${file.role} file is missing.`)
    if (staged.isSymbolicLink() || !staged.isFile()) {
      refuse('store-failure', `Staged audit ${file.role} file must be a regular file.`)
    }
    const bytes = readFileSync(stagedPath)
    if (bytes.length !== file.size || sha256Bytes(bytes) !== file.sha256) {
      refuse('store-failure', `Staged audit ${file.role} file bytes do not match source.`)
    }
  }
  const verification = verifyAuditReadOnly(stagedAuditPath)
  const summary = auditSummary(verification)
  if (!summary.valid) refuse('store-failure', `Staged audit verification failed: ${summary.errors.join(' ')}`)
  if (
    summary.entryCount !== sourceAudit.entryCount ||
    summary.headSequence !== sourceAudit.headSequence ||
    summary.headHash !== sourceAudit.headHash
  ) {
    refuse('store-failure', 'Staged audit chain result does not match the source audit chain result.')
  }
  return summary
}

// ---------------------------------------------------------------------------
// Receipt and target validation
// ---------------------------------------------------------------------------

function receiptShapeErrors(value: unknown): string[] {
  const errors: string[] = []
  if (!isPlainObject(value)) return ['The migration receipt is not an object.']
  if (value.markerVersion !== MIGRATION_RECEIPT_VERSION) errors.push('The migration receipt version is missing or invalid.')
  if (value.status !== 'complete') errors.push('The migration receipt status is not complete.')
  if (typeof value.runId !== 'string' || value.runId.trim() === '') errors.push('The migration receipt runId is missing.')
  if (typeof value.startedAt !== 'string' || typeof value.completedAt !== 'string') {
    errors.push('The migration receipt timestamps are missing.')
  }
  if (typeof value.baselineCommit !== 'string' || value.baselineCommit.trim() === '') {
    errors.push('The migration receipt baselineCommit is missing.')
  }
  if (!isPlainObject(value.sourcePaths) || !isPlainObject(value.targetPaths)) {
    errors.push('The migration receipt paths are missing.')
  }
  if (!isPlainObject(value.counts)) errors.push('The migration receipt counts are missing.')
  if (!Array.isArray(value.records)) errors.push('The migration receipt records list is missing.')
  else {
    for (const [index, record] of value.records.entries()) {
      if (
        !isPlainObject(record) ||
        typeof record.type !== 'string' ||
        typeof record.id !== 'string' ||
        typeof record.sha256 !== 'string'
      ) {
        errors.push(`The migration receipt record ${index} is malformed.`)
      }
    }
  }
  if (!isPlainObject(value.migrationInput)) errors.push('The migration receipt migrationInput is missing.')
  if (!isPlainObject(value.sourceQuiescence)) errors.push('The migration receipt sourceQuiescence is missing.')
  if (typeof value.sourceManifestSha256 !== 'string') errors.push('The migration receipt sourceManifestSha256 is missing.')
  if (!isPlainObject(value.auditConfig) || !isPlainObject(value.sourceAudit) || !isPlainObject(value.targetAudit)) {
    errors.push('The migration receipt audit fields are missing.')
  }
  if (!isPlainObject(value.readOnlyVerification)) errors.push('The migration receipt readOnlyVerification is missing.')
  return errors
}

function readReceipt(receiptPath: string): MigrationReceipt | string[] {
  const info = lstatSafe(receiptPath)
  if (info === undefined) return ['The migration receipt is missing.']
  if (info.isSymbolicLink() || !info.isFile()) return ['The migration receipt must be a regular file.']
  let text: string
  try {
    text = readFileSync(receiptPath, 'utf8')
  } catch (error) {
    return [`The migration receipt could not be read: ${errorMessage(error)}`]
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return ['The migration receipt is not valid JSON.']
  }
  const errors = receiptShapeErrors(value)
  if (errors.length > 0) return errors
  return value as MigrationReceipt
}

/**
 * Validate that a complete receipt matches the current target state. The
 * immediate migration target matches each receipt hash exactly. A later
 * legitimate governed write may update a record (the new record carries a
 * valid, fields-matching appliedWrite token) or append to the audit log (the
 * receipt's head entry must remain in the verified chain prefix). Missing
 * baseline records, invalid records, unrelated target files, and a broken or
 * shortened audit chain refuse.
 */
function validateTargetAgainstReceipt(paths: GovernorStoragePaths, receipt: MigrationReceipt): string[] {
  const errors: string[] = []
  if (
    receipt.targetPaths.stateDir !== paths.stateDir ||
    receipt.targetPaths.recordsDir !== paths.recordsDir ||
    receipt.targetPaths.auditPath !== paths.auditPath ||
    receipt.targetPaths.headPath !== paths.headPath ||
    receipt.targetPaths.failurePath !== paths.failurePath
  ) {
    errors.push('The migration receipt target paths do not match the configured target paths.')
    return errors
  }
  let targetRecords: ParsedRecord[]
  try {
    targetRecords = collectRecordTree(join(paths.recordsDir, GOVERNOR_TENANT_ID), false)
  } catch (error) {
    errors.push(`Target records could not be validated: ${errorMessage(error)}`)
    return errors
  }
  const byKey = new Map(targetRecords.map((record) => [`${record.type}\u0000${record.id}`, record]))
  for (const baseline of receipt.records) {
    const record = byKey.get(`${baseline.type}\u0000${baseline.id}`)
    if (record === undefined) {
      errors.push(`Target record ${baseline.type} ${baseline.id} from the receipt is missing.`)
      continue
    }
    byKey.delete(`${baseline.type}\u0000${baseline.id}`)
    if (record.sha256 === baseline.sha256) continue
    if (!record.hasToken) {
      errors.push(`Target record ${baseline.type} ${baseline.id} does not match the receipt and has no governed write token.`)
    }
  }
  for (const extra of byKey.values()) {
    if (!extra.hasToken) {
      errors.push(`Unexpected target record without a governed write token: ${extra.type} ${extra.id}`)
    }
  }

  const auditState = receipt.sourceAudit.state
  if (auditState === 'absent') {
    const logInfo = lstatSafe(paths.auditPath)
    const headInfo = lstatSafe(paths.headPath)
    if (logInfo !== undefined || headInfo !== undefined) {
      try {
        const verification = verifyAuditReadOnly(paths.auditPath)
        if (!verification.valid) errors.push(`Target audit verification failed: ${verification.errors.join(' ')}`)
      } catch (error) {
        errors.push(`Target audit could not be verified: ${errorMessage(error)}`)
      }
    }
  } else {
    try {
      let logInfo = lstatSafe(paths.auditPath)
      let headInfo = lstatSafe(paths.headPath)
      if (logInfo === undefined) {
        errors.push(`Target audit log is missing: ${paths.auditPath}`)
      } else if (logInfo.isSymbolicLink() || !logInfo.isFile()) {
        errors.push(`Target audit log must be a regular file: ${paths.auditPath}`)
      }
      if (headInfo === undefined) {
        errors.push(`Target audit head checkpoint is missing: ${paths.headPath}`)
      } else if (headInfo.isSymbolicLink() || !headInfo.isFile()) {
        errors.push(`Target audit head checkpoint must be a regular file: ${paths.headPath}`)
      }
      if (errors.length === 0) {
        const verification = verifyAuditReadOnly(paths.auditPath)
        if (!verification.valid) {
          errors.push(`Target audit verification failed: ${verification.errors.join(' ')}`)
        } else {
          const summary = auditSummary(verification)
          if (summary.entryCount < receipt.sourceAudit.entryCount) {
            errors.push('Target audit log has fewer entries than the receipt baseline.')
          }
          if (receipt.sourceAudit.entryCount > 0 && receipt.sourceAudit.headSequence > 0) {
            const anchor = verification.entries.find((entry) => entry.seq === receipt.sourceAudit.headSequence)
            if (anchor === undefined || anchor.hash !== receipt.sourceAudit.headHash) {
              errors.push('Target audit log does not contain the receipt baseline head entry.')
            }
          }
          if (summary.entryCount === receipt.sourceAudit.entryCount) {
            // No later append: bytes must match the receipt exactly.
            const logBytes = readFileSync(paths.auditPath)
            if (receipt.targetAudit.logSha256 !== null && sha256Bytes(logBytes) !== receipt.targetAudit.logSha256) {
              errors.push('Target audit log bytes do not match the receipt.')
            }
            const headBytes = readFileSync(paths.headPath)
            if (receipt.targetAudit.headSha256 !== null && sha256Bytes(headBytes) !== receipt.targetAudit.headSha256) {
              errors.push('Target audit head checkpoint does not match the receipt.')
            }
          }
        }
      }
      if (receipt.targetAudit.failureSha256 !== null) {
        const failureInfo = lstatSafe(paths.failurePath)
        if (failureInfo === undefined) {
          errors.push('Target audit failure file from the receipt is missing.')
        } else if (failureInfo.isSymbolicLink() || !failureInfo.isFile()) {
          errors.push('Target audit failure file must be a regular file.')
        } else {
          const bytes = readFileSync(paths.failurePath)
          if (sha256Bytes(bytes) !== receipt.targetAudit.failureSha256) {
            errors.push('Target audit failure file does not match the receipt.')
          }
        }
      }
    } catch (error) {
      errors.push(`Target audit validation failed: ${errorMessage(error)}`)
    }
  }
  return errors
}

// ---------------------------------------------------------------------------
// Migration run
// ---------------------------------------------------------------------------

function targetDataPathsExists(paths: GovernorStoragePaths): string[] {
  const existing: string[] = []
  for (const path of [
    paths.recordsDir,
    paths.auditPath,
    paths.headPath,
    paths.failurePath,
    paths.recoveryLogPath,
    paths.recoveryHeadPath,
    paths.stagingRoot,
  ]) {
    if (lstatSafe(path) !== undefined) existing.push(path)
  }
  return existing
}

function sourceDataPresent(paths: GovernorStoragePaths, config: GovernorMigrationConfig): boolean {
  const recordsInfo = lstatSafe(paths.sourceRecordsRoot)
  if (recordsInfo !== undefined) {
    if (recordsInfo.isFile() || recordsInfo.size > 0) return true
    try {
      if (readdirSync(paths.sourceRecordsRoot).length > 0) return true
    } catch {
      return true
    }
  }
  for (const candidate of [
    paths.defaultSourceAuditPath,
    `${paths.defaultSourceAuditPath}.head`,
    `${paths.defaultSourceAuditPath}.integrity-failures`,
  ]) {
    if (lstatSafe(candidate) !== undefined) return true
  }
  if (config.governor?.auditPath !== undefined) {
    const configured = resolve(config.governor.auditPath)
    for (const candidate of [configured, `${configured}.head`, `${configured}.integrity-failures`]) {
      if (lstatSafe(candidate) !== undefined) return true
    }
  }
  return false
}

/**
 * Classify governor startup state without writing anything.
 *
 * - migrated: complete receipt present and target validates against it.
 * - unmigrated: source data exists, no receipt, and no target data.
 * - fresh: no source data, no receipt, and no target data.
 * - ambiguous: staging, an invalid or incomplete receipt, target data without
 *   a complete receipt, or a receipt whose target does not validate.
 */
export function inspectGovernorMigrationState(options: {
  config: GovernorMigrationConfig
}): GovernorMigrationStateReport {
  const paths = resolveGovernorStoragePaths(options.config)
  const receiptInfo = lstatSafe(paths.receiptPath)
  if (receiptInfo !== undefined) {
    const receipt = readReceipt(paths.receiptPath)
    if (Array.isArray(receipt)) {
      return { state: 'ambiguous', reasons: receipt, receiptPath: paths.receiptPath }
    }
    const errors = validateTargetAgainstReceipt(paths, receipt)
    if (errors.length > 0) {
      return { state: 'ambiguous', reasons: errors, receiptPath: paths.receiptPath, receipt }
    }
    return { state: 'migrated', reasons: [], receiptPath: paths.receiptPath, receipt }
  }
  const existing = targetDataPathsExists(paths)
  if (existing.length > 0) {
    return {
      state: 'ambiguous',
      reasons: existing.map((path) => `Target data exists without a complete migration receipt: ${path}`),
      receiptPath: paths.receiptPath,
    }
  }
  if (sourceDataPresent(paths, options.config)) {
    return { state: 'unmigrated', reasons: [], receiptPath: paths.receiptPath }
  }
  return { state: 'fresh', reasons: [], receiptPath: paths.receiptPath }
}

function buildReceipt(input: {
  runId: string
  startedAt: string
  completedAt: string
  baselineCommit: string
  paths: GovernorStoragePaths
  declaration: MigrationInputDeclaration
  migrationInput: MigrationInputRead
  configuredPathAtMigration: string
  records: ParsedRecord[]
  manifestSha256: string
  sourceAudit: SourceAuditSnapshot
  stagedAuditSummary: MigrationAuditSummary
}): MigrationReceipt {
  const counts: Record<string, number> = {}
  for (const type of ONTOLOGY_TYPES) counts[type] = 0
  for (const record of input.records) counts[record.type] = (counts[record.type] ?? 0) + 1
  return {
    markerVersion: MIGRATION_RECEIPT_VERSION,
    status: 'complete',
    runId: input.runId,
    startedAt: input.startedAt,
    completedAt: input.completedAt,
    baselineCommit: input.baselineCommit,
    sourcePaths: {
      dataDir: input.paths.dataDir,
      operatorDataDir: input.paths.operatorDataDir,
      sourceRecordsRoot: input.paths.sourceRecordsRoot,
      defaultSourceAuditPath: input.paths.defaultSourceAuditPath,
    },
    targetPaths: {
      stateDir: input.paths.stateDir,
      recordsDir: input.paths.recordsDir,
      auditPath: input.paths.auditPath,
      headPath: input.paths.headPath,
      failurePath: input.paths.failurePath,
    },
    counts,
    records: input.records.map((record) => ({ type: record.type, id: record.id, sha256: record.sha256 })),
    migrationInput: {
      path: input.migrationInput.path,
      sha256: input.migrationInput.sha256,
      schema: MIGRATION_INPUT_SCHEMA,
    },
    sourceQuiescence: input.declaration.quiescence,
    sourceManifestSha256: input.manifestSha256,
    auditConfig: {
      configuredPathAtMigration: input.configuredPathAtMigration,
      acceptedTargetPath: input.paths.auditPath,
      sourceKind: input.declaration.sourceAudit.kind,
      declaredSourcePath:
        input.declaration.sourceAudit.kind === 'external' ? input.declaration.sourceAudit.path : null,
      resolvedSourcePath: input.sourceAudit.logPath,
    },
    sourceAudit: {
      state: input.sourceAudit.state,
      logPath: input.sourceAudit.logPath,
      headPath: input.sourceAudit.headPath,
      failurePath: input.sourceAudit.failurePath,
      logSha256: input.sourceAudit.logSha256,
      headSha256: input.sourceAudit.headSha256,
      failureSha256: input.sourceAudit.failureSha256,
      entryCount: input.sourceAudit.entryCount,
      headSequence: input.sourceAudit.headSequence,
      headHash: input.sourceAudit.headHash,
    },
    targetAudit: {
      logPath: input.paths.auditPath,
      headPath: input.paths.headPath,
      failurePath: input.paths.failurePath,
      logSha256: input.sourceAudit.state === 'present' ? input.sourceAudit.logSha256 : null,
      headSha256: input.sourceAudit.state === 'present' ? input.sourceAudit.headSha256 : null,
      failureSha256:
        input.sourceAudit.state === 'present' && input.sourceAudit.hasFailure ? input.sourceAudit.failureSha256 : null,
    },
    readOnlyVerification: {
      source: input.sourceAudit.verification,
      staged: input.stagedAuditSummary,
    },
  }
}

async function runMigration(options: MigrationOptions): Promise<MigrationResult> {
  if (!isPlainObject(options)) refuse('invalid-input', 'Migration options are required.')
  const config = options.config
  const clock = options.clock ?? (() => new Date())
  const paths = resolveGovernorStoragePaths(config)

  // Read the declaration before any source read or target write.
  const migrationInput = readMigrationInput(paths)
  const declaration = migrationInput.declaration

  // Configured audit path preflight: it must resolve to the accepted target.
  const configuredPathAtMigration =
    config.governor?.auditPath === undefined ? paths.auditPath : resolve(config.governor.auditPath)
  if (configuredPathAtMigration !== paths.auditPath) {
    refuse(
      'conflict',
      `The configured governor audit path resolves to ${configuredPathAtMigration}; migration requires the accepted target ${paths.auditPath}.`,
    )
  }

  // Existing receipt: exact validation gives already-migrated; anything else refuses.
  if (lstatSafe(paths.receiptPath) !== undefined) {
    const receipt = readReceipt(paths.receiptPath)
    if (Array.isArray(receipt)) refuse('conflict', `Existing migration receipt is invalid: ${receipt.join(' ')}`)
    if (receipt.migrationInput.sha256 !== migrationInput.sha256) {
      refuse('conflict', 'The migration declaration differs from the declaration bound by the existing receipt.')
    }
    const errors = validateTargetAgainstReceipt(paths, receipt)
    if (errors.length > 0) {
      refuse('conflict', `Target does not validate against the existing migration receipt: ${errors.join(' ')}`)
    }
    return { status: 'already-migrated', wrote: false, receipt, receiptPath: paths.receiptPath }
  }

  // Any staging or target data without a complete receipt is refused, never overwritten or cleaned.
  const existingTarget = targetDataPathsExists(paths)
  if (existingTarget.length > 0) {
    refuse(
      'conflict',
      `Partial or existing target data is refused and left intact: ${existingTarget.join(', ')}`,
    )
  }

  const startedAt = clock().toISOString()
  const runId = randomUUID()
  const stagingRunDir = join(paths.stagingRoot, runId)
  const stagingRecordsDir = join(stagingRunDir, 'records')
  const stagingGovernorRoot = join(stagingRecordsDir, GOVERNOR_TENANT_ID)
  const stagedAuditPath = join(stagingRunDir, 'governor-audit.jsonl')
  const stagedHeadPath = `${stagedAuditPath}.head`
  const stagedFailurePath = `${stagedAuditPath}.integrity-failures`

  // Source pre-check (read-only).
  const sourceAuditPaths = resolveSourceAudit(paths, declaration, config)
  const sourceRecords = collectRecordTree(paths.sourceRecordsRoot, true)
  const sourceAudit = inspectSourceAudit(paths, sourceAuditPaths)
  const manifest1 = buildManifest(paths, sourceAudit)
  const manifest1Sha256 = manifestDigest(manifest1)

  runFault(options.fault, 'before-copy', paths, runId, stagingRunDir)

  // Copy only into staging. Source files are opened read-only.
  if (lstatSafe(paths.stagingRoot) !== undefined) {
    refuse('conflict', `The migration staging directory already exists: ${paths.stagingRoot}`)
  }
  ensureDirectory(stagingRunDir)
  ensureDirectory(stagingGovernorRoot)
  for (const record of sourceRecords) {
    copyBytesReadOnly(record.path, join(stagingGovernorRoot, record.relativePath))
  }
  if (sourceAudit.state === 'present') {
    for (const file of sourceAudit.files) {
      const stagedPath =
        file.role === 'log' ? stagedAuditPath : file.role === 'head' ? stagedHeadPath : stagedFailurePath
      copyBytesReadOnly(file.path, stagedPath)
    }
  }
  fsyncDirectorySync(stagingGovernorRoot)
  fsyncDirectorySync(stagingRecordsDir)
  fsyncDirectorySync(stagingRunDir)

  runFault(options.fault, 'after-copy', paths, runId, stagingRunDir)

  // Manifest checkpoint 2, immediately after staging copy.
  const manifest2 = buildManifest(paths, sourceAudit)
  if (manifestDigest(manifest2) !== manifest1Sha256) {
    refuse('store-failure', 'The source changed during migration copy; aborted before publish.')
  }

  // Staged verification against source bytes and parsed record content.
  const stagedAuditSummary = verifyStaged(
    stagingGovernorRoot,
    stagedAuditPath,
    stagedHeadPath,
    stagedFailurePath,
    sourceRecords,
    sourceAudit,
    sourceAudit.state === 'present',
  )

  runFault(options.fault, 'after-staged-verify', paths, runId, stagingRunDir)

  // Manifest checkpoint 3 and final read-only audit check immediately before publish.
  const manifest3 = buildManifest(paths, sourceAudit)
  if (manifestDigest(manifest3) !== manifest1Sha256) {
    refuse('store-failure', 'The source changed during migration verification; aborted before publish.')
  }
  if (sourceAudit.state === 'absent') {
    if (lstatSafe(sourceAuditPaths.logPath) !== undefined || lstatSafe(sourceAuditPaths.headPath) !== undefined) {
      refuse('store-failure', 'The source audit appeared during migration; aborted before publish.')
    }
  } else {
    const finalVerification = verifyAuditReadOnly(sourceAuditPaths.logPath)
    const finalSummary = auditSummary(finalVerification)
    if (
      !finalSummary.valid ||
      finalSummary.entryCount !== sourceAudit.entryCount ||
      finalSummary.headSequence !== sourceAudit.headSequence ||
      finalSummary.headHash !== sourceAudit.headHash
    ) {
      refuse('store-failure', 'The source audit verification changed during migration; aborted before publish.')
    }
  }

  runFault(options.fault, 'before-publish', paths, runId, stagingRunDir)

  // Publish only into absent final paths. Rename is the publish step.
  for (const finalPath of [
    paths.recordsDir,
    paths.auditPath,
    paths.headPath,
    paths.failurePath,
  ]) {
    if (lstatSafe(finalPath) !== undefined) {
      refuse('conflict', `A target path already exists; publish refuses to replace it: ${finalPath}`)
    }
  }
  renameSync(stagingRecordsDir, paths.recordsDir)
  if (sourceAudit.state === 'present') {
    renameSync(stagedAuditPath, paths.auditPath)
    renameSync(stagedHeadPath, paths.headPath)
    if (sourceAudit.hasFailure) renameSync(stagedFailurePath, paths.failurePath)
  }
  fsyncDirectorySync(paths.stateDir)

  runFault(options.fault, 'after-publish', paths, runId, stagingRunDir)

  // Verify published target bytes and parsed content before the receipt commit point.
  const publishedRecords = collectRecordTree(join(paths.recordsDir, GOVERNOR_TENANT_ID), false)
  if (publishedRecords.length !== sourceRecords.length) {
    refuse('store-failure', 'Published record count does not match the source record count.')
  }
  for (const [index, source] of sourceRecords.entries()) {
    const published = publishedRecords[index]
    if (
      published === undefined ||
      published.type !== source.type ||
      published.id !== source.id ||
      published.sha256 !== source.sha256 ||
      published.size !== source.size ||
      published.fieldsDigest !== source.fieldsDigest ||
      published.recordRev !== source.recordRev
    ) {
      refuse('store-failure', `Published record ${source.type} ${source.id} does not match the source.`)
    }
  }
  if (sourceAudit.state === 'present') {
    for (const file of sourceAudit.files) {
      const targetPath =
        file.role === 'log' ? paths.auditPath : file.role === 'head' ? paths.headPath : paths.failurePath
      const info = lstatSafe(targetPath)
      if (info === undefined || info.isSymbolicLink() || !info.isFile()) {
        refuse('store-failure', `Published audit ${file.role} file is missing or not a regular file.`)
      }
      const bytes = readFileSync(targetPath)
      if (bytes.length !== file.size || sha256Bytes(bytes) !== file.sha256) {
        refuse('store-failure', `Published audit ${file.role} file does not match the source bytes.`)
      }
    }
    const targetSummary = auditSummary(verifyAuditReadOnly(paths.auditPath))
    if (
      !targetSummary.valid ||
      targetSummary.entryCount !== sourceAudit.entryCount ||
      targetSummary.headSequence !== sourceAudit.headSequence ||
      targetSummary.headHash !== sourceAudit.headHash
    ) {
      refuse('store-failure', 'Published audit verification does not match the source audit verification.')
    }
  }

  const completedAt = clock().toISOString()
  const receipt = buildReceipt({
    runId,
    startedAt,
    completedAt,
    baselineCommit: options.baselineCommit ?? GATE1_MIGRATION_BASELINE,
    paths,
    declaration,
    migrationInput,
    configuredPathAtMigration,
    records: sourceRecords,
    manifestSha256: manifest1Sha256,
    sourceAudit,
    stagedAuditSummary,
  })

  runFault(options.fault, 'receipt-write', paths, runId, stagingRunDir)

  // Receipt is the commit point: temp file in stateDir, fsync, rename, fsync stateDir.
  if (lstatSafe(paths.receiptPath) !== undefined) {
    refuse('conflict', `The migration receipt already exists: ${paths.receiptPath}`)
  }
  const temporaryReceipt = `${paths.receiptPath}.${randomUUID()}.tmp`
  writeDurableFile(temporaryReceipt, `${JSON.stringify(receipt, null, 2)}\n`)
  renameSync(temporaryReceipt, paths.receiptPath)
  fsyncDirectorySync(paths.stateDir)

  return { status: 'migrated', wrote: true, receipt, receiptPath: paths.receiptPath, stagingRunDir }
}

export async function migrateGovernorState(options: MigrationOptions): Promise<MigrationResult> {
  try {
    return await runMigration(options)
  } catch (error) {
    if (isRefusal(error)) throw error
    refuse('store-failure', `Governor migration failed: ${errorMessage(error)}`)
  }
}

export { isRefusal as isMigrationRefusal }
