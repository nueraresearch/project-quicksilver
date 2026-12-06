/**
 * Contradiction analysis for the native Quicksilver backend.
 *
 * Rules are explicit and deterministic:
 * - Two policies in the same scope conflict when one allows and one denies.
 *   Equal top priority is an unresolved conflict (blocking). A higher priority
 *   resolves it, and the winner is named rather than inferred.
 * - Two measurements for the same metric that disagree are an inconsistency,
 *   reported with the provenance of both.
 * - Metric drift compares a metric's recorded value with the latest
 *   measurement. When there is no measurement, the finding says so; it never
 *   invents an observed value.
 */

import { isPlainObject, refuse } from '../utils/refusal.ts'
import type { OntologyRecord, TenantScope } from '../utils/types.ts'
import type { OntologyRepository } from '../repository/index.ts'

export type PolicyEffect = 'allow' | 'deny' | 'review'

export interface PolicyConflictPolicy {
  id: string
  name: string
  effect: PolicyEffect
  priority: number
}

export interface PolicyConflict {
  scope: string
  /** True when the top priority is shared, so priority cannot decide it. */
  blocking: boolean
  resolution: 'equal-priority' | 'higher-priority-wins'
  winningPolicyId?: string
  policies: PolicyConflictPolicy[]
}

export interface EvidenceInconsistency {
  metricId: string
  reason: 'disagreeing-measurements'
  values: Array<{ evidenceId: string; value: number; observedAt?: string }>
}

export type MetricDriftFinding =
  | { metricId: string; reason: 'no-current-value' }
  | { metricId: string; reason: 'no-evidence'; currentValue: number }
  | {
      metricId: string
      reason: 'consistent' | 'drift'
      currentValue: number
      observedValue: number
      evidenceId: string
      tolerance: number
      delta: number
    }

const byId = (a: { id: string }, b: { id: string }): number => a.id.localeCompare(b.id)
const byMetricId = (a: { metricId: string }, b: { metricId: string }): number => a.metricId.localeCompare(b.metricId)

function stringField(record: OntologyRecord, key: string): string | undefined {
  const value = record.fields[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

function numericValue(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function policyEffect(record: OntologyRecord): PolicyEffect {
  const effect = record.fields.effect
  if (effect === 'allow' || effect === 'deny' || effect === 'review') return effect
  refuse('invalid-input', `Policy ${record.id} has no recognised effect.`)
}

function policyPriority(record: OntologyRecord): number {
  const priority = record.fields.priority ?? 0
  if (typeof priority !== 'number' || !Number.isInteger(priority)) refuse('invalid-input', `Policy ${record.id} has a non-integer priority.`)
  return priority
}

function policyScope(record: OntologyRecord): string {
  const rules = record.fields.rules
  if (!isPlainObject(rules)) refuse('invalid-input', `Policy ${record.id} has no rules object.`)
  const scope = rules.scope
  if (scope === undefined || scope === null) return 'global'
  if (typeof scope !== 'string' || scope.trim() === '') refuse('invalid-input', `Policy ${record.id} has a malformed rules.scope.`)
  return scope
}

interface Measurement {
  evidenceId: string
  value: number
  observedAt?: string
}

/** Measurements grouped per metric. Evidence without a numeric value is not guessed at. */
async function measurementsByMetric(repository: OntologyRepository, scope: TenantScope): Promise<Map<string, Measurement[]>> {
  const [evidence, metrics] = await Promise.all([repository.list(scope, 'evidence'), repository.list(scope, 'metric')])
  const metricIds = new Set(metrics.map((metric) => metric.id))
  const grouped = new Map<string, Measurement[]>()
  for (const record of evidence) {
    if (record.fields.kind !== 'measurement') continue
    const metricId = stringField(record, 'metric')
    if (metricId === undefined) continue
    if (!metricIds.has(metricId)) {
      refuse('unknown-record', `Evidence ${record.id} names metric ${metricId} that is not in tenant ${scope.tenantId}.`)
    }
    const content = record.fields.content
    if (!isPlainObject(content)) refuse('invalid-input', `Evidence ${record.id} has no content object.`)
    const value = numericValue(content.value)
    if (value === undefined) continue
    const observedAt = stringField(record, 'observedAt')
    const list = grouped.get(metricId) ?? []
    list.push({ evidenceId: record.id, value, ...(observedAt === undefined ? {} : { observedAt }) })
    grouped.set(metricId, list)
  }
  for (const list of grouped.values()) {
    list.sort((a, b) => (a.observedAt ?? '').localeCompare(b.observedAt ?? '') || a.evidenceId.localeCompare(b.evidenceId))
  }
  return grouped
}

export class ContradictionEngine {
  private readonly repository: OntologyRepository

  constructor(repository: OntologyRepository) {
    this.repository = repository
  }

  async detectPolicyConflicts(scope: TenantScope): Promise<PolicyConflict[]> {
    const policies = await this.repository.list(scope, 'policy')
    const byScope = new Map<string, PolicyConflictPolicy[]>()
    for (const record of policies) {
      const scopeKey = policyScope(record)
      const entry: PolicyConflictPolicy = {
        id: record.id,
        name: stringField(record, 'name') ?? record.id,
        effect: policyEffect(record),
        priority: policyPriority(record),
      }
      const list = byScope.get(scopeKey) ?? []
      list.push(entry)
      byScope.set(scopeKey, list)
    }

    const conflicts: PolicyConflict[] = []
    for (const [scopeKey, entries] of byScope) {
      const allows = entries.filter((entry) => entry.effect === 'allow')
      const denies = entries.filter((entry) => entry.effect === 'deny')
      if (allows.length === 0 || denies.length === 0) continue

      const contenders = [...allows, ...denies]
      const topPriority = Math.max(...contenders.map((entry) => entry.priority))
      const top = contenders.filter((entry) => entry.priority === topPriority)
      const blocking = new Set(top.map((entry) => entry.effect)).size > 1
      const winner = blocking ? undefined : top.slice().sort(byId)[0]

      conflicts.push({
        scope: scopeKey,
        blocking,
        resolution: blocking ? 'equal-priority' : 'higher-priority-wins',
        ...(winner === undefined ? {} : { winningPolicyId: winner.id }),
        policies: contenders.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id)),
      })
    }

    return conflicts.sort((a, b) => a.scope.localeCompare(b.scope))
  }

  async checkEvidenceConsistency(scope: TenantScope): Promise<EvidenceInconsistency[]> {
    const grouped = await measurementsByMetric(this.repository, scope)
    const findings: EvidenceInconsistency[] = []
    for (const [metricId, measurements] of grouped) {
      const distinct = new Set(measurements.map((measurement) => measurement.value))
      if (distinct.size <= 1) continue
      findings.push({
        metricId,
        reason: 'disagreeing-measurements',
        values: measurements.map((measurement) => ({
          evidenceId: measurement.evidenceId,
          value: measurement.value,
          ...(measurement.observedAt === undefined ? {} : { observedAt: measurement.observedAt }),
        })),
      })
    }
    return findings.sort(byMetricId)
  }

  async detectMetricDrift(scope: TenantScope, options: { tolerance?: number } = {}): Promise<MetricDriftFinding[]> {
    const tolerance = options.tolerance ?? 0
    if (!Number.isFinite(tolerance) || tolerance < 0) refuse('invalid-input', 'Drift tolerance must be a finite number of zero or more.')

    const metrics = await this.repository.list(scope, 'metric')
    const grouped = await measurementsByMetric(this.repository, scope)
    const findings: MetricDriftFinding[] = []

    for (const metric of metrics) {
      const currentValue = numericValue(metric.fields.currentValue)
      if (currentValue === undefined) {
        findings.push({ metricId: metric.id, reason: 'no-current-value' })
        continue
      }
      const measurements = grouped.get(metric.id) ?? []
      if (measurements.length === 0) {
        findings.push({ metricId: metric.id, reason: 'no-evidence', currentValue })
        continue
      }
      const latest = measurements[measurements.length - 1]
      if (latest === undefined) continue
      const delta = currentValue - latest.value
      findings.push({
        metricId: metric.id,
        reason: Math.abs(delta) > tolerance ? 'drift' : 'consistent',
        currentValue,
        observedValue: latest.value,
        evidenceId: latest.evidenceId,
        tolerance,
        delta,
      })
    }

    return findings.sort(byMetricId)
  }
}
