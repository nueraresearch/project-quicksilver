#!/usr/bin/env node
/**
 * Native corpus rehearsal for the cutover.
 *
 * The export-to-export harness (`native-migration-rehearsal.mjs`) compares two
 * JSONL files. This script answers the other question a cutover operator asks:
 * if the workspace's Sanity-era seed corpus is written entirely through the
 * native stores, do the records land, stay stable on a second run, and stay
 * inside their tenant?
 *
 * It imports:
 * - the seed corpus (`apps/studio/seed/native.ts`) into the tenant ontology
 *   repository, one domain per ontology type;
 * - a small deterministic operator corpus into the C1 repositories, because
 *   the Sanity-era seed had no operator rows but the native operator
 *   collections are a migrated domain.
 *
 * For every domain it reports the record count and a SHA-256 digest of the
 * canonical business content (ids plus fields, excluding storage timestamps,
 * revisions and the tenant column). It then proves:
 * - a second import produces identical counts and digests with no duplicates;
 * - a second tenant receives the same corpus and does not change the first;
 * - a third tenant stays empty;
 * - the rehearsal and seed sources contain no Sanity client or GROQ.
 *
 * With `--report <dir>` it also writes the passing audit as a deterministic,
 * tenant-scoped artifact (`quicksilver/host/rehearsal-report.ts`) that the
 * console's `/api/rehearsal` routes read. A failing run writes no report.
 *
 * It does not prove a real Sanity export, asset or tombstone handling, a
 * deployed restart/restore, or owner sign-off. Those remain open.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings \
 *     scripts/native-migration-rehearsal-native.ts --root <dir> [--tenant <id>] [--report <dir>]
 *
 * Exit: 0 rehearsal passed · 1 rehearsal failed · 2 invalid input.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { seedOntologyRecords } from '../apps/studio/seed/native.ts'
import { FileStore as CmsFileStore } from '../quicksilver/cms/file-store.ts'
import { NotFoundError } from '../quicksilver/cms/errors.ts'
import { createRepositories, type RepositoryMap } from '../quicksilver/cms/repositories.ts'
import { writeRehearsalReport } from '../quicksilver/host/rehearsal-report.ts'
import { FileStore, TenantRepository } from '../quicksilver/repository/index.ts'
import type { OntologyType } from '../quicksilver/utils/types.ts'

class RehearsalInputError extends Error {}

function fail(message: string): never {
  throw new RehearsalInputError(message)
}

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

function digest(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')}`
}

/** Code-unit order, never locale collation. */
const byId = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

interface DomainResult {
  domain: string
  count: number
  digest: string
  /** Field names the rehearsal read back, so a dropped field shows as absent. */
  fields: string[]
}

/** The union of field names in a group's business content, sorted. */
function fieldNames(rows: Array<{ content: unknown }>): string[] {
  const names = new Set<string>()
  for (const row of rows) {
    if (row.content === null || typeof row.content !== 'object') continue
    for (const key of Object.keys(row.content as Record<string, unknown>)) names.add(key)
  }
  return [...names].sort(byId)
}

function domainDigest(rows: Array<{ id: string; content: unknown }>): string {
  const lines = [...rows].sort((left, right) => byId(left.id, right.id)).map((row) => `${row.id}:${digest(row.content)}`)
  return digest(lines)
}

function totalDigest(results: DomainResult[]): string {
  return digest([...results].sort((left, right) => byId(left.domain, right.domain)).map((row) => `${row.domain}:${row.count}:${row.digest}`))
}

const REHEARSAL_ACTOR = 'rehearsal-operator'

/** Storage-managed columns, excluded from business-content digests. */
const STORAGE_COLUMNS = new Set(['id', 'tenant_id', 'revision', 'created_at', 'created_by', 'updated_at', 'updated_by'])

function businessContent(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !STORAGE_COLUMNS.has(key)))
}

interface OperatorDomain {
  domain: string
  repository: string
  records: Array<Record<string, unknown>>
}

/**
 * The operator slice of the corpus. The Sanity-era seed wrote no operator
 * records, so this fixture stands in for them; it is deterministic and exists
 * to exercise the C1 repositories the host serves.
 */
function operatorCorpus(): OperatorDomain[] {
  return [
    {
      domain: 'operator.commitments',
      repository: 'CommitmentRepository',
      records: [{
        id: 'commitment-rehearsal-plan',
        title: 'Send the revised operating plan',
        direction: 'i-owe',
        status: 'open',
        dueAt: '2026-06-02T00:00:00.000Z',
      }],
    },
    {
      domain: 'operator.scheduled-items',
      repository: 'ScheduledItemRepository',
      records: [{
        id: 'scheduled-rehearsal-review',
        title: 'Weekly review',
        kind: 'review-block',
        startsAt: '2026-06-01T12:00:00.000Z',
        status: 'upcoming',
      }],
    },
    {
      domain: 'operator.reviews',
      repository: 'OperatorReviewRepository',
      records: [{
        id: 'review-rehearsal-daily',
        title: 'Daily review',
        cadence: 'daily',
        periodStart: '2026-05-31T00:00:00.000Z',
        periodEnd: '2026-06-01T00:00:00.000Z',
        summary: 'One decision needs a human.',
        highlights: [],
        metrics: { pendingDecisionsCount: 1 },
        generatedAt: '2026-06-01T00:00:00.000Z',
        generatedBy: 'rehearsal',
      }],
    },
    {
      domain: 'operator.metrics',
      repository: 'MetricRepository',
      records: [{ id: 'metric-rehearsal-revenue', name: 'Net revenue', value: 12500, unit: 'usd', direction: 'higher-better' }],
    },
    {
      domain: 'operator.experiments',
      repository: 'ExperimentRepository',
      records: [{
        id: 'experiment-rehearsal-onboarding',
        experimentId: 'exp-rehearsal-onboarding',
        hypothesis: 'A shorter onboarding lifts activation.',
        status: 'running',
        budgetUsd: 500,
      }],
    },
  ]
}

/** Every ontology domain in the seed corpus, with the source business content. */
function ontologyCorpus(): Array<{ domain: string; type: OntologyType; records: Array<{ id: string; fields: Record<string, unknown> }> }> {
  return seedOntologyRecords().map((group) => ({
    domain: group.name,
    type: group.type,
    records: group.records.map((record) => ({ id: record.id, fields: record.fields })),
  }))
}

function repositoriesAt(root: string): RepositoryMap {
  return createRepositories(new CmsFileStore({ root }))
}

/** C1 ids are unique across tenants, so a second tenant's corpus is namespaced. */
function scopedId(id: string, suffix: string): string {
  return `${id}${suffix}`
}

function unscopedId(id: string, suffix: string): string {
  return suffix !== '' && id.endsWith(suffix) ? id.slice(0, -suffix.length) : id
}

async function importOntology(root: string, tenantId: string, idSuffix = ''): Promise<void> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  for (const group of seedOntologyRecords()) {
    for (const record of group.records) {
      await repository.put(scope, { ...record, id: scopedId(record.id, idSuffix) })
    }
  }
}

async function importOperators(root: string, tenantId: string, idSuffix = ''): Promise<void> {
  const repositories = repositoriesAt(root)
  for (const group of operatorCorpus()) {
    const repository = repositories[group.repository]
    if (repository === undefined) fail(`the C1 catalog has no ${group.repository}`)
    for (const record of group.records) {
      const { id, ...input } = record
      const storedId = scopedId(String(id), idSuffix)
      try {
        await repository.get(tenantId, storedId)
        continue
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error
      }
      repository.createSync(tenantId, input, { actorId: REHEARSAL_ACTOR, id: storedId })
    }
  }
}

async function readOntology(root: string, tenantId: string, idSuffix = ''): Promise<DomainResult[]> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const results: DomainResult[] = []
  for (const group of ontologyCorpus()) {
    const records = await repository.list(scope, group.type)
    const rows = records.map((record) => ({ id: unscopedId(record.id, idSuffix), content: record.fields }))
    results.push({ domain: group.domain, count: rows.length, digest: domainDigest(rows), fields: fieldNames(rows) })
  }
  return results
}

async function readOperators(root: string, tenantId: string, idSuffix = ''): Promise<DomainResult[]> {
  const repositories = repositoriesAt(root)
  const results: DomainResult[] = []
  for (const group of operatorCorpus()) {
    const repository = repositories[group.repository]
    if (repository === undefined) fail(`the C1 catalog has no ${group.repository}`)
    const page = await repository.list(tenantId, { limit: 100 })
    const rows = page.items.map((row) => ({ id: unscopedId(String(row.id), idSuffix), content: businessContent(row) }))
    results.push({ domain: group.domain, count: rows.length, digest: domainDigest(rows), fields: fieldNames(rows) })
  }
  return results
}

async function report(root: string, tenantId: string, idSuffix = ''): Promise<DomainResult[]> {
  return [...(await readOntology(root, tenantId, idSuffix)), ...(await readOperators(root, tenantId, idSuffix))]
}

function same(a: DomainResult[], b: DomainResult[]): boolean {
  return a.length === b.length
    && a.every((row, index) => row.domain === b[index]?.domain && row.count === b[index]?.count && row.digest === b[index]?.digest)
}

function assertEmpty(results: DomainResult[], tenant: string, problems: string[]): void {
  for (const row of results) {
    if (row.count !== 0) problems.push(`${tenant} is not empty: ${row.domain} has ${row.count} records`)
  }
}

/** The seed path must not reach Sanity, statically or at runtime. */
function assertNoSanity(problems: string[]): void {
  const files = [
    'apps/studio/seed/native.ts',
    'apps/studio/seed/loader.ts',
    'apps/studio/seed/processes.ts',
    'scripts/native-migration-rehearsal-native.ts',
  ]
  // Split so this checker's own list does not trip its scan.
  const forbidden = ['@sanity' + '/client', 'getSanity' + 'Client', 'requireStudio' + 'SanityClient', 'SANITY_' + 'WRITE_TOKEN', 'client.' + 'fetch(', '*[_' + 'type']
  for (const file of files) {
    const source = readFileSync(path.resolve(file), 'utf8')
    for (const token of forbidden) {
      if (source.includes(token)) problems.push(`${file} still references ${token}`)
    }
  }
}

interface Options {
  root: string
  tenant: string
  otherTenant: string
  emptyTenant: string
  /** Where to write the passing audit; absent means print only. */
  report?: string
}

function parseOptions(argv: string[]): Options {
  const options: Record<string, string> = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`missing value for --${key}`)
    options[key] = value
    index += 1
  }
  if (options.root === undefined || options.root.trim() === '') fail('the rehearsal needs --root <dir>')
  const tenant = options.tenant ?? 'tenant-rehearsal'
  return {
    root: path.resolve(options.root),
    tenant,
    otherTenant: options['other-tenant'] ?? `${tenant}-other`,
    emptyTenant: `${tenant}-empty`,
    ...(options.report === undefined ? {} : { report: path.resolve(options.report) }),
  }
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2))
  if (!existsSync(options.root)) mkdirSync(options.root, { recursive: true, mode: 0o700 })

  const source = [
    ...ontologyCorpus().map((group) => ({
      domain: group.domain,
      rows: group.records.map((record) => ({ id: record.id, content: record.fields })),
    })),
    ...operatorCorpus().map((group) => ({
      domain: group.domain,
      rows: group.records.map((record) => ({ id: String(record.id), content: businessContent(record) })),
    })),
  ].map((group) => ({ ...group, fields: fieldNames(group.rows) }))

  const problems: string[] = []
  const absentFields: string[] = []

  console.log('NATIVE CORPUS REHEARSAL')
  console.log(`root: ${options.root}`)
  console.log(`tenant: ${options.tenant}`)
  console.log(`corpus: ${source.reduce((sum, group) => sum + group.rows.length, 0)} source records in ${source.length} domains`)

  await importOntology(options.root, options.tenant)
  await importOperators(options.root, options.tenant)
  const first = await report(options.root, options.tenant)

  for (const result of first) {
    const expected = source.find((group) => group.domain === result.domain)
    if (expected === undefined) {
      problems.push(`unexpected native domain ${result.domain}`)
      continue
    }
    if (result.count !== expected.rows.length) problems.push(`${result.domain}: ${result.count} rehearsal records for ${expected.rows.length} source records`)
    const expectedDigest = domainDigest(expected.rows)
    if (result.digest !== expectedDigest) problems.push(`${result.domain}: rehearsal digest ${result.digest} does not match the source digest ${expectedDigest}`)
    const absent = expected.fields.filter((field) => !result.fields.includes(field))
    absentFields.push(...absent.map((field) => `${result.domain}.${field}`))
    // A field the source carried but the rehearsal cannot read back is reported
    // as absent. It is never dropped from the report and never invented.
    console.log(
      `domain ${result.domain}: source ${expected.rows.length}, rehearsal ${result.count}, digest ${result.digest} ${result.digest === expectedDigest ? '=' : '!='} source ${expectedDigest}`,
    )
    if (absent.length > 0) console.log(`  absent fields: ${absent.join(', ')}`)
  }
  for (const expected of source) {
    if (!first.some((result) => result.domain === expected.domain)) problems.push(`native store did not report the ${expected.domain} domain`)
  }
  console.log(`total: ${first.reduce((sum, row) => sum + row.count, 0)} records, digest ${totalDigest(first)}`)
  console.log(
    absentFields.length === 0
      ? `absent fields: none across ${first.length} domains`
      : `absent fields: ${absentFields.length} field(s) absent from the rehearsal: ${absentFields.join(', ')}`,
  )

  // Second run: same corpus, same store. Counts, digests and row counts must not move.
  await importOntology(options.root, options.tenant)
  await importOperators(options.root, options.tenant)
  const second = await report(options.root, options.tenant)
  for (const row of second) {
    const before = first.find((candidate) => candidate.domain === row.domain)
    if (before === undefined || before.count !== row.count || before.digest !== row.digest) {
      problems.push(`${row.domain} changed on the second run: ${before?.count ?? 'missing'} -> ${row.count}, ${before?.digest ?? 'missing'} -> ${row.digest}`)
    }
  }
  console.log(`second run: ${same(first, second) ? 'identical counts and digests (idempotent, no duplicates)' : 'CHANGED'}`)

  // A second tenant receives the same corpus under namespaced ids; the first
  // tenant is untouched and a third is empty.
  const isolationSuffix = '-isolation'
  await importOntology(options.root, options.otherTenant, isolationSuffix)
  await importOperators(options.root, options.otherTenant, isolationSuffix)
  const other = await report(options.root, options.otherTenant, isolationSuffix)
  if (!same(first, other)) problems.push('the second tenant did not receive an identical corpus')
  const primaryAfter = await report(options.root, options.tenant)
  if (!same(first, primaryAfter)) problems.push('importing into the second tenant changed the first tenant')
  const empty = await report(options.root, options.emptyTenant)
  assertEmpty(empty, options.emptyTenant, problems)
  console.log(`tenant isolation: ${same(first, other) ? 'second tenant matches under namespaced ids, primary unchanged' : 'FAILED'}; ${empty.every((row) => row.count === 0) ? 'third tenant empty' : 'third tenant not empty'}`)

  assertNoSanity(problems)
  console.log(`sanity: ${problems.some((problem) => problem.includes('references')) ? 'Sanity reference found' : 'no Sanity client, GROQ or write token in the rehearsal or seed path'}`)

  if (problems.length === 0 && options.report !== undefined) {
    mkdirSync(options.report, { recursive: true, mode: 0o700 })
    const artifact = writeRehearsalReport(options.report, {
      tenantId: options.tenant,
      domains: first.map((row) => {
        const expected = source.find((group) => group.domain === row.domain)
        return {
          domain: row.domain,
          count: row.count,
          digest: row.digest,
          sourceCount: expected?.rows.length ?? 0,
          sourceDigest: domainDigest(expected?.rows ?? []),
          fields: row.fields,
          absentFields: (expected?.fields ?? []).filter((field) => !row.fields.includes(field)),
        }
      }),
      total: { count: first.reduce((sum, row) => sum + row.count, 0), digest: totalDigest(first) },
    })
    console.log(`report: ${artifact.id} written for ${options.tenant}`)
  }

  if (problems.length > 0) {
    console.log('')
    console.log(`NATIVE CORPUS REHEARSAL FAILED: ${problems.length} problem(s).`)
    for (const problem of problems) console.log(`  - ${problem}`)
    console.log('This is not a pass.')
    return 1
  }
  console.log('')
  console.log(
    `NATIVE CORPUS REHEARSAL OK: ${first.length} domains, ${first.reduce((sum, row) => sum + row.count, 0)} records, digest ${totalDigest(first)}, absent fields: ${absentFields.length}.`,
  )
  return 0
}

main().then(
  (code) => { process.exitCode = code },
  (error: unknown) => {
    if (error instanceof RehearsalInputError) {
      console.error(`NATIVE CORPUS REHEARSAL FAILED (input): ${error.message}`)
      console.error('This is not a pass.')
      process.exitCode = 2
    } else {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`NATIVE CORPUS REHEARSAL FAILED (store): ${message}`)
      console.error('This is not a pass.')
      process.exitCode = 1
    }
  },
)
