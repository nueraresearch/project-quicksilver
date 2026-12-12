/**
 * The cutover rehearsal report, as a readable record.
 *
 * `scripts/native-migration-rehearsal-native.ts` runs the corpus audit and
 * computes a count and a SHA-256 digest for every tracked domain. This module
 * turns that audit into a tenant-scoped artifact the console can read, so an
 * operator does not have to copy terminal output: `npm run native:rehearsal --
 * --root <dir> --report <dir>` writes it, and the `/api/rehearsal` routes read
 * it back.
 *
 * Two rules the artifact keeps:
 * - **Deterministic.** It holds only the audit's own facts: no timestamp, no
 *   host path, no random id. Unchanged data writes the same bytes and the same
 *   id; changed data changes both.
 * - **Tenant-scoped at the path.** A report lives under its own tenant's
 *   directory. Reading another tenant's report id refuses `tenant-mismatch`
 *   rather than returning it, and an id that exists nowhere refuses
 *   `unknown-record`, so the two cases stay distinguishable.
 *
 * There is no Sanity client, GROQ or token on this path. The rehearsal itself
 * reads the native store; this module only stores and reads its result.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { refuse } from '../utils/refusal.ts'

export const REHEARSAL_REPORT_VERSION = 1
/** Directory under the native data root that holds reports, one folder per tenant. */
export const REHEARSAL_REPORT_DIR = 'rehearsal-reports'

export interface RehearsalDomainRow {
  /** Stable domain name, e.g. `decisions` or `operator.reviews`. */
  domain: string
  /** Records read back from the native store for this domain. */
  count: number
  /** SHA-256 of the domain's business content, as the rehearsal computed it. */
  digest: string
  /** Records in the source corpus for this domain. */
  sourceCount: number
  /** SHA-256 of the source corpus content. Equal to `digest` is a match. */
  sourceDigest: string
  /** Field names read back, sorted. */
  fields: string[]
  /** Source field names the store did not return. Empty is a full read-back. */
  absentFields: string[]
}

export interface RehearsalReport {
  version: typeof REHEARSAL_REPORT_VERSION
  tenantId: string
  domains: RehearsalDomainRow[]
  total: { count: number; digest: string }
  absentFields: string[]
}

/** What the list route shows without reading every domain row. */
export interface RehearsalReportSummary {
  id: string
  tenantId: string
  total: { count: number; digest: string }
  domainCount: number
  absentFieldCount: number
}

export type RehearsalDomainInput = Omit<RehearsalReport['domains'][number], 'absentFields'> & {
  absentFields?: string[]
}

export interface RehearsalReportInput {
  tenantId: string
  domains: RehearsalDomainInput[]
  total: { count: number; digest: string }
}

const ID_PATTERN = /^rehearsal-[0-9a-f]{16}$/

/**
 * The id is the tenant plus the content, so an unchanged corpus in one tenant is
 * the same report, and two tenants never share an id even when their corpora
 * match. That keeps a foreign id a real cross-tenant refusal, not a collision.
 */
export function rehearsalReportId(tenantId: string, totalDigest: string): string {
  const hex = totalDigest.startsWith('sha256:') ? totalDigest.slice('sha256:'.length) : totalDigest
  return `rehearsal-${createHash('sha256').update(`${tenantId}\n${hex}`).digest('hex').slice(0, 16)}`
}

/**
 * Canonical JSON: sorted keys, no whitespace, one trailing newline. The same
 * report always serializes to the same bytes.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, canonical((value as Record<string, unknown>)[key])]),
    )
  }
  return value
}

function serialize(report: RehearsalReport): string {
  return `${JSON.stringify(canonical(report))}\n`
}

function tenantDir(root: string, tenantId: string): string {
  return join(root, REHEARSAL_REPORT_DIR, encodeURIComponent(tenantId))
}

function reportPath(root: string, tenantId: string, id: string): string {
  return join(tenantDir(root, tenantId), `${id}.json`)
}

function validate(report: unknown, id: string): RehearsalReport {
  const value = report as Partial<RehearsalReport> | null
  if (
    value === null || typeof value !== 'object'
    || value.version !== REHEARSAL_REPORT_VERSION
    || typeof value.tenantId !== 'string'
    || !Array.isArray(value.domains)
    || value.total === undefined || typeof value.total.count !== 'number' || typeof value.total.digest !== 'string'
    || !Array.isArray(value.absentFields)
  ) {
    refuse('store-failure', `Rehearsal report ${id} is malformed; it is not read as an empty report.`)
  }
  return value as RehearsalReport
}

/**
 * Write one report for its tenant. Returns the path so the CLI can print it.
 * Writing the same report twice leaves one file with identical bytes.
 */
export function writeRehearsalReport(root: string, input: RehearsalReportInput): { id: string; path: string } {
  const tenantId = input.tenantId.trim()
  if (tenantId === '') refuse('invalid-input', 'A rehearsal report needs a tenant.')
  const report: RehearsalReport = {
    version: REHEARSAL_REPORT_VERSION,
    tenantId,
    domains: input.domains.map((row) => ({
      domain: row.domain,
      count: row.count,
      digest: row.digest,
      sourceCount: row.sourceCount,
      sourceDigest: row.sourceDigest,
      fields: [...row.fields],
      absentFields: [...(row.absentFields ?? [])],
    })),
    total: { count: input.total.count, digest: input.total.digest },
    absentFields: input.domains.flatMap((row) => (row.absentFields ?? []).map((field) => `${row.domain}.${field}`)),
  }
  const id = rehearsalReportId(tenantId, report.total.digest)
  const directory = tenantDir(root, tenantId)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  writeFileSync(join(directory, `${id}.json`), serialize(report), { mode: 0o600 })
  return { id, path: join(directory, `${id}.json`) }
}

function tenantDirs(root: string): Array<{ tenantId: string; directory: string }> {
  const base = join(root, REHEARSAL_REPORT_DIR)
  let names: string[]
  try {
    names = readdirSync(base)
  } catch {
    return []
  }
  return names.map((name) => ({ tenantId: decodeURIComponent(name), directory: join(base, name) }))
}

/** Reports for one tenant, newest content first by id. Another tenant's reports are not listed. */
export function listRehearsalReports(root: string, tenantId: string): RehearsalReportSummary[] {
  const tenant = tenantId.trim()
  if (tenant === '') refuse('invalid-input', 'A rehearsal report needs a tenant.')
  let files: string[]
  try {
    files = readdirSync(tenantDir(root, tenant))
  } catch {
    return []
  }
  const summaries: RehearsalReportSummary[] = []
  for (const file of files.sort()) {
    if (!file.endsWith('.json')) continue
    const id = file.slice(0, -'.json'.length)
    if (!ID_PATTERN.test(id)) continue
    const report = validate(JSON.parse(readFileSync(join(tenantDir(root, tenant), file), 'utf8')), id)
    if (report.tenantId !== tenant) refuse('store-failure', `Rehearsal report ${id} carries a different tenant than its folder.`)
    summaries.push({
      id,
      tenantId: report.tenantId,
      total: report.total,
      domainCount: report.domains.length,
      absentFieldCount: report.absentFields.length,
    })
  }
  return summaries
}

/**
 * One report. A foreign id is a boundary refusal, not a missing record: the
 * caller learns that the report exists elsewhere, never its content.
 */
export function getRehearsalReport(root: string, tenantId: string, id: string): RehearsalReport {
  const tenant = tenantId.trim()
  if (tenant === '') refuse('invalid-input', 'A rehearsal report needs a tenant.')
  if (!ID_PATTERN.test(id)) refuse('unknown-record', `Rehearsal report ${id} does not exist.`)
  try {
    const report = validate(JSON.parse(readFileSync(reportPath(root, tenant, id), 'utf8')), id)
    if (report.tenantId !== tenant) refuse('store-failure', `Rehearsal report ${id} carries a different tenant.`)
    return report
  } catch (error) {
    if (error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'QuicksilverRefusal') throw error
    if ((error as { code?: unknown })?.code !== 'ENOENT') {
      if (error instanceof SyntaxError) refuse('store-failure', `Rehearsal report ${id} is malformed; it is not read as an empty report.`)
      throw error
    }
  }
  for (const other of tenantDirs(root)) {
    if (other.tenantId === tenant) continue
    try {
      const report = validate(JSON.parse(readFileSync(join(other.directory, `${id}.json`), 'utf8')), id)
      if (report.tenantId === other.tenantId) {
        refuse('tenant-mismatch', `Rehearsal report ${id} belongs to another tenant.`)
      }
    } catch (error) {
      if (error !== null && typeof error === 'object' && (error as { name?: unknown }).name === 'QuicksilverRefusal') throw error
      continue
    }
  }
  refuse('unknown-record', `Rehearsal report ${id} does not exist.`)
}
