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
 * For every store it reports the record count and a SHA-256 digest of the
 * canonical business content (ids plus fields, excluding storage timestamps,
 * revisions and the tenant column), and compares it with the source corpus.
 * The stores are the ontology domains, the derived decision artifacts (policy
 * snapshots, approvals, audit entries, rollbacks), the operator collections and
 * the host shadow log. It then proves:
 * - a second import produces identical counts and digests, writes nothing and
 *   creates no duplicates;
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
import { DECISION_LIFECYCLE_PROCESS, DecisionLifecycle } from '../quicksilver/engine/decisionLifecycle.ts'
import { FileStore as CmsFileStore } from '../quicksilver/cms/file-store.ts'
import { NotFoundError } from '../quicksilver/cms/errors.ts'
import { createRepositories, type RepositoryMap } from '../quicksilver/cms/repositories.ts'
import { writeRehearsalReport } from '../quicksilver/host/rehearsal-report.ts'
import { createHostShadowStore } from '../quicksilver/host/shadow-store.ts'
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

interface WriteRun {
  written: number
  unchanged: number
  /** Records already present with different content: reported, never overwritten. */
  drifted: number
}

/**
 * The decision artifacts that live inside each decision record. They are not a
 * separate table, so the rehearsal projects them out and audits them as their
 * own stores: a migrated policy snapshot, approval, audit entry or rollback is
 * counted and digested where it actually lives.
 */
function decisionArtifacts(records: Array<{ id: string; fields: Record<string, unknown> }>): Array<{ domain: string; rows: Array<{ id: string; content: unknown }> }> {
  const snapshots: Array<{ id: string; content: unknown }> = []
  const approvals: Array<{ id: string; content: unknown }> = []
  const audit: Array<{ id: string; content: unknown }> = []
  const rollbacks: Array<{ id: string; content: unknown }> = []
  const objectOf = (value: unknown): Record<string, unknown> | undefined =>
    value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined

  for (const record of records) {
    const fields = record.fields
    const checks = Array.isArray(fields.policyChecks)
      ? fields.policyChecks
      : Array.isArray(fields.policySnapshot)
        ? fields.policySnapshot
        : []
    checks.forEach((check, index) => {
      snapshots.push({ id: `${record.id}#policy-${index}`, content: { decisionId: record.id, ...(objectOf(check) ?? { value: check }) } })
    })

    const approval = objectOf(fields.approvalRecord)
    if (approval !== undefined) approvals.push({ id: record.id, content: { decisionId: record.id, ...approval } })
    else if (typeof fields.approvedBy === 'string') {
      approvals.push({ id: record.id, content: { decisionId: record.id, approvedBy: fields.approvedBy, approvedAt: fields.approvedAt ?? null } })
    }

    if (Array.isArray(fields.audit)) {
      fields.audit.forEach((entry, index) => {
        audit.push({ id: `${record.id}#audit-${index}`, content: { decisionId: record.id, ...(objectOf(entry) ?? { value: entry }) } })
      })
    }

    const rollback = objectOf(fields.rollback)
    if (rollback !== undefined) rollbacks.push({ id: record.id, content: { decisionId: record.id, ...rollback } })
    else if (typeof fields.rollbackDecisionId === 'string') {
      rollbacks.push({ id: record.id, content: { decisionId: record.id, rollbackDecisionId: fields.rollbackDecisionId } })
    }
  }

  return [
    { domain: 'decision.policy-snapshots', rows: snapshots },
    { domain: 'decision.approvals', rows: approvals },
    { domain: 'decision.audit', rows: audit },
    { domain: 'decision.rollbacks', rows: rollbacks },
  ]
}

/**
 * The decision process definition is a migrated store of its own: the
 * lifecycle keeps it as a `decision-process` record in the tenant's
 * `workflow` type, not as a field on a decision. The rehearsal writes it
 * through the same `defineProcess` call the console uses, so the record, its
 * version and its structured transitions are audited like every other store.
 */
const PROCESS_DOMAIN = 'decision.process-definitions'
const PROCESS_RECORD_ID = `process-${DECISION_LIFECYCLE_PROCESS.id}`

function processDefinitionContent(): Record<string, unknown> {
  return {
    kind: 'decision-process',
    name: DECISION_LIFECYCLE_PROCESS.name,
    version: DECISION_LIFECYCLE_PROCESS.version,
    states: [...DECISION_LIFECYCLE_PROCESS.states],
    transitions: DECISION_LIFECYCLE_PROCESS.transitions.map((transition) => ({ ...transition })),
  }
}

function processDefinitionRows(): Array<{ id: string; content: unknown }> {
  return [{ id: PROCESS_RECORD_ID, content: processDefinitionContent() }]
}

/** Write the process definition once; a stored definition is compared, not rewritten. */
async function importDecisionProcess(root: string, tenantId: string): Promise<WriteRun> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const lifecycle = new DecisionLifecycle({
    repository,
    // `defineProcess` never authorizes; a decision transition reaching this
    // stub would be a rehearsal bug, so it throws rather than allowing one.
    authorize: () => {
      throw new Error('the rehearsal writes the process definition only')
    },
  })
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  const existing = await repository.get(scope, 'workflow', PROCESS_RECORD_ID)
  if (existing === undefined) {
    await lifecycle.defineProcess(scope, DECISION_LIFECYCLE_PROCESS)
    run.written += 1
    return run
  }
  if (digest(existing.fields) === digest(processDefinitionContent())) run.unchanged += 1
  else run.drifted += 1
  return run
}

async function readDecisionProcess(root: string, tenantId: string): Promise<DomainResult> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const rows = (await repository.list(scope, 'workflow'))
    .filter((record) => record.fields.kind === 'decision-process')
    .map((record) => ({ id: record.id, content: record.fields }))
  return { domain: PROCESS_DOMAIN, count: rows.length, digest: domainDigest(rows), fields: fieldNames(rows) }
}

function repositoriesAt(root: string): RepositoryMap {
  return createRepositories(new CmsFileStore({ root }))
}

/** The host shadow log's own directory, so it never shares a file with the ontology store. */
function shadowRoot(root: string): string {
  return path.join(root, 'host-shadow')
}

const SHADOW_ID = 'shadow-rehearsal-parameter-change'
const SHADOW_SOURCE: Record<string, unknown> = {
  intentId: 'manual',
  department: 'operations',
  description: 'Rehearsal: would approve the CNC 2 parameter change.',
  proposedAt: '2026-06-01T09:00:00.000Z',
  kernel: { recommendation: 'request-approval', riskLevel: 5 },
  prediction: { accept: 0.42, observations: 12, model: 'rehearsal-model' },
  features: { riskLevel: 5 },
}
const SHADOW_OVERLAY = { verdict: 'accepted', outcome: 'good', note: 'Rehearsal overlay.' }

/** Project only the authored shadow content, so storage columns never enter the digest. */
function shadowContent(record: Record<string, unknown>): Record<string, unknown> {
  const projection: Record<string, unknown> = {
    intentId: record.intentId,
    department: record.department,
    description: record.description,
    proposedAt: record.proposedAt,
    kernel: record.kernel,
    source: record.source,
    executed: record.executed,
    verdict: record.verdict ?? null,
    outcome: record.outcome ?? null,
    note: record.note ?? null,
  }
  if (record.prediction !== undefined) projection.prediction = record.prediction
  if (record.features !== undefined) projection.features = record.features
  return projection
}

function shadowSourceRows(): Array<{ id: string; content: unknown }> {
  return [{ id: SHADOW_ID, content: shadowContent({ ...SHADOW_SOURCE, source: 'human', executed: false, ...SHADOW_OVERLAY }) }]
}

async function importShadow(root: string, tenantId: string, idSuffix = ''): Promise<WriteRun> {
  const store = createHostShadowStore(shadowRoot(root))
  const id = scopedId(SHADOW_ID, idSuffix)
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  const before = (await store.list(tenantId)).find((row) => row.id === id)
  if (before === undefined) {
    await store.create(tenantId, SHADOW_SOURCE, REHEARSAL_ACTOR, id)
    run.written += 1
  } else {
    run.unchanged += 1
  }
  const row = (await store.list(tenantId)).find((candidate) => candidate.id === id)
  if (row !== undefined && row.verdict === null) {
    await store.updateOverlay(tenantId, id, { expectedRevision: row.revision, ...SHADOW_OVERLAY }, REHEARSAL_ACTOR)
    run.written += 1
  } else if (row !== undefined) {
    run.unchanged += 1
  }
  return run
}

async function readShadow(root: string, tenantId: string, idSuffix = ''): Promise<DomainResult> {
  const store = createHostShadowStore(shadowRoot(root))
  const rows = (await store.list(tenantId)).map((row) => ({
    id: unscopedId(String(row.id), idSuffix),
    content: shadowContent(row as Record<string, unknown>),
  }))
  return { domain: 'host.shadow', count: rows.length, digest: domainDigest(rows), fields: fieldNames(rows) }
}

/** C1 ids are unique across tenants, so a second tenant's corpus is namespaced. */
function scopedId(id: string, suffix: string): string {
  return `${id}${suffix}`
}

function unscopedId(id: string, suffix: string): string {
  return suffix !== '' && id.endsWith(suffix) ? id.slice(0, -suffix.length) : id
}

/**
 * Write the ontology corpus. A record whose fields already match the stored
 * record is not written again, so a second rehearsal leaves every file and
 * timestamp alone (the same rule the seed follows). A stored record that differs
 * from the source is reported as drift and left untouched: a rehearsal must not
 * repair the very divergence it is supposed to prove.
 */
async function importOntology(root: string, tenantId: string, idSuffix = ''): Promise<WriteRun> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  for (const group of seedOntologyRecords()) {
    for (const record of group.records) {
      const id = scopedId(record.id, idSuffix)
      const existing = await repository.get(scope, record.type, id)
      if (existing !== undefined) {
        if (JSON.stringify(existing.fields) === JSON.stringify(record.fields)) run.unchanged += 1
        else run.drifted += 1
        continue
      }
      await repository.put(scope, { ...record, id })
      run.written += 1
    }
  }
  return run
}

async function importOperators(root: string, tenantId: string, idSuffix = ''): Promise<WriteRun> {
  const repositories = repositoriesAt(root)
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  for (const group of operatorCorpus()) {
    const repository = repositories[group.repository]
    if (repository === undefined) fail(`the C1 catalog has no ${group.repository}`)
    for (const record of group.records) {
      const { id, ...input } = record
      const storedId = scopedId(String(id), idSuffix)
      try {
        await repository.get(tenantId, storedId)
        run.unchanged += 1
        continue
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error
      }
      repository.createSync(tenantId, input, { actorId: REHEARSAL_ACTOR, id: storedId })
      run.written += 1
    }
  }
  return run
}

async function readOntology(root: string, tenantId: string, idSuffix = ''): Promise<DomainResult[]> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const results: DomainResult[] = []
  for (const group of ontologyCorpus()) {
    const records = (await repository.list(scope, group.type)).filter(
      // The decision process definition lives in the same `workflow` type; it is
      // audited as `decision.process-definitions`, never as a seed workflow.
      (record) => group.type !== 'workflow' || record.fields.kind !== 'decision-process',
    )
    const rows = records.map((record) => ({ id: unscopedId(record.id, idSuffix), content: record.fields }))
    results.push({ domain: group.domain, count: rows.length, digest: domainDigest(rows), fields: fieldNames(rows) })
    if (group.type === 'decision') {
      const fieldsByDecision = records.map((record) => ({ id: unscopedId(record.id, idSuffix), fields: record.fields }))
      for (const artifact of decisionArtifacts(fieldsByDecision)) {
        results.push({ domain: artifact.domain, count: artifact.rows.length, digest: domainDigest(artifact.rows), fields: fieldNames(artifact.rows) })
      }
    }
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
  return [
    ...(await readOntology(root, tenantId, idSuffix)),
    await readDecisionProcess(root, tenantId),
    ...(await readOperators(root, tenantId, idSuffix)),
    await readShadow(root, tenantId, idSuffix),
  ]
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

  const ontologySource = ontologyCorpus().flatMap((group) => {
    const rows = group.records.map((record) => ({ id: record.id, content: record.fields }))
    return group.type === 'decision' ? [{ domain: group.domain, rows }, ...decisionArtifacts(group.records)] : [{ domain: group.domain, rows }]
  })
  const source = [
    ...ontologySource,
    ...processDefinitionRows().map((row) => ({ domain: PROCESS_DOMAIN, rows: [row] })),
    ...operatorCorpus().map((group) => ({
      domain: group.domain,
      rows: group.records.map((record) => ({ id: String(record.id), content: businessContent(record) })),
    })),
    { domain: 'host.shadow', rows: shadowSourceRows() },
  ].map((group) => ({ ...group, fields: fieldNames(group.rows) }))

  const problems: string[] = []
  const absentFields: string[] = []

  console.log('NATIVE CORPUS REHEARSAL')
  console.log(`root: ${options.root}`)
  console.log(`tenant: ${options.tenant}`)
  console.log(`corpus: ${source.reduce((sum, group) => sum + group.rows.length, 0)} source records in ${source.length} domains`)

  const firstWrite: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  const addRun = (run: WriteRun): void => {
    firstWrite.written += run.written
    firstWrite.unchanged += run.unchanged
    firstWrite.drifted += run.drifted
  }
  addRun(await importOntology(options.root, options.tenant))
  addRun(await importDecisionProcess(options.root, options.tenant))
  addRun(await importOperators(options.root, options.tenant))
  addRun(await importShadow(options.root, options.tenant))
  console.log(`first import: ${firstWrite.written} writes, ${firstWrite.unchanged} already matched, ${firstWrite.drifted} drifted`)
  if (firstWrite.drifted !== 0) problems.push(`${firstWrite.drifted} stored record(s) differ from the source corpus; the rehearsal does not overwrite them`)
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

  // Second run: same corpus, same store. Counts, digests and row counts must not
  // move, and nothing may be written again.
  const secondWrite: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  const addSecond = (run: WriteRun): void => {
    secondWrite.written += run.written
    secondWrite.unchanged += run.unchanged
    secondWrite.drifted += run.drifted
  }
  addSecond(await importOntology(options.root, options.tenant))
  addSecond(await importDecisionProcess(options.root, options.tenant))
  addSecond(await importOperators(options.root, options.tenant))
  addSecond(await importShadow(options.root, options.tenant))
  const second = await report(options.root, options.tenant)
  for (const row of second) {
    const before = first.find((candidate) => candidate.domain === row.domain)
    if (before === undefined || before.count !== row.count || before.digest !== row.digest) {
      problems.push(`${row.domain} changed on the second run: ${before?.count ?? 'missing'} -> ${row.count}, ${before?.digest ?? 'missing'} -> ${row.digest}`)
    }
  }
  console.log(`second run: ${same(first, second) ? 'identical counts and digests (idempotent, no duplicates)' : 'CHANGED'}; ${secondWrite.written} writes, ${secondWrite.unchanged} already matched, ${secondWrite.drifted} drifted`)
  if (secondWrite.written !== 0) problems.push(`the second run wrote ${secondWrite.written} record(s); a replay must write nothing`)
  if (secondWrite.drifted !== 0) problems.push(`the second run found ${secondWrite.drifted} drifted record(s)`)

  // A second tenant receives the same corpus under namespaced ids; the first
  // tenant is untouched and a third is empty.
  const isolationSuffix = '-isolation'
  await importOntology(options.root, options.otherTenant, isolationSuffix)
  await importDecisionProcess(options.root, options.otherTenant)
  await importOperators(options.root, options.otherTenant, isolationSuffix)
  await importShadow(options.root, options.otherTenant, isolationSuffix)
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
