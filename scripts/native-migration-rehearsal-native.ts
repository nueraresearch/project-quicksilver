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
 * snapshots, approvals, audit entries, rollbacks), the decision process
 * definition, the operator collections and the host shadow log. The decision
 * artifacts are not empty: a deterministic lifecycle fixture proposes a
 * decision, has it approved and executed, observes a deviation, proposes a
 * rollback, approves the rollback and executes it, closing the parent decision,
 * all through `DecisionLifecycle` on a fixed clock. It then proves:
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
 * `--read-only` (aliases `--dry-run`, `--check`) audits an existing native root
 * without writing records, creating directories or writing a report. An absent
 * root is reported as empty and fails the source comparison, never created.
 * Every run refuses a legacy Sanity selector before touching storage.
 *
 * It does not prove a real Sanity export, asset or tombstone handling, a
 * deployed restart/restore, or owner sign-off. Those remain open.
 *
 * Usage:
 *   node --experimental-strip-types --no-warnings \
 *     scripts/native-migration-rehearsal-native.ts --root <dir> [--tenant <id>] [--report <dir>] [--read-only]
 *
 * Exit: 0 rehearsal passed · 1 rehearsal failed · 2 invalid input.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { seedOntologyRecords } from '../apps/studio/seed/native.ts'
import { legacySanitySelection } from '../quicksilver/engine/entityDirectory.ts'
import { DECISION_LIFECYCLE_PROCESS, DecisionLifecycle } from '../quicksilver/engine/decisionLifecycle.ts'
import { FileStore as CmsFileStore } from '../quicksilver/cms/file-store.ts'
import { NotFoundError } from '../quicksilver/cms/errors.ts'
import { createRepositories, type RepositoryMap } from '../quicksilver/cms/repositories.ts'
import { writeRehearsalReport } from '../quicksilver/host/rehearsal-report.ts'
import { createHostShadowStore } from '../quicksilver/host/shadow-store.ts'
import { FileStore, MemoryStore, TenantRepository } from '../quicksilver/repository/index.ts'
import type { NewOntologyRecord, OntologyRecord, OntologyType } from '../quicksilver/utils/types.ts'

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

    // The lifecycle stores a policy snapshot as one object, not a checks list.
    const snapshot = objectOf(fields.policySnapshot)
    if (!Array.isArray(fields.policyChecks) && !Array.isArray(fields.policySnapshot) && snapshot !== undefined) {
      snapshots.push({ id: `${record.id}#policy`, content: { decisionId: record.id, ...snapshot } })
    }

    // A rollback is its own decision record, created by the lifecycle with
    // `kind: rollback` and `rollbackOf`. Imported records may instead point at
    // the rollback from the parent; both shapes describe one rollback store row.
    if (fields.kind === 'rollback' && typeof fields.rollbackOf === 'string') {
      rollbacks.push({
        id: record.id,
        content: {
          decisionId: record.id,
          rollbackOf: fields.rollbackOf,
          status: fields.status,
          description: fields.description,
          deviation: fields.deviation,
        },
      })
    } else {
      const rollback = objectOf(fields.rollback)
      if (rollback !== undefined) rollbacks.push({ id: record.id, content: { decisionId: record.id, ...rollback } })
      else if (typeof fields.rollbackDecisionId === 'string') {
        rollbacks.push({ id: record.id, content: { decisionId: record.id, rollbackDecisionId: fields.rollbackDecisionId } })
      }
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

/**
 * A deterministic decision that really goes through the lifecycle.
 *
 * The seed decision is `awaiting-approval`, so the approval, audit and rollback
 * stores would otherwise be empty on both sides. This fixture drives one
 * decision through propose, approve, execute, observe a deviation, propose a
 * rollback, approve the rollback and execute it through `DecisionLifecycle`,
 * with a fixed clock so every timestamp, id and digest is the same on every run
 * and on every machine. The rollback closes the parent decision: the parent
 * ends `rolled-back` and the rollback record ends `executed`. The expected
 * rows come from a reference run against the in-memory store; the rehearsal
 * writes the same sequence through the file store and compares the read-back.
 * A second run finds both records and writes nothing.
 */
const LIFECYCLE_FIXTURE_AT = '2026-06-01T09:00:00.000Z'
const LIFECYCLE_FIXTURE_DECISION_ID = 'decision-rehearsal-lifecycle'
const LIFECYCLE_FIXTURE_APPROVER = 'entity-marcus-webb'
const LIFECYCLE_FIXTURE_REQUESTER = 'entity-diego-ruiz'
const LIFECYCLE_FIXTURE_EXECUTOR = 'entity-lisa-park'
const LIFECYCLE_FIXTURE_OBSERVER = 'entity-tom-bradley'
const LIFECYCLE_REFERENCE_TENANT = 'tenant-rehearsal-reference'

/** One instant for every lifecycle write, so the fixture never depends on wall time. */
function lifecycleClock(): () => Date {
  return () => new Date(LIFECYCLE_FIXTURE_AT)
}

/** The entities and capability the fixture resolves against, for the in-memory reference run. */
function lifecyclePrerequisites(): NewOntologyRecord[] {
  return [
    { id: 'entity-engineering-agent', type: 'entity', fields: { name: 'Engineering Agent', kind: 'agent' } },
    { id: 'cap-process-param', type: 'capability', fields: { name: 'Process parameter change' } },
    { id: LIFECYCLE_FIXTURE_APPROVER, type: 'entity', fields: { name: 'Marcus Webb', kind: 'human' } },
    { id: LIFECYCLE_FIXTURE_REQUESTER, type: 'entity', fields: { name: 'Diego Ruiz', kind: 'human' } },
    { id: LIFECYCLE_FIXTURE_EXECUTOR, type: 'entity', fields: { name: 'Lisa Park', kind: 'human' } },
    { id: LIFECYCLE_FIXTURE_OBSERVER, type: 'entity', fields: { name: 'Tom Bradley', kind: 'human' } },
  ]
}

type FixtureRow = { id: string; fields: Record<string, unknown> }

/**
 * Run the one fixture sequence and read both decision records back. The
 * authorization port says the kernel would request a human approval; the
 * approval itself is the human step the lifecycle requires.
 */
async function runLifecycleFixture(repository: TenantRepository, tenantId: string): Promise<FixtureRow[]> {
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  for (const record of lifecyclePrerequisites()) {
    if ((await repository.get(scope, record.type, record.id)) === undefined) {
      await repository.put(scope, record)
    }
  }
  const lifecycle = new DecisionLifecycle({
    repository,
    authorize: () => ({ authorized: true, recommendation: 'request-approval' }),
  })
  await lifecycle.defineProcess(scope, DECISION_LIFECYCLE_PROCESS)
  const proposed = await lifecycle.propose(scope, {
    id: LIFECYCLE_FIXTURE_DECISION_ID,
    title: 'Rehearsal: raise the CNC 2 feed rate by 3%',
    description: 'A deterministic decision approved, executed, observed with a deviation and rolled back.',
    selectedAction: 'Raise the CNC 2 feed rate by 3%',
    actorId: 'entity-engineering-agent',
    capabilityId: 'cap-process-param',
    riskLevel: 3,
    requiredApproval: true,
    processDefinitionId: DECISION_LIFECYCLE_PROCESS.id,
  })
  await lifecycle.approve(scope, proposed.id, {
    approvedBy: LIFECYCLE_FIXTURE_APPROVER,
    human: true,
    justification: 'The change is reversible and the risk is bounded.',
  })
  await lifecycle.execute(scope, proposed.id, {
    executedBy: LIFECYCLE_FIXTURE_EXECUTOR,
    human: true,
    outcome: 'succeeded',
  })
  await lifecycle.observe(scope, proposed.id, {
    observedBy: LIFECYCLE_FIXTURE_OBSERVER,
    human: true,
    note: 'Surface finish moved outside tolerance after the change.',
    deviation: true,
  })
  const rollback = await lifecycle.rollback(scope, proposed.id, {
    requestedBy: LIFECYCLE_FIXTURE_REQUESTER,
    human: true,
    reason: 'The deviation put the batch outside tolerance; return to the last known-good parameter.',
    deviation: { detected: true },
  })
  // The rollback needs its own approval and execution. Executing it closes the
  // parent: the parent ends rolled-back and the rollback ends executed.
  await lifecycle.approve(scope, rollback.id, {
    approvedBy: LIFECYCLE_FIXTURE_APPROVER,
    human: true,
    justification: 'Reverting restores the last known-good parameter.',
  })
  await lifecycle.execute(scope, rollback.id, {
    executedBy: LIFECYCLE_FIXTURE_EXECUTOR,
    human: true,
    outcome: 'succeeded',
  })
  const rows: FixtureRow[] = []
  for (const id of [proposed.id, rollback.id]) {
    const record = await repository.get(scope, 'decision', id)
    if (record === undefined) fail(`the lifecycle fixture did not store decision ${id}`)
    rows.push({ id: record.id, fields: record.fields })
  }
  return rows
}

/** The expected fixture rows, from a reference run against the in-memory store. */
async function referenceLifecycleRecords(): Promise<FixtureRow[]> {
  return runLifecycleFixture(new TenantRepository(new MemoryStore(), { now: lifecycleClock() }), LIFECYCLE_REFERENCE_TENANT)
}

/** Write the fixture through the file store once; a replay compares it and writes nothing. */
async function importDecisionLifecycleFixture(root: string, tenantId: string, expected: FixtureRow[]): Promise<WriteRun> {
  const repository = new TenantRepository(new FileStore(root), { now: lifecycleClock() })
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const stored: Array<OntologyRecord | undefined> = []
  for (const row of expected) stored.push(await repository.get(scope, 'decision', row.id))
  if (stored.every((record) => record === undefined)) {
    await runLifecycleFixture(repository, tenantId)
    return { written: expected.length, unchanged: 0, drifted: 0 }
  }
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  expected.forEach((row, index) => {
    const record = stored[index]
    if (record !== undefined && digest(record.fields) === digest(row.fields)) run.unchanged += 1
    else run.drifted += 1
  })
  return run
}

/**
 * Copy the expected fixture rows into the second tenant. The isolation pass
 * proves tenant separation, not the lifecycle again, so it imports the records
 * the reference run produced.
 */
async function importDecisionLifecycleFixtureCopy(root: string, tenantId: string, expected: FixtureRow[]): Promise<WriteRun> {
  const repository = new TenantRepository(new FileStore(root), { now: lifecycleClock() })
  const scope = { tenantId, principalId: REHEARSAL_ACTOR }
  const run: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  for (const row of expected) {
    const record = await repository.get(scope, 'decision', row.id)
    if (record === undefined) {
      await repository.put(scope, { id: row.id, type: 'decision', fields: row.fields })
      run.written += 1
    } else if (digest(record.fields) === digest(row.fields)) {
      run.unchanged += 1
    } else {
      run.drifted += 1
    }
  }
  return run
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
  const expected = shadowContent({ ...SHADOW_SOURCE, source: 'human', executed: false, ...SHADOW_OVERLAY })
  const before = (await store.list(tenantId)).find((row) => row.id === id)
  if (before !== undefined) {
    return digest(shadowContent(before as Record<string, unknown>)) === digest(expected)
      ? { written: 0, unchanged: 1, drifted: 0 }
      : { written: 0, unchanged: 0, drifted: 1 }
  }
  const created = await store.create(tenantId, SHADOW_SOURCE, REHEARSAL_ACTOR, id)
  await store.updateOverlay(tenantId, id, { expectedRevision: created.revision, ...SHADOW_OVERLAY }, REHEARSAL_ACTOR)
  return { written: 1, unchanged: 0, drifted: 0 }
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
    'scripts/native-rehearsal-verify.mjs',
    'quicksilver/host/rehearsal-report.ts',
    'apps/web/lib/native-rehearsal-admin.ts',
    'apps/web/app/api/rehearsal/route.ts',
    'apps/web/app/api/rehearsal/[id]/route.ts',
  ]
  // Split so this checker's own list does not trip its scan.
  const forbidden = [
    '@sanity' + '/client',
    '@sanity' + '/',
    'from ' + "'sanity'",
    'getSanity' + 'Client',
    'requireStudio' + 'SanityClient',
    'sanity' + '-client',
    'SANITY_' + 'READ_TOKEN',
    'SANITY_' + 'WRITE_TOKEN',
    'SANITY_' + 'AUTH_TOKEN',
    'SANITY_' + 'DEPLOY_TOKEN',
    'SANITY_' + 'STUDIO_PROJECT_ID',
    'client.' + 'fetch(',
    '*[_' + 'type',
    'createOr' + 'Replace',
    'createIf' + 'NotExists',
  ]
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
  /** Audit existing storage only: no record, directory or report writes. */
  readOnly: boolean
}

function parseOptions(argv: string[]): Options {
  const options: Record<string, string> = {}
  let readOnly = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2)
    if (key === 'read-only' || key === 'dry-run' || key === 'check') {
      readOnly = true
      continue
    }
    // Accepted explicit write-action aliases; the default rehearsal action
    // already writes, while --read-only is the audit-only mode.
    if (key === 'apply' || key === 'write') continue
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`missing value for --${key}`)
    options[key] = value
    index += 1
  }
  if (options.root === undefined || options.root.trim() === '') fail('the rehearsal needs --root <dir>')
  if (readOnly && options.report !== undefined) {
    fail('--report writes a file, so it cannot be used with --read-only; run the write rehearsal or remove --report')
  }
  const tenant = options.tenant ?? 'tenant-rehearsal'
  return {
    root: path.resolve(options.root),
    tenant,
    otherTenant: options['other-tenant'] ?? `${tenant}-other`,
    emptyTenant: `${tenant}-empty`,
    readOnly,
    ...(options.report === undefined ? {} : { report: path.resolve(options.report) }),
  }
}

async function main(): Promise<number> {
  // Refuse a retired selector before any storage path is created, read or
  // written. The shared guard is the same contract every native store opens.
  const legacySelector = legacySanitySelection(process.env)
  if (legacySelector !== null) {
    fail(`${legacySelector}=sanity is retired; the migration rehearsal uses native storage only.`)
  }
  const options = parseOptions(process.argv.slice(2))
  if (options.readOnly) {
    // A read-only audit never creates the root. A path that exists but is not
    // a directory fails closed as a store error before any read.
    if (existsSync(options.root) && !statSync(options.root).isDirectory()) {
      throw new Error(`--root is not a directory: ${options.root}`)
    }
  } else if (!existsSync(options.root)) {
    mkdirSync(options.root, { recursive: true, mode: 0o700 })
  }

  // The expected lifecycle rows come from a reference run with the same fixed
  // clock. They are part of the decision source corpus, together with the seed
  // decision, so the artifact stores are audited with real records, not zeros.
  const lifecycleFixture = await referenceLifecycleRecords()
  const decisionSource: FixtureRow[] = [
    ...ontologyCorpus().find((group) => group.type === 'decision')!.records,
    ...lifecycleFixture,
  ]
  const ontologySource = ontologyCorpus().flatMap((group) => {
    if (group.type === 'decision') {
      return [
        { domain: group.domain, rows: decisionSource.map((record) => ({ id: record.id, content: record.fields })) },
        ...decisionArtifacts(decisionSource),
      ]
    }
    const rows = group.records.map((record) => ({ id: record.id, content: record.fields }))
    return [{ domain: group.domain, rows }]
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
  console.log(`mode: ${options.readOnly ? 'read-only (no writes, no directory creation)' : 'write rehearsal'}`)
  console.log(`corpus: ${source.reduce((sum, group) => sum + group.rows.length, 0)} source records in ${source.length} domains`)

  if (options.readOnly && !existsSync(options.root)) {
    problems.push(`read-only audit: store root does not exist: ${options.root}`)
  }

  const firstWrite: WriteRun = { written: 0, unchanged: 0, drifted: 0 }
  const addRun = (run: WriteRun): void => {
    firstWrite.written += run.written
    firstWrite.unchanged += run.unchanged
    firstWrite.drifted += run.drifted
  }
  if (!options.readOnly) {
    addRun(await importOntology(options.root, options.tenant))
    addRun(await importDecisionProcess(options.root, options.tenant))
    addRun(await importDecisionLifecycleFixture(options.root, options.tenant, lifecycleFixture))
    addRun(await importOperators(options.root, options.tenant))
    addRun(await importShadow(options.root, options.tenant))
    console.log(`first import: ${firstWrite.written} writes, ${firstWrite.unchanged} already matched, ${firstWrite.drifted} drifted`)
    if (firstWrite.drifted !== 0) problems.push(`${firstWrite.drifted} stored record(s) differ from the source corpus; the rehearsal does not overwrite them`)
  }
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

  if (options.readOnly) {
    // Read-only repeat: prove two reads over the same storage agree without
    // writing a record, creating a directory or changing any tenant.
    const again = await report(options.root, options.tenant)
    if (!same(first, again)) {
      problems.push('read-only audit changed between two reads; native ordering or digests are not stable')
    }
    console.log(`read-only repeat: ${same(first, again) ? 'identical counts and digests (stable, 0 writes)' : 'CHANGED'}; 0 writes, written storage untouched`)
  } else {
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
    addSecond(await importDecisionLifecycleFixture(options.root, options.tenant, lifecycleFixture))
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
    await importDecisionLifecycleFixtureCopy(options.root, options.otherTenant, lifecycleFixture)
    await importOperators(options.root, options.otherTenant, isolationSuffix)
    await importShadow(options.root, options.otherTenant, isolationSuffix)
    const other = await report(options.root, options.otherTenant, isolationSuffix)
    if (!same(first, other)) problems.push('the second tenant did not receive an identical corpus')
    const primaryAfter = await report(options.root, options.tenant)
    if (!same(first, primaryAfter)) problems.push('importing into the second tenant changed the first tenant')
    const empty = await report(options.root, options.emptyTenant)
    assertEmpty(empty, options.emptyTenant, problems)
    console.log(`tenant isolation: ${same(first, other) ? 'second tenant matches under namespaced ids, primary unchanged' : 'FAILED'}; ${empty.every((row) => row.count === 0) ? 'third tenant empty' : 'third tenant not empty'}`)
  }

  assertNoSanity(problems)
  console.log(`sanity: ${problems.some((problem) => problem.includes('references')) ? 'Sanity reference found' : 'no Sanity client, GROQ or write token in the rehearsal or seed path'}`)

  if (problems.length === 0 && options.report !== undefined && !options.readOnly) {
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
