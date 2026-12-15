import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

import { nativeDataDir } from './native-store-dir.ts'
import { BUILT_IN_AGENT_MANIFESTS, validateAgentManifest, type AgentManifest } from '@quicksilver/kernel'
import { capRows } from './list-bounds.ts'
import { AgentCatalogFault, agentDefinitionDigest, assertAgentDigest, assertCanPublish, assertCanReview, assertCanSubmit, assertHumanAgentActor, assertValidAgentDefinition, type AgentLifecycle } from './agent-catalog-contract.ts'

export type { AgentLifecycle } from './agent-catalog-contract.ts'
export interface AgentDefinition {
  agentId: string
  displayName: string
  description: string
  version: number
  manifest: AgentManifest
  digest: string
  authoredBy: string
  createdAt: number
  lifecycle: AgentLifecycle
  reviewedBy?: string
  reviewNote?: string
  reviewedAt?: number
  publishedAt?: number
  rollbackFrom?: { version: number; digest: string }
  builtIn?: true
}
export interface AgentCatalogAudit { event: string; agentId: string; version: number; actorId: string; at: number; digest: string; detail?: string }
export interface AgentActor { id: string; kind: 'human' | 'service' | 'agent' }
type AgentEvent = 'draft-created' | 'rollback-draft-created' | 'submitted-for-review' | 'reviewed' | 'published' | 'deprecated'
interface DefinitionDoc extends Omit<AgentDefinition, 'digest' | 'createdAt' | 'reviewedAt' | 'publishedAt' | 'lifecycle' | 'builtIn' | 'rollbackFrom'> {
  _id: string; _rev: string; _type: 'agentDefinition'; tenantId: string; lifecycle: 'draft' | 'review' | 'active' | 'archived'; definitionDigest: string; createdAt: string; reviewedAt?: string; publishedAt?: string; rollbackFromVersion?: number; rollbackFromDigest?: string
}
interface AuditDoc { _id: string; _type: 'agentPublicationAudit'; tenantId: string; event: AgentEvent; agentId: string; version: number; actorId: string; at: string; definitionDigest: string; detail?: string }
interface HeadDoc { _id: string; _rev: string; _type: 'agentPublicationHead'; tenantId: string; agentId: string; activeVersion?: number }
export interface AgentCatalogClient {
  fetch<T = unknown>(query: string, params?: Record<string, unknown>): Promise<T>
  transaction(): AgentCatalogTransaction
}
export interface AgentCatalogTransaction {
  create(doc: object): AgentCatalogTransaction
  patch(id: string, build: (patch: { ifRevisionId(rev: string): { set(value: Record<string, unknown>): void } }) => void): AgentCatalogTransaction
  commit(): Promise<unknown>
}
export interface AgentCatalogDependencies { client: AgentCatalogClient; tenantId: string }
const projection = '{_id,_rev,_type,tenantId,agentId,displayName,description,version,lifecycle,manifest,definitionDigest,authoredBy,createdAt,reviewedBy,reviewNote,reviewedAt,publishedAt,rollbackFromVersion,rollbackFromDigest}'
const tenantId = () => process.env.QUICKSILVER_TENANT_ID?.trim() || 'default'

export function resolveAgentCatalogStorePath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const configured = env.QUICKSILVER_AGENT_CATALOG_STORE_PATH?.trim()
  if (configured) return configured
  const dataDir = env.QUICKSILVER_DATA_DIR?.trim() || env.QUICKSILVER_NATIVE_DATA_DIR?.trim()
  if (dataDir) return join(dataDir, 'agent-catalog.jsonl')
  if (process.env.NODE_TEST_CONTEXT) return join(tmpdir(), `quicksilver-web-agent-catalog-${process.pid}.jsonl`)
  return join(nativeDataDir(env, 'quicksilver-web-agent-catalog'), 'agent-catalog.jsonl')
}

function loadAgentCatalogDocs(path: string): Map<string, Record<string, unknown>> {
  const docs = new Map<string, Record<string, unknown>>()
  if (!existsSync(path)) return docs
  const raw = readFileSync(path, 'utf8')
  if (!raw.trim()) return docs
  for (const line of raw.trim().split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const doc = JSON.parse(trimmed) as Record<string, unknown>
      if (doc && typeof doc._id === 'string') docs.set(doc._id, doc)
    } catch { /* skip corrupted lines */ }
  }
  return docs
}

function persistAgentCatalogDocs(path: string, docs: Map<string, Record<string, unknown>>): void {
  mkdirSync(dirname(path), { recursive: true })
  const fd = openSync(path, 'w')
  try {
    for (const doc of docs.values()) writeSync(fd, `${JSON.stringify(doc)}\n`, undefined, 'utf8')
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function nativeAgentCatalogClient(): AgentCatalogClient {
  const path = resolveAgentCatalogStorePath()
  const client = {
    fetch: async <T = unknown>(query: string, params: Record<string, unknown> = {}): Promise<T> => {
      const explicit = !!process.env.QUICKSILVER_AGENT_CATALOG_STORE_PATH?.trim() || !!process.env.QUICKSILVER_DATA_DIR?.trim() || !!process.env.QUICKSILVER_NATIVE_DATA_DIR?.trim()
      if (process.env.NODE_TEST_CONTEXT && !explicit && !existsSync(path)) {
        throw new Error('Agent catalog storage is not configured.')
      }
      const docs = loadAgentCatalogDocs(path)
      const tenant = typeof params.tenant === 'string' ? params.tenant : ''
      const typeMatch = query.match(/_type == "([^"]+)"/)
      const type = typeMatch?.[1]
      let filtered = [...docs.values()].filter((d) => d._type === type && d.tenantId === tenant)
      if (query.includes('agentId == $id') && params.id !== undefined) filtered = filtered.filter((d) => d.agentId === params.id)
      if (query.includes('version == $version') && typeof params.version === 'number') filtered = filtered.filter((d) => d.version === params.version)
      const lcMatch = query.match(/lifecycle == "([^"]+)"/)
      if (lcMatch) filtered = filtered.filter((d) => d.lifecycle === lcMatch[1])
      if (query.includes('order(agentId asc')) filtered.sort((a, b) => String(a.agentId).localeCompare(String(b.agentId)) || Number(b.version) - Number(a.version))
      else if (query.includes('order(version desc')) filtered.sort((a, b) => Number(b.version) - Number(a.version))
      else if (query.includes('order(createdAt asc')) filtered.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      else if (query.includes('order(createdAt desc')) filtered.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      else if (query.includes('order(at desc')) filtered.sort((a, b) => String(b.at).localeCompare(String(a.at)))
      const cap = /\[0\.\.\.(\d+)\]/.exec(query)
      if (cap) filtered = filtered.slice(0, Number(cap[1]))
      if (query.includes('[0]') && !cap) {
        if (query.includes('{version}')) return (filtered[0] ? { version: (filtered[0] as { version: unknown }).version } : null) as T
        return (filtered[0] ?? null) as T
      }
      if (query.includes('{version}')) return filtered.map((d) => ({ version: (d as { version: unknown }).version })) as T
      return filtered as T
    },
    transaction: () => {
      const ops: Array<{ kind: string; doc?: Record<string, unknown>; id?: string; expectedRev?: string; set?: Record<string, unknown> }> = []
      const chain: Record<string, unknown> = {}
      chain.create = (doc: Record<string, unknown>) => { ops.push({ kind: 'create', doc }); return chain }
      chain.patch = (id: string, build: (patch: { ifRevisionId: (rev: string) => { set: (value: Record<string, unknown>) => void } }) => void) => {
        let expectedRev = ''
        let set: Record<string, unknown> = {}
        build({ ifRevisionId: (rev: string) => ({ set: (value: Record<string, unknown>) => { expectedRev = rev; set = value } }) })
        ops.push({ kind: 'patch', id, expectedRev, set })
        return chain
      }
      chain.commit = async () => {
        const docs = loadAgentCatalogDocs(path)
        for (const op of ops) {
          if (op.kind === 'create' && op.doc && docs.has(String(op.doc._id))) throw Object.assign(new Error('duplicate'), { statusCode: 409 })
          if (op.kind === 'patch' && docs.get(String(op.id))?._rev !== op.expectedRev) throw new Error('stale revision')
        }
        for (const op of ops) {
          if (op.kind === 'create' && op.doc) docs.set(String(op.doc._id), { ...op.doc, _rev: 'r1' })
          else if (op.kind === 'patch' && op.id) {
            const current = docs.get(op.id)!
            const revNum = Number(String(current._rev ?? 'r0').replace(/^r/, '')) || 0
            docs.set(op.id, { ...current, ...(op.set ?? {}), _rev: `r${revNum + 1}` })
          }
        }
        persistAgentCatalogDocs(path, docs)
      }
      return chain
    },
  }
  return client as unknown as AgentCatalogClient
}

function dependencies(access: 'read' | 'write', provided?: AgentCatalogDependencies) {
  if (provided?.client) return { client: provided.client, tenant: provided?.tenantId ?? tenantId() }
  return { client: nativeAgentCatalogClient(), tenant: provided?.tenantId ?? tenantId() }
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
function digest(value: unknown): string { return createHash('sha256').update(canonical(value)).digest('hex') }
function docId(tenant: string, agentId: string, version: number): string { return `agent-definition-${digest(`${tenant}\0${agentId}\0${version}`)}` }
function mapDoc(doc: DefinitionDoc): AgentDefinition {
  if (validateAgentManifest(doc.manifest).length || doc.agentId !== doc.manifest.id) throw new AgentCatalogFault('Stored agent definition failed its integrity check.', 409)
  assertAgentDigest({ displayName: doc.displayName, description: doc.description, manifest: doc.manifest }, doc.definitionDigest)
  return { agentId: doc.agentId, displayName: doc.displayName, description: doc.description, version: doc.version, manifest: doc.manifest, digest: doc.definitionDigest, authoredBy: doc.authoredBy, createdAt: Date.parse(doc.createdAt), lifecycle: doc.lifecycle === 'review' ? 'in-review' : doc.lifecycle === 'active' ? 'published' : doc.lifecycle === 'archived' ? 'archived' : 'draft', ...(doc.reviewedBy ? { reviewedBy: doc.reviewedBy } : {}), ...(doc.reviewNote ? { reviewNote: doc.reviewNote } : {}), ...(doc.reviewedAt ? { reviewedAt: Date.parse(doc.reviewedAt) } : {}), ...(doc.publishedAt ? { publishedAt: Date.parse(doc.publishedAt) } : {}), ...(doc.rollbackFromVersion !== undefined && doc.rollbackFromDigest ? { rollbackFrom: { version: doc.rollbackFromVersion, digest: doc.rollbackFromDigest } } : {}) }
}
function human(actor: AgentActor) { assertHumanAgentActor(actor) }
function audit(tenant: string, definition: AgentDefinition, event: AgentEvent, actor: AgentActor, at: number, detail?: string): AuditDoc {
  return { _id: `agent-publication-audit-${randomUUID()}`, _type: 'agentPublicationAudit', tenantId: tenant, event, agentId: definition.agentId, version: definition.version, actorId: actor.id, at: new Date(at).toISOString(), definitionDigest: definition.digest, ...(detail ? { detail } : {}) }
}
async function getVersion(client: AgentCatalogClient, id: string, version: number, tenant: string): Promise<DefinitionDoc> {
  const found = await client.fetch<DefinitionDoc | null>(`*[_type == "agentDefinition" && tenantId == $tenant && agentId == $id && version == $version][0]${projection}`, { tenant, id, version })
  if (!found) throw new AgentCatalogFault(`Agent definition ${id}@${version} was not found.`, 404)
  return found
}
async function auditedPatch(client: AgentCatalogClient, doc: DefinitionDoc, patch: Record<string, unknown>, record: AuditDoc) {
  return client.transaction().patch(doc._id, (item) => item.ifRevisionId(doc._rev).set(patch)).create(record).commit()
}

// List caps. One extra row is fetched so `truncated` is true only when a cap actually cut something.
const ACTIVE_LIMIT = 200
const LIST_LIMIT = 100

export async function listAgentCatalog(provided?: AgentCatalogDependencies, actorId?: string): Promise<{ agents: AgentDefinition[]; drafts: AgentDefinition[]; reviewQueue: AgentDefinition[]; audit: AgentCatalogAudit[]; truncated: boolean }> {
  const { client, tenant } = dependencies('read', provided)
  const fetchedActive = await client.fetch<DefinitionDoc[]>(`*[_type == "agentDefinition" && tenantId == $tenant && lifecycle == "active"] | order(agentId asc, version desc)[0...${ACTIVE_LIMIT + 1}]${projection}`, { tenant })
  const heads = await client.fetch<HeadDoc[]>('*[_type == "agentPublicationHead" && tenantId == $tenant]{_id,_rev,_type,tenantId,agentId,activeVersion}', { tenant })
  const fetchedPending = await client.fetch<DefinitionDoc[]>(`*[_type == "agentDefinition" && tenantId == $tenant && lifecycle == "review"] | order(createdAt asc)[0...${LIST_LIMIT + 1}]${projection}`, { tenant })
  const fetchedDrafts = await client.fetch<DefinitionDoc[]>(`*[_type == "agentDefinition" && tenantId == $tenant && lifecycle == "draft"] | order(createdAt desc)[0...${LIST_LIMIT + 1}]${projection}`, { tenant })
  const { rows: docs, truncated: activeCut } = capRows(fetchedActive, ACTIVE_LIMIT)
  const { rows: pendingDocs, truncated: pendingCut } = capRows(fetchedPending, LIST_LIMIT)
  const { rows: draftDocs, truncated: draftsCut } = capRows(fetchedDrafts, LIST_LIMIT)
  const latestPublished = new Map<string, AgentDefinition>()
  for (const doc of docs) if (!latestPublished.has(doc.agentId)) latestPublished.set(doc.agentId, mapDoc(doc))
  for (const [id, definition] of latestPublished) {
    const head = heads.filter((item) => item.agentId === id)
    if (head.length !== 1 || head[0].activeVersion !== definition.version || docs.filter((item) => item.agentId === id).length !== 1) {
      throw new AgentCatalogFault(`Agent ${id} has inconsistent active-version metadata.`, 409)
    }
  }
  if (heads.some((head) => !latestPublished.has(head.agentId))) throw new AgentCatalogFault('An agent publication pointer does not resolve to one active definition.', 409)
  const fetchedAudits = await client.fetch<AuditDoc[]>(`*[_type == "agentPublicationAudit" && tenantId == $tenant] | order(at desc)[0...${LIST_LIMIT + 1}]{event,agentId,version,actorId,at,definitionDigest,detail}`, { tenant })
  const { rows: audits, truncated: auditCut } = capRows(fetchedAudits, LIST_LIMIT)
  const builtins: AgentDefinition[] = BUILT_IN_AGENT_MANIFESTS.map((manifest) => ({ agentId: manifest.id, displayName: manifest.id.split(':')[1].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), description: 'Built-in Nuera Quicksilver agent. Governed by the NQC Kernel.', version: manifest.version, manifest, digest: digest(manifest), authoredBy: 'Nuera Quicksilver', createdAt: 0, lifecycle: 'published', builtIn: true }))
  return { truncated: activeCut || pendingCut || draftsCut || auditCut, agents: [...builtins, ...latestPublished.values()].sort((a, b) => a.agentId.localeCompare(b.agentId)), drafts: draftDocs.filter((doc) => !actorId || doc.authoredBy === actorId).map(mapDoc), reviewQueue: pendingDocs.map(mapDoc), audit: audits.map((entry) => ({ event: entry.event, agentId: entry.agentId, version: entry.version, actorId: entry.actorId, at: Date.parse(entry.at), digest: entry.definitionDigest, ...(entry.detail ? { detail: entry.detail } : {}) })) }
}

export async function listAgentDefinitions(agentId: string, provided?: AgentCatalogDependencies): Promise<{ versions: AgentDefinition[]; audit: AgentCatalogAudit[]; truncated: boolean }> {
  const { client, tenant } = dependencies('read', provided)
  const fetchedDocs = await client.fetch<DefinitionDoc[]>(`*[_type == "agentDefinition" && tenantId == $tenant && agentId == $id] | order(version desc)[0...${LIST_LIMIT + 1}]${projection}`, { tenant, id: agentId })
  const fetchedEvents = await client.fetch<AuditDoc[]>(`*[_type == "agentPublicationAudit" && tenantId == $tenant && agentId == $id] | order(at desc)[0...${LIST_LIMIT + 1}]{event,agentId,version,actorId,at,definitionDigest,detail}`, { tenant, id: agentId })
  const { rows: docs, truncated: versionsCut } = capRows(fetchedDocs, LIST_LIMIT)
  const { rows: events, truncated: auditCut } = capRows(fetchedEvents, LIST_LIMIT)
  return { truncated: versionsCut || auditCut, versions: docs.map(mapDoc), audit: events.map((e) => ({ event: e.event, agentId: e.agentId, version: e.version, actorId: e.actorId, at: Date.parse(e.at), digest: e.definitionDigest, ...(e.detail ? { detail: e.detail } : {}) })) }
}

export async function createAgentDraft(input: { displayName: string; description: string; manifest: AgentManifest }, actor: AgentActor, provided?: AgentCatalogDependencies): Promise<AgentDefinition> {
  human(actor)
  assertValidAgentDefinition(input.manifest.id, input.manifest)
  const displayName = input.displayName.trim(); const description = input.description.trim()
  if (displayName.length < 2 || displayName.length > 100 || description.length < 10 || description.length > 1000) throw new AgentCatalogFault('Display name must be 2–100 characters and description 10–1,000 characters.', 400)
  const { client, tenant } = dependencies('write', provided)
  const previous = await client.fetch<Array<{ version: number }>>('*[_type == "agentDefinition" && tenantId == $tenant && agentId == $id] | order(version desc)[0...1]{version}', { tenant, id: input.manifest.id })
  const version = (previous[0]?.version ?? 0) + 1; const at = Date.now()
  const manifest: AgentManifest = { ...input.manifest, version }
  const definition = { agentId: manifest.id, displayName, description, version, manifest, digest: agentDefinitionDigest({ displayName, description, manifest }), authoredBy: actor.id, createdAt: at, lifecycle: 'draft' as const }
  const document = { _id: docId(tenant, definition.agentId, version), _type: 'agentDefinition', tenantId: tenant, ...definition, definitionDigest: definition.digest, lifecycle: 'draft', createdAt: new Date(at).toISOString() }
  try { await client.transaction().create(document).create(audit(tenant, definition, 'draft-created', actor, at)).commit() }
  catch (error) { if ((error as { statusCode?: number }).statusCode === 409) throw new AgentCatalogFault('A definition version was created concurrently; refresh and retry.', 409); throw error }
  return definition
}

/** Start a rollback as a new draft copied from an archived version. It must pass normal independent review and publication. */
export async function createAgentRollbackDraft(agentId: string, sourceVersion: number, actor: AgentActor, provided?: AgentCatalogDependencies): Promise<AgentDefinition> {
  human(actor)
  const { client, tenant } = dependencies('write', provided)
  const sourceDoc = await getVersion(client, agentId, sourceVersion, tenant)
  const source = mapDoc(sourceDoc)
  if (source.lifecycle !== 'archived') throw new AgentCatalogFault('Rollback source must be an archived version; the active version cannot be rolled back to itself.', 409)

  const head = await client.fetch<HeadDoc | null>('*[_type == "agentPublicationHead" && tenantId == $tenant && agentId == $id][0]{_id,_rev,_type,tenantId,agentId,activeVersion}', { tenant, id: agentId })
  const active = await client.fetch<DefinitionDoc[]>(`*[_type == "agentDefinition" && tenantId == $tenant && agentId == $id && lifecycle == "active"]${projection}`, { tenant, id: agentId })
  if (!head || head.activeVersion === undefined || source.version >= head.activeVersion || active.length !== 1 || active[0]?.version !== head.activeVersion) {
    throw new AgentCatalogFault('Rollback source does not resolve to a prior version under a consistent active publication head.', 409)
  }

  const previous = await client.fetch<Array<{ version: number }>>('*[_type == "agentDefinition" && tenantId == $tenant && agentId == $id] | order(version desc)[0...1]{version}', { tenant, id: agentId })
  const version = (previous[0]?.version ?? 0) + 1
  const manifest: AgentManifest = { ...source.manifest, version }
  assertValidAgentDefinition(agentId, manifest)
  const definition: AgentDefinition = {
    agentId, displayName: source.displayName, description: source.description, version, manifest,
    digest: agentDefinitionDigest({ displayName: source.displayName, description: source.description, manifest }),
    authoredBy: actor.id, createdAt: Date.now(), lifecycle: 'draft',
    rollbackFrom: { version: source.version, digest: source.digest },
  }
  const { rollbackFrom, ...storedDefinition } = definition
  const document = {
    _id: docId(tenant, agentId, version), _type: 'agentDefinition', tenantId: tenant, ...storedDefinition,
    definitionDigest: definition.digest, lifecycle: 'draft', createdAt: new Date(definition.createdAt).toISOString(),
    rollbackFromVersion: source.version, rollbackFromDigest: source.digest,
  }
  const record = audit(tenant, definition, 'rollback-draft-created', actor, definition.createdAt, `rollback draft from archived v${source.version} (${source.digest})`)
  try { await client.transaction().create(document).create(record).commit() }
  catch (error) { if ((error as { statusCode?: number }).statusCode === 409) throw new AgentCatalogFault('A definition version was created concurrently; refresh and retry.', 409); throw error }
  return definition
}

export async function submitAgentDefinition(agentId: string, version: number, actor: AgentActor, provided?: AgentCatalogDependencies): Promise<AgentDefinition> {
  human(actor); const { client, tenant } = dependencies('write', provided); const doc = await getVersion(client, agentId, version, tenant); const current = mapDoc(doc)
  assertCanSubmit(current.lifecycle)
  await auditedPatch(client, doc, { lifecycle: 'review' }, audit(tenant, current, 'submitted-for-review', actor, Date.now()))
  return { ...current, lifecycle: 'in-review' }
}

export async function reviewAgentDefinition(agentId: string, version: number, actor: AgentActor, note: string, provided?: AgentCatalogDependencies): Promise<AgentDefinition> {
  human(actor); const { client, tenant } = dependencies('write', provided); const doc = await getVersion(client, agentId, version, tenant); const current = mapDoc(doc)
  assertCanReview(current.lifecycle, actor.id, doc.authoredBy, doc.reviewedBy)
  const reviewNote = note.trim()
  if (reviewNote.length < 10 || reviewNote.length > 500) throw new AgentCatalogFault('Review rationale must contain 10–500 characters.', 400)
  const at = Date.now(); await auditedPatch(client, doc, { reviewedBy: actor.id, reviewNote, reviewedAt: new Date(at).toISOString() }, audit(tenant, current, 'reviewed', actor, at, reviewNote))
  return { ...current, reviewedBy: actor.id, reviewNote, reviewedAt: at }
}

export async function publishAgentDefinition(agentId: string, version: number, actor: AgentActor, provided?: AgentCatalogDependencies): Promise<AgentDefinition> {
  human(actor); const { client, tenant } = dependencies('write', provided); const doc = await getVersion(client, agentId, version, tenant); const current = mapDoc(doc)
  assertCanPublish(current.lifecycle, doc.authoredBy, doc.reviewedBy, actor.id)
  const headId = `agent-publication-head-${digest(`${tenant}\0${agentId}`)}`
  const head = await client.fetch<HeadDoc | null>('*[_type == "agentPublicationHead" && tenantId == $tenant && agentId == $id][0]{_id,_rev,_type,tenantId,agentId,activeVersion}', { tenant, id: agentId })
  const active = await client.fetch<DefinitionDoc[]>(`*[_type == "agentDefinition" && tenantId == $tenant && agentId == $id && lifecycle == "active"]${projection}`, { tenant, id: agentId })
  if ((head?.activeVersion === undefined && active.length > 0) || (head?.activeVersion !== undefined && active.filter((item) => item.version === head.activeVersion).length !== 1)) throw new AgentCatalogFault('Agent publication head and active versions are inconsistent.', 409)
  const at = Date.now(); const publishedAt = new Date(at).toISOString(); const event = audit(tenant, current, 'published', actor, at)
  const transaction = client.transaction()
  if (head) transaction.patch(head._id, (patch) => patch.ifRevisionId(head._rev).set({ activeVersion: version, updatedAt: publishedAt }))
  else transaction.create({ _id: headId, _type: 'agentPublicationHead', tenantId: tenant, agentId, activeVersion: version, updatedAt: publishedAt })
  transaction.patch(doc._id, (patch) => patch.ifRevisionId(doc._rev).set({ lifecycle: 'active', publishedAt }))
  transaction.create(event)
  for (const previous of active) {
    transaction.patch(previous._id, (patch) => patch.ifRevisionId(previous._rev).set({ lifecycle: 'archived' }))
    transaction.create(audit(tenant, mapDoc(previous), 'deprecated', actor, at, `superseded by v${version}`))
  }
  try { await transaction.commit() } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 409) throw new AgentCatalogFault('Agent publication changed concurrently; refresh and retry.', 409)
    throw error
  }
  return { ...current, lifecycle: 'published', publishedAt: at }
}
