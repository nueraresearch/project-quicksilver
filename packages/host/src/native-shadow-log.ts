/**
 * The Onboard pilot's view of the one native host shadow store.
 *
 * The pilot keeps no per-intent file log and no separate learner file. Recommendations are
 * `qs_shadow_recommendations` rows and the owner's verdict, outcome and note
 * are `qs_shadow_overlays` rows, both tenant-scoped. The store root is the
 * native root (`QUICKSILVER_NATIVE_SHADOW_STORE_DIR`) or `<intentDir>/shadow-native`
 * for a local pilot, so the CLI, Operate, What-if and the web console all use
 * the same storage shape.
 *
 * Aura's learner is derived from the judged native records. It is not stored
 * as a second artifact: every prediction is written on the source record
 * before the verdict, and the learner is replayed in time order.
 */
import { resolve } from 'node:path'

import {
  createHostShadowStore,
  type HostShadowRecord,
  type HostShadowStore,
} from '@quicksilver/strapi-plugin-quicksilver/host/shadow-store.ts'
import type { ShadowLog, ShadowRecommendation, Outcome, Verdict } from '@quicksilver/kernel/playbooks/shadow'
import { learnFromVerdict, newVerdictLearner, type LearnerState } from '@quicksilver/aura'

export const NATIVE_SHADOW_STORE_ENV = 'QUICKSILVER_NATIVE_SHADOW_STORE_DIR'

export function nativeShadowStoreRoot(intentDir: string): string {
  const configured = process.env[NATIVE_SHADOW_STORE_ENV]?.trim()
  return configured ? resolve(configured) : resolve(intentDir, 'shadow-native')
}

export function nativeShadowTenant(explicit?: string): string {
  return explicit?.trim() || process.env.QUICKSILVER_TENANT_ID?.trim() || 'nuera'
}

export function openNativeShadowStore(intentDir: string): HostShadowStore {
  return createHostShadowStore(nativeShadowStoreRoot(intentDir))
}

function recordToRecommendation(record: HostShadowRecord): ShadowRecommendation {
  const source = record as HostShadowRecord & {
    source?: 'human' | 'agent'
    features?: Record<string, number>
    prediction?: ShadowRecommendation['prediction']
  }
  const at = String(record.overlayUpdatedAt ?? record.sourceUpdatedAt ?? record.proposedAt)
  const by = String(record.overlayUpdatedBy ?? record.sourceUpdatedBy ?? 'unknown')
  const note = typeof record.note === 'string' ? record.note : undefined
  const verdict = typeof record.verdict === 'string'
    ? { value: record.verdict as Verdict, by, at, ...(note ? { note } : {}) }
    : undefined
  const outcome = typeof record.outcome === 'string'
    ? { value: record.outcome as Outcome, by, at, ...(note ? { note } : {}) }
    : undefined
  return {
    id: record.id,
    department: record.department,
    description: record.description,
    proposedAt: record.proposedAt,
    kernel: record.kernel as ShadowRecommendation['kernel'],
    executed: false,
    ...(source.source ? { source: source.source } : {}),
    ...(source.features ? { features: source.features } : {}),
    ...(source.prediction ? { prediction: source.prediction } : {}),
    ...(verdict ? { verdict } : {}),
    ...(outcome ? { outcome } : {}),
  }
}

function toLog(records: HostShadowRecord[], intentId?: string): ShadowLog {
  return {
    recommendations: records
      .filter((record) => intentId === undefined || record.intentId === intentId)
      .map(recordToRecommendation)
      .sort((left, right) => left.proposedAt.localeCompare(right.proposedAt) || left.id.localeCompare(right.id)),
  }
}

/** Every native shadow record in the tenant, oldest first; optionally one intent. */
export async function readNativeShadowLog(intentDir: string, tenantId?: string, intentId?: string): Promise<ShadowLog> {
  return toLog(await openNativeShadowStore(intentDir).list(nativeShadowTenant(tenantId)), intentId)
}

export async function createNativeShadowRecommendation(
  intentDir: string,
  input: {
    intentId: string
    department: string
    description: string
    proposedAt: string
    kernel: ShadowRecommendation['kernel']
    prediction?: ShadowRecommendation['prediction']
    features?: Record<string, number>
  },
  actorId: string,
  tenantId?: string,
): Promise<HostShadowRecord> {
  return openNativeShadowStore(intentDir).create(nativeShadowTenant(tenantId), input, actorId)
}

export async function updateNativeShadowOverlay(
  intentDir: string,
  id: string,
  input: { verdict?: Verdict | null; outcome?: Outcome | null; note?: string | null },
  actorId: string,
  tenantId?: string,
): Promise<HostShadowRecord> {
  const store = openNativeShadowStore(intentDir)
  const tenant = nativeShadowTenant(tenantId)
  const current = await store.get(tenant, id)
  return store.updateOverlay(tenant, id, { expectedRevision: current.revision, ...input }, actorId)
}

/** Aura's learner, replayed from the judged native records. Nothing extra is stored. */
export function learnerFromShadowLog(log: ShadowLog): LearnerState {
  let learner = newVerdictLearner()
  for (const rec of log.recommendations) {
    if (rec.verdict) learner = learnFromVerdict(learner, rec, rec.verdict.value)
  }
  return learner
}
