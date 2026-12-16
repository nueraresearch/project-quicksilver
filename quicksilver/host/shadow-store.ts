/**
 * The native host shadow store.
 *
 * Shadow mode records what Quicksilver would have done. The source record is
 * owned by the shadow log and never rewritten through this surface: department,
 * description, kernel verdict, prediction and features stay read-only. The
 * owner's overlay (verdict, outcome and note) is human-owned and editable, with
 * a revision check so two reviewers cannot silently overwrite each other.
 *
 * Source records are the existing `qs_shadow_recommendations` rows. Overlays
 * live in `qs_shadow_overlays`, one row per recommendation, so the append-only
 * shadow log keeps its guarantee. Tenant identity is always the verified
 * principal's; no caller field selects it.
 */
import { FileStore } from '../cms/file-store.ts'
import { createRepositories, type ContentRecord, type RepositoryMap } from '../cms/repositories.ts'
import type { Clock } from '../cms/store.ts'
import { legacySanitySelection } from '../engine/entityDirectory.ts'
import { refuse } from '../utils/refusal.ts'
import {
  NATIVE_SHADOW_STORE_ENV as SHARED_NATIVE_SHADOW_STORE_ENV,
  resolveNativeShadowStoreDir as resolveSharedNativeShadowStoreDir,
} from '../utils/store-root.ts'
import { TENANT_ID_PATTERN } from '../utils/types.ts'

export const NATIVE_SHADOW_STORE_ENV = SHARED_NATIVE_SHADOW_STORE_ENV

const RECOMMENDATIONS = 'qs_shadow_recommendations'
const OVERLAYS = 'qs_shadow_overlays'
const INTENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/
const DEPARTMENT = /^[a-z][a-z0-9-]{0,39}$/
const FEATURE = /^[a-z][a-zA-Z0-9._-]{0,63}$/
const KERNEL = new Set(['execute-autonomously', 'request-approval', 'reject'])
const VERDICTS = new Set(['accepted', 'modified', 'rejected'])
const OUTCOMES = new Set(['good', 'neutral', 'bad'])
const READ_LIMIT = 100
const CREATE_FIELDS = new Set(['intentId', 'department', 'description', 'proposedAt', 'kernel', 'prediction', 'features'])
const OVERLAY_FIELDS = new Set(['expectedRevision', 'verdict', 'outcome', 'note'])

type Env = Readonly<Record<string, string | undefined>>

/**
 * The one documented shadow root resolver, shared by the web console, host API,
 * Onboard CLI, Operate and What-if. The priority is the shadow override, then
 * the native operator root, then the native data directory, then the shared
 * data directory, then the caller's local fallback.
 */
export function resolveNativeShadowStoreDir(env: Env, fallback: string): string {
  return resolveSharedNativeShadowStoreDir(env, fallback)
}

export interface HostShadowRecord extends Record<string, unknown> {
  id: string
  revision: number
  sourceRevision: number
  department: string
  description: string
  proposedAt: string
  kernel: { recommendation: string; riskLevel: number }
  executed: false
  verdict: string | null
  outcome: string | null
  note: string | null
}

export interface HostShadowStore {
  list(tenantId: string): Promise<HostShadowRecord[]>
  get(tenantId: string, id: string): Promise<HostShadowRecord>
  create(tenantId: string, input: Record<string, unknown>, actorId: string, id?: string): Promise<HostShadowRecord>
  updateOverlay(
    tenantId: string,
    id: string,
    input: Record<string, unknown>,
    actorId: string,
  ): Promise<HostShadowRecord>
}

function assertTenant(tenantId: string): string {
  if (typeof tenantId !== 'string' || !TENANT_ID_PATTERN.test(tenantId)) {
    refuse('invalid-input', 'A valid tenant is required for the shadow store.')
  }
  return tenantId
}

function assertActor(actorId: string): string {
  if (typeof actorId !== 'string' || actorId.trim() === '') {
    refuse('unauthorized', 'A human actor is required to change a shadow record.')
  }
  return actorId
}

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > max) {
    refuse('invalid-input', `${name} must be 1 to ${max} characters.`)
  }
  return value.trim()
}

function timestamp(value: unknown, name: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    refuse('invalid-input', `${name} must be a date and time.`)
  }
  return new Date(value).toISOString()
}

function kernel(value: unknown): { recommendation: string; riskLevel: number } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    refuse('invalid-input', 'kernel must be an object.')
  }
  const input = value as Record<string, unknown>
  if (typeof input.recommendation !== 'string' || !KERNEL.has(input.recommendation)) {
    refuse('invalid-input', 'kernel.recommendation must be execute-autonomously, request-approval or reject.')
  }
  if (typeof input.riskLevel !== 'number' || !Number.isInteger(input.riskLevel) || input.riskLevel < 0 || input.riskLevel > 5) {
    refuse('invalid-input', 'kernel.riskLevel must be a whole number from 0 to 5.')
  }
  return { recommendation: input.recommendation, riskLevel: input.riskLevel }
}

function prediction(value: unknown): { accept: number; observations: number; model: string } | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    refuse('invalid-input', 'prediction must be an object.')
  }
  const input = value as Record<string, unknown>
  if (typeof input.accept !== 'number' || !Number.isFinite(input.accept) || input.accept < 0 || input.accept > 1) {
    refuse('invalid-input', 'prediction.accept must be a number from 0 to 1.')
  }
  if (typeof input.observations !== 'number' || !Number.isInteger(input.observations) || input.observations < 0) {
    refuse('invalid-input', 'prediction.observations must be a non-negative whole number.')
  }
  if (typeof input.model !== 'string' || input.model.trim() === '' || input.model.length > 120) {
    refuse('invalid-input', 'prediction.model must be 1 to 120 characters.')
  }
  return { accept: input.accept, observations: input.observations, model: input.model.trim() }
}

function features(value: unknown): Record<string, number> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    refuse('invalid-input', 'features must be an object of numbers.')
  }
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length > 20) refuse('invalid-input', 'features may hold at most 20 values.')
  const output: Record<string, number> = {}
  for (const [key, number] of entries) {
    if (!FEATURE.test(key)) refuse('invalid-input', `features.${key} is not a valid feature name.`)
    if (typeof number !== 'number' || !Number.isFinite(number)) refuse('invalid-input', `features.${key} must be a finite number.`)
    output[key] = number
  }
  return output
}

function sourceInput(input: unknown, defaultProposedAt: string): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    refuse('invalid-input', 'A shadow record body must be an object.')
  }
  const body = input as Record<string, unknown>
  for (const key of Object.keys(body)) {
    if (!CREATE_FIELDS.has(key)) refuse('invalid-input', `${key} is not a source field.`)
  }
  const intentId = body.intentId === undefined ? 'manual' : text(body.intentId, 'intentId', 128)
  if (!INTENT_ID.test(intentId)) refuse('invalid-input', 'intentId is not valid.')
  const department = text(body.department, 'department', 40)
  if (!DEPARTMENT.test(department)) refuse('invalid-input', 'department must be lowercase letters, digits and "-".')
  const record: Record<string, unknown> = {
    intentId,
    department,
    description: text(body.description, 'description', 1000),
    proposedAt: body.proposedAt === undefined ? timestamp(defaultProposedAt, 'proposedAt') : timestamp(body.proposedAt, 'proposedAt'),
    kernel: kernel(body.kernel),
    source: 'human',
    executed: false,
  }
  const predicted = prediction(body.prediction)
  if (predicted) record.prediction = predicted
  const described = features(body.features)
  if (described) record.features = described
  return record
}

function publicRecord(source: ContentRecord, overlay: ContentRecord | undefined): HostShadowRecord {
  const { tenant_id: _tenant, revision, created_at, created_by, updated_at, updated_by, ...fields } = source
  return {
    ...fields,
    id: String(source.id),
    sourceRevision: Number(revision),
    revision: Number(overlay?.revision ?? 0),
    verdict: typeof overlay?.verdict === 'string' ? overlay.verdict : null,
    outcome: typeof overlay?.outcome === 'string' ? overlay.outcome : null,
    note: typeof overlay?.note === 'string' ? overlay.note : null,
    overlayUpdatedAt: typeof overlay?.updated_at === 'string' ? overlay.updated_at : null,
    overlayUpdatedBy: typeof overlay?.updated_by === 'string' ? overlay.updated_by : null,
    sourceCreatedAt: typeof created_at === 'string' ? created_at : null,
    sourceCreatedBy: typeof created_by === 'string' ? created_by : null,
    sourceUpdatedAt: typeof updated_at === 'string' ? updated_at : null,
    sourceUpdatedBy: typeof updated_by === 'string' ? updated_by : null,
  } as unknown as HostShadowRecord
}

function repositoryFor(repositories: RepositoryMap): RepositoryMap[string] {
  const repository = repositories.ShadowLogRepository
  if (repository === undefined) refuse('store-failure', 'The shadow store has no recommendation repository.')
  return repository
}

function otherTenantHolds(store: FileStore, tenantId: string, id: string): boolean {
  return store.rows(RECOMMENDATIONS).some((row) => row.tenant_id !== tenantId && row.id === id)
}

function findOverlay(store: FileStore, tenantId: string, recommendationId: string): ContentRecord | undefined {
  return store.rows(OVERLAYS).find((row) => row.tenant_id === tenantId && row.recommendation_id === recommendationId) as ContentRecord | undefined
}

function overlayInput(input: unknown): {
  expectedRevision: number
  hasVerdict: boolean
  verdict: string | null
  hasOutcome: boolean
  outcome: string | null
  hasNote: boolean
  note: string | null
} {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    refuse('invalid-input', 'An overlay body must be an object.')
  }
  const body = input as Record<string, unknown>
  for (const key of Object.keys(body)) {
    if (!OVERLAY_FIELDS.has(key)) refuse('invalid-input', `${key} is read-only on a shadow record.`)
  }
  if (typeof body.expectedRevision !== 'number' || !Number.isInteger(body.expectedRevision) || body.expectedRevision < 0) {
    refuse('invalid-input', 'expectedRevision must be a whole number of zero or more.')
  }
  const hasVerdict = Object.hasOwn(body, 'verdict')
  const hasOutcome = Object.hasOwn(body, 'outcome')
  const hasNote = Object.hasOwn(body, 'note')
  if (!hasVerdict && !hasOutcome && !hasNote) {
    refuse('invalid-input', 'An overlay change needs verdict, outcome or note.')
  }
  if (hasVerdict && body.verdict !== null && (typeof body.verdict !== 'string' || !VERDICTS.has(body.verdict))) {
    refuse('invalid-input', 'verdict must be accepted, modified, rejected or null.')
  }
  if (hasOutcome && body.outcome !== null && (typeof body.outcome !== 'string' || !OUTCOMES.has(body.outcome))) {
    refuse('invalid-input', 'outcome must be good, neutral, bad or null.')
  }
  if (hasNote && body.note !== null && (typeof body.note !== 'string' || body.note.length > 500)) {
    refuse('invalid-input', 'note must be at most 500 characters or null.')
  }
  return {
    expectedRevision: body.expectedRevision,
    hasVerdict,
    verdict: typeof body.verdict === 'string' ? body.verdict : null,
    hasOutcome,
    outcome: typeof body.outcome === 'string' ? body.outcome : null,
    hasNote,
    note: typeof body.note === 'string' ? body.note : null,
  }
}

function mapError(error: unknown): never {
  const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : ''
  if (code === 'NotFound') refuse('unknown-record', 'The shadow record was not found in this tenant.')
  if (code === 'RevisionConflict') refuse('conflict', 'The shadow record changed since it was read; reload and retry.')
  if (code === 'CrossTenantRelation') refuse('tenant-mismatch', 'The shadow record belongs to another tenant.')
  if (code === 'MalformedQuery') refuse('invalid-input', error instanceof Error ? error.message : 'The shadow record is invalid.')
  throw error
}

export interface HostShadowStoreOptions {
  /** Tests and migration imports inject a clock; production uses the system clock. */
  clock?: Clock
  /** Environment used for the fail-closed legacy selector check; production reads process.env. */
  env?: Readonly<Record<string, string | undefined>>
}

export function createHostShadowStore(root: string, options: HostShadowStoreOptions = {}): HostShadowStore {
  const retired = legacySanitySelection(options.env ?? process.env)
  if (retired !== null) {
    throw new Error(`${retired}=sanity is retired; the host shadow store uses native storage only.`)
  }
  if (typeof root !== 'string' || root.trim() === '') {
    refuse('invalid-input', 'The shadow store needs a data directory.')
  }
  const directory = root.trim()

  function open(): { store: FileStore; repositories: RepositoryMap } {
    const store = new FileStore({ root: directory, ...(options.clock ? { clock: options.clock } : {}) })
    return { store, repositories: createRepositories(store) }
  }

  return {
    async list(tenantId) {
      const tenant = assertTenant(tenantId)
      const { store } = open()
      const rows = store.rows(RECOMMENDATIONS)
        .filter((row) => row.tenant_id === tenant)
        .sort((left, right) => {
          const byTime = String(right.proposedAt ?? '').localeCompare(String(left.proposedAt ?? ''))
          return byTime === 0 ? String(left.id).localeCompare(String(right.id)) : byTime
        })
        .slice(0, READ_LIMIT)
      return rows.map((row) => publicRecord(row as ContentRecord, findOverlay(store, tenant, String(row.id))))
    },

    async get(tenantId, id) {
      const tenant = assertTenant(tenantId)
      if (typeof id !== 'string' || id.trim() === '') refuse('invalid-input', 'id is required.')
      const { store } = open()
      const row = store.rows(RECOMMENDATIONS).find((candidate) => candidate.tenant_id === tenant && candidate.id === id)
      if (!row && otherTenantHolds(store, tenant, id)) {
        refuse('tenant-mismatch', `Shadow record ${id} belongs to another tenant.`)
      }
      if (!row) refuse('unknown-record', 'The shadow record was not found in this tenant.')
      return publicRecord(row as ContentRecord, findOverlay(store, tenant, id))
    },

    async create(tenantId, input, actorId, id) {
      const tenant = assertTenant(tenantId)
      const actor = assertActor(actorId)
      const { store, repositories } = open()
      const fields = sourceInput(input, store.clock.now())
      try {
        const created = await repositoryFor(repositories).create(tenant, fields, {
          actorId: actor,
          ...(id === undefined ? {} : { id }),
        })
        return publicRecord(created, undefined)
      } catch (error) {
        return mapError(error)
      }
    },

    async updateOverlay(tenantId, id, input, actorId) {
      const tenant = assertTenant(tenantId)
      const actor = assertActor(actorId)
      if (typeof id !== 'string' || id.trim() === '') refuse('invalid-input', 'id is required.')
      const patch = overlayInput(input)
      const { store } = open()
      const source = store.rows(RECOMMENDATIONS).find((candidate) => candidate.tenant_id === tenant && candidate.id === id)
      if (!source && otherTenantHolds(store, tenant, id)) {
        refuse('tenant-mismatch', `Shadow record ${id} belongs to another tenant.`)
      }
      if (!source) refuse('unknown-record', 'The shadow record was not found in this tenant.')
      const overlay = findOverlay(store, tenant, id)
      const currentRevision = Number(overlay?.revision ?? 0)
      if (currentRevision !== patch.expectedRevision) {
        refuse('conflict', 'The shadow record changed since it was read; reload and retry.')
      }
      const verdict = patch.hasVerdict ? patch.verdict : typeof overlay?.verdict === 'string' ? overlay.verdict : null
      const outcome = patch.hasOutcome ? patch.outcome : typeof overlay?.outcome === 'string' ? overlay.outcome : null
      const note = patch.hasNote ? patch.note : typeof overlay?.note === 'string' ? overlay.note : null
      if (outcome !== null && verdict === null) {
        refuse('invalid-input', 'Record a verdict before an outcome.')
      }
      if (verdict === null && outcome !== null) {
        refuse('invalid-input', 'Clear the outcome before clearing the verdict.')
      }
      const at = store.clock.now()
      const revision = currentRevision + 1
      const row: ContentRecord = {
        tenant_id: tenant,
        id: typeof overlay?.id === 'string' ? overlay.id : store.ids.next('shadow_overlay'),
        recommendation_id: id,
        revision,
        verdict,
        outcome,
        note,
        created_at: typeof overlay?.created_at === 'string' ? overlay.created_at : at,
        created_by: typeof overlay?.created_by === 'string' ? overlay.created_by : actor,
        updated_at: at,
        updated_by: actor,
      }
      store.atomically(() => {
        if (overlay) store.replace(OVERLAYS, tenant, String(overlay.id), row)
        else store.insert(OVERLAYS, row)
      })
      return publicRecord(source as ContentRecord, row)
    },
  }
}
