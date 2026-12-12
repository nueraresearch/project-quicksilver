#!/usr/bin/env node
/**
 * The native CMS backup and restore command.
 *
 * `backup` reads one tenant's CMS content from the native stores, prints a
 * per-domain count and SHA-256 content digest, and writes them to one JSON
 * file. `verify` re-reads that file and refuses a duplicate, malformed or
 * drifted record. `restore` verifies the file first, writes every record back
 * through the native repositories, and then re-reads the store and compares the
 * counts and digests with the backup. It never reads or writes Sanity: the
 * stores are the tenant ontology repository and the C1 operator repositories.
 *
 * Domains are the native CMS content types: ten ontology types and the five C1
 * operator collections. The digest is over ids and canonical business content,
 * excluding storage timestamps, revision counters and the tenant column, so a
 * restore can be proven to land the rows that were read.
 *
 * Restore is idempotent: a record that already exists is left unchanged, so a
 * second restore produces the same counts and digests with no duplicates.
 *
 * Usage:
 *   native-backup backup  --root <dir> --tenant <id> --out <file>
 *   native-backup verify  --backup <file>
 *   native-backup restore --root <dir> --backup <file> [--tenant <id>]
 *
 * Exit: 0 the operation passed · 1 it failed · 2 invalid input.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { C1_INTERNAL_TABLES, C1_STORES } from '../quicksilver/cms/catalog.ts'
import { FileStore as CmsFileStore } from '../quicksilver/cms/file-store.ts'
import { FileStore, TenantRepository } from '../quicksilver/repository/index.ts'
import type { OntologyType } from '../quicksilver/utils/types.ts'

class BackupInputError extends Error {}

function fail(message: string): never {
  throw new BackupInputError(message)
}

const FORMAT = 'quicksilver-native-backup/1'
const ACTOR = 'native-backup'

const ONTOLOGY_TYPES: OntologyType[] = [
  'organization',
  'department',
  'entity',
  'capability',
  'policy',
  'objective',
  'workflow',
  'evidence',
  'decision',
  'metric',
]

/** Every C1 table, including the audit, revision, join and observation tables. */
const C1_TABLES: string[] = [...C1_STORES.map((store) => store.name), ...C1_INTERNAL_TABLES]

interface BackupRecord {
  id: string
  content: Record<string, unknown>
}

interface BackupDomain {
  domain: string
  kind: 'ontology' | 'c1'
  count: number
  digest: string
  records: BackupRecord[]
}

interface BackupFile {
  format: string
  tenant: string
  domains: BackupDomain[]
  total: { count: number; digest: string }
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

const byId = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

function domainDigest(records: BackupRecord[]): string {
  return digest(
    [...records]
      .sort((left, right) => byId(left.id, right.id))
      .map((record) => `${record.id}:${digest(record.content)}`),
  )
}

function totalDigest(domains: BackupDomain[]): string {
  return digest(
    [...domains]
      .sort((left, right) => byId(left.domain, right.domain))
      .map((domain) => `${domain.domain}:${domain.count}:${domain.digest}`),
  )
}

function complete(domain: BackupDomain): BackupDomain {
  const records = [...domain.records].sort((left, right) => byId(left.id, right.id))
  return { ...domain, count: records.length, digest: domainDigest(records), records }
}

async function readOntology(root: string, tenant: string): Promise<BackupDomain[]> {
  const repository = new TenantRepository(new FileStore(root))
  const scope = { tenantId: tenant, principalId: ACTOR }
  const domains: BackupDomain[] = []
  for (const type of ONTOLOGY_TYPES) {
    const records = await repository.list(scope, type)
    domains.push(
      complete({
        domain: type,
        kind: 'ontology',
        count: 0,
        digest: '',
        records: records.map((record) => ({ id: record.id, content: record.fields })),
      }),
    )
  }
  return domains
}

/**
 * Every C1 table for the tenant, read as stored rows. Audit, revision, join and
 * observation tables are included, so a restore keeps the audit chain.
 */
function readC1(root: string, tenant: string): BackupDomain[] {
  const store = new CmsFileStore({ root })
  return C1_TABLES.map((table) =>
    complete({
      domain: table,
      kind: 'c1',
      count: 0,
      digest: '',
      // A revision or join row may carry no `id`; its content digest is the key.
      records: store.rawDump(tenant, table).map((row) => ({
        id: typeof row.id === 'string' ? row.id : digest(row),
        content: { ...row } as Record<string, unknown>,
      })),
    }),
  )
}

async function readAll(root: string, tenant: string): Promise<BackupDomain[]> {
  return [...(await readOntology(root, tenant)), ...readC1(root, tenant)]
}

function requireSingleTenant(domains: BackupDomain[], tenant: string, problems: string[]): void {
  for (const domain of domains) {
    for (const record of domain.records) {
      const content = record.content as { tenantId?: unknown; tenant_id?: unknown }
      const recordTenant = content.tenantId ?? content.tenant_id
      if (recordTenant !== undefined && recordTenant !== tenant) {
        problems.push(`${domain.domain} ${record.id} carries tenant ${String(recordTenant)}, not ${tenant}`)
      }
    }
  }
}

/** Shape and integrity checks that must pass before a file is used. */
function auditFile(value: unknown): { file: BackupFile; problems: string[] } {
  const problems: string[] = []
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('the backup is not an object')
  }
  const candidate = value as Partial<BackupFile>
  if (candidate.format !== FORMAT) fail(`the backup format must be ${FORMAT}`)
  if (typeof candidate.tenant !== 'string' || candidate.tenant.trim() === '') fail('the backup has no tenant')
  if (!Array.isArray(candidate.domains)) fail('the backup has no domains')

  const seenDomains = new Set<string>()
  for (const domain of candidate.domains) {
    if (domain === null || typeof domain !== 'object') fail('a backup domain is not an object')
    if (typeof domain.domain !== 'string' || domain.domain === '') fail('a backup domain has no name')
    if (seenDomains.has(domain.domain)) fail(`the backup lists ${domain.domain} twice`)
    seenDomains.add(domain.domain)
    if (!Array.isArray(domain.records)) fail(`${domain.domain} has no records list`)
    const ids = new Set<string>()
    for (const record of domain.records) {
      if (record === null || typeof record !== 'object') fail(`${domain.domain} has a record that is not an object`)
      if (typeof record.id !== 'string' || record.id === '') fail(`${domain.domain} has a record with no id`)
      if (ids.has(record.id)) problems.push(`${domain.domain} lists ${record.id} twice`)
      ids.add(record.id)
      if (record.content === null || typeof record.content !== 'object' || Array.isArray(record.content)) {
        fail(`${domain.domain} ${record.id} has no content object`)
      }
    }
    const rebuilt = complete({ ...domain, count: 0, digest: '' })
    if (domain.count !== rebuilt.count) problems.push(`${domain.domain}: the file says ${domain.count} records but lists ${rebuilt.count}`)
    if (domain.digest !== rebuilt.digest) problems.push(`${domain.domain}: the file digest does not match its records`)
  }

  const domains = candidate.domains as BackupDomain[]
  const total = { count: domains.reduce((sum, domain) => sum + domain.count, 0), digest: totalDigest(domains) }
  const stated = candidate.total
  if (stated === undefined || stated.count !== total.count) {
    problems.push(`the file total says ${stated?.count ?? 'nothing'} records but lists ${total.count}`)
  }
  if (stated === undefined || stated.digest !== total.digest) problems.push('the file total digest does not match its domains')
  return { file: { format: FORMAT, tenant: candidate.tenant, domains, total }, problems }
}

function load(file: string): { file: BackupFile; problems: string[] } {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    fail(`cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return auditFile(parsed)
}

function printDomains(domains: BackupDomain[]): void {
  const sorted = [...domains].sort((left, right) => byId(left.domain, right.domain))
  for (const domain of sorted.filter((candidate) => candidate.count > 0)) {
    console.log(`domain ${domain.domain}: ${domain.count} records, digest ${domain.digest}`)
  }
  const empty = sorted.filter((candidate) => candidate.count === 0)
  if (empty.length > 0) console.log(`empty domains: ${empty.length} with 0 records each`)
  console.log(`total: ${domains.reduce((sum, domain) => sum + domain.count, 0)} records, digest ${totalDigest(domains)}`)
}

interface Options {
  root?: string
  tenant?: string
  out?: string
  backup?: string
}

function parseOptions(argv: string[], required: Array<keyof Options>): Options {
  const options: Options = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith('--')) fail(`unexpected argument: ${arg}`)
    const key = arg.slice(2) as keyof Options
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) fail(`missing value for --${key}`)
    options[key] = value
    index += 1
  }
  for (const key of required) {
    if (options[key] === undefined || String(options[key]).trim() === '') fail(`the command needs --${key}`)
  }
  return options
}

async function backup(): Promise<number> {
  const options = parseOptions(process.argv.slice(3), ['root', 'tenant', 'out'])
  const root = path.resolve(options.root!)
  const tenant = options.tenant!
  const out = path.resolve(options.out!)
  if (!existsSync(root)) fail(`the store root ${root} does not exist`)

  const problems: string[] = []
  const domains = await readAll(root, tenant)
  requireSingleTenant(domains, tenant, problems)

  const file: BackupFile = {
    format: FORMAT,
    tenant,
    domains,
    total: { count: domains.reduce((sum, domain) => sum + domain.count, 0), digest: totalDigest(domains) },
  }
  mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 })
  writeFileSync(out, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 })

  console.log('NATIVE CMS BACKUP')
  console.log(`root: ${root}`)
  console.log(`tenant: ${tenant}`)
  console.log(`domains: ${domains.length}`)
  printDomains(domains)
  console.log(`wrote: ${out}`)

  if (problems.length > 0) {
    console.log('')
    console.log(`NATIVE CMS BACKUP FAILED: ${problems.length} problem(s).`)
    for (const problem of problems) console.log(`  - ${problem}`)
    console.log('This is not a pass.')
    return 1
  }
  console.log('')
  console.log(`NATIVE CMS BACKUP OK: ${domains.length} domains, ${file.total.count} records, digest ${file.total.digest}.`)
  return 0
}

function verify(): number {
  const options = parseOptions(process.argv.slice(3), ['backup'])
  const file = path.resolve(options.backup!)
  const { file: loaded, problems } = load(file)

  console.log('NATIVE CMS BACKUP VERIFY')
  console.log(`backup: ${file}`)
  console.log(`tenant: ${loaded.tenant}`)
  printDomains(loaded.domains)

  if (problems.length > 0) {
    console.log('')
    console.log(`NATIVE CMS BACKUP VERIFY FAILED: ${problems.length} problem(s).`)
    for (const problem of problems) console.log(`  - ${problem}`)
    console.log('This is not a pass.')
    return 1
  }
  console.log('')
  console.log(`NATIVE CMS BACKUP VERIFY OK: ${loaded.domains.length} domains, ${loaded.total.count} records, digest ${loaded.total.digest}.`)
  return 0
}

async function restore(): Promise<number> {
  const options = parseOptions(process.argv.slice(3), ['root', 'backup'])
  const root = path.resolve(options.root!)
  const file = path.resolve(options.backup!)
  const { file: loaded, problems } = load(file)
  if (problems.length > 0) {
    console.log('NATIVE CMS RESTORE')
    console.log('')
    console.log(`NATIVE CMS RESTORE FAILED: the backup file is not sound.`)
    for (const problem of problems) console.log(`  - ${problem}`)
    console.log('This is not a pass.')
    return 1
  }
  const tenant = options.tenant ?? loaded.tenant
  if (tenant !== loaded.tenant) {
    console.error(`NATIVE CMS RESTORE FAILED (input): the backup belongs to ${loaded.tenant}, not ${tenant}.`)
    console.error('This is not a pass.')
    return 2
  }

  mkdirSync(root, { recursive: true, mode: 0o700 })
  const repository = new TenantRepository(new FileStore(root))
  const c1 = new CmsFileStore({ root })
  const scope = { tenantId: tenant, principalId: ACTOR }

  let written = 0
  let unchanged = 0
  for (const domain of loaded.domains) {
    if (domain.kind === 'ontology') {
      for (const record of domain.records) {
        const existing = await repository.get(scope, domain.domain as OntologyType, record.id)
        if (existing !== undefined) {
          unchanged += 1
          continue
        }
        await repository.put(scope, { id: record.id, type: domain.domain as OntologyType, fields: record.content })
        written += 1
      }
      continue
    }
    if (!C1_TABLES.includes(domain.domain)) fail(`the backup holds unknown C1 table ${domain.domain}`)
    // A table row without an id is matched by content, so a second restore is a
    // no-op for it too. No row is written twice.
    const present = new Set(c1.rawDump(tenant, domain.domain).map((row) => digest(row)))
    for (const record of domain.records) {
      const key = digest(record.content)
      if (present.has(key)) {
        unchanged += 1
        continue
      }
      c1.insert(domain.domain, record.content as { id: string } & Record<string, unknown>)
      present.add(key)
      written += 1
    }
  }

  const restored = await readAll(root, tenant)
  const restoredTotal = { count: restored.reduce((sum, domain) => sum + domain.count, 0), digest: totalDigest(restored) }
  const matches = restoredTotal.count === loaded.total.count && restoredTotal.digest === loaded.total.digest
  const absent = loaded.domains.filter(
    (domain) => !restored.some((candidate) => candidate.domain === domain.domain && candidate.digest === domain.digest),
  )

  console.log('NATIVE CMS RESTORE')
  console.log(`root: ${root}`)
  console.log(`tenant: ${tenant}`)
  console.log(`written: ${written} record(s); already present: ${unchanged}`)
  printDomains(restored)

  if (!matches || absent.length > 0) {
    console.log('')
    console.log('NATIVE CMS RESTORE FAILED: the restored store does not match the backup.')
    if (!matches) console.log(`  - the backup total ${loaded.total.digest} (${loaded.total.count}) differs from the store ${restoredTotal.digest} (${restoredTotal.count})`)
    for (const domain of absent) console.log(`  - ${domain.domain} did not land with the backed-up content`)
    console.log('This is not a pass.')
    return 1
  }
  console.log('')
  console.log(`NATIVE CMS RESTORE OK: ${restored.length} domains, ${restoredTotal.count} records, digest ${restoredTotal.digest} matches the backup.`)
  return 0
}

async function main(): Promise<number> {
  const command = process.argv[2]
  if (command === 'backup') return backup()
  if (command === 'verify') return verify()
  if (command === 'restore') return restore()
  fail(`unknown command ${command ?? '(none)'}; use backup, verify or restore`)
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    if (error instanceof BackupInputError) {
      console.error(`NATIVE CMS BACKUP FAILED (input): ${error.message}`)
      console.error('This is not a pass.')
      process.exitCode = 2
    } else {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`NATIVE CMS BACKUP FAILED (store): ${message}`)
      console.error('This is not a pass.')
      process.exitCode = 1
    }
  },
)
