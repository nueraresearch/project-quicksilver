/**
 * Mapping native records into the console's view shapes.
 *
 * The host path reads its authorized HTTP API and the in-process path passes
 * the same repository records through these same mappers. Nothing imports the
 * Sanity client or the host's file store.
 *
 * A field a record does not carry is null and labelled in the UI; it is never
 * invented.
 */
import { nativeGet, type NativeHostSettings } from './native-host.ts'
import { decisionActionFingerprint } from './decision-fingerprint.ts'
import { capRows } from './list-bounds.ts'
import { ENTITY_DIRECTORY_LIMIT, type CapabilityRow, type Company, type DecisionDetail, type DecisionList, type DecisionRow, type EntityRow } from './company-model.ts'

export const NATIVE_SOURCE = 'native' as const

type Fetcher = typeof fetch
type Json = Record<string, unknown>

function asRecord(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

function idList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '') : []
}

function recordFields(record: unknown): Json {
  return asRecord(asRecord(record).fields)
}

function recordId(record: unknown): string {
  return text(asRecord(record).id) ?? ''
}

function listRecords(body: unknown): unknown[] {
  const records = asRecord(body).records
  return Array.isArray(records) ? records : []
}

/** True when a native observation recorded a deviation; null when no observation exists. */
function observedDeviation(fields: Json): boolean | null {
  const observations = Array.isArray(fields.observations) ? fields.observations : []
  if (observations.some((entry) => asRecord(entry).deviation === true)) return true
  if (fields.deviation !== undefined) return fields.deviation === true
  return observations.length > 0 ? false : null
}

const STATUSES_NEEDING_APPROVAL = ['awaiting-approval', 'proposed', 'rollback-proposed']

/** The facts both decision views read, computed once. */
function decisionFacts(record: unknown) {
  const outer = asRecord(record)
  const fields = recordFields(record)
  const proposal = asRecord(fields.proposal)
  const status = text(fields.status) ?? 'proposed'
  const recommendation = text(asRecord(fields.authorization).recommendation)
  const requiredApproval =
    recommendation === null ? STATUSES_NEEDING_APPROVAL.includes(status) : recommendation !== 'execute-autonomously'
  return { outer, fields, proposal, status, recommendation, requiredApproval }
}

/** One decision record as the console's list row. */
export function toDecisionRow(record: unknown): DecisionRow {
  const { outer, fields, proposal, status, recommendation, requiredApproval } = decisionFacts(record)
  return {
    id: recordId(record),
    title: text(fields.title) ?? text(fields.description) ?? 'Untitled decision',
    action: text(fields.selectedAction) ?? text(proposal.description),
    status,
    riskLevel: typeof fields.riskLevel === 'number' && Number.isFinite(fields.riskLevel) ? fields.riskLevel : null,
    requiredApproval,
    safetyDecision: recommendation,
    requestedBy: text(fields.proposedBy),
    createdAt: text(outer.createdAt),
    kind: text(fields.kind),
  }
}

/** One decision record as the console's detail body. */
export function toDecisionDetail(record: unknown, viewerId: string, soleOperator = false): DecisionDetail {
  const { outer, fields, proposal, status, recommendation, requiredApproval } = decisionFacts(record)
  const snapshot = asRecord(fields.policySnapshot)
  const selectedAction = text(fields.selectedAction) ?? text(proposal.description) ?? text(fields.description)
  const policySnapshotVersion = text(fields.policySnapshotVersion)
  const riskLevel = typeof fields.riskLevel === 'number' && Number.isFinite(fields.riskLevel) ? fields.riskLevel : null
  const fingerprint = selectedAction !== null && policySnapshotVersion !== null
    ? decisionActionFingerprint({
        decisionId: recordId(record),
        selectedAction,
        policySnapshotVersion,
        riskLevel: riskLevel ?? 0,
        requiredApproval: fields.requiredApproval === true,
      })
    : null
  const process = asRecord(fields.process)
  const audit = Array.isArray(fields.audit) ? fields.audit : []
  const approvalRecord = asRecord(fields.approvalRecord)
  return {
    id: recordId(record),
    question: text(fields.title),
    selectedAction,
    reasoningSummary: text(fields.description),
    constraints: null,
    riskLevel,
    requiredApproval,
    status,
    safetyDecision: recommendation,
    requestedBy: text(fields.proposedBy),
    proposedBy: text(fields.proposedBy),
    actorId: text(proposal.actorId),
    approvedByName: text(asRecord(fields.approval).approvedBy),
    createdAt: text(outer.createdAt),
    executedAt: text(fields.executedAt),
    kind: text(fields.kind),
    observedDeviation: observedDeviation(fields),
    policyChecks: Array.isArray(snapshot.checks) ? snapshot.checks : null,
    policyResolutions: Array.isArray(snapshot.resolutions) ? snapshot.resolutions : null,
    evidenceTitles: null,
    reviewerNotes: null,
    evaluation: null,
    why: null,
    processName: text(process.name),
    processVersion: typeof process.version === 'number' ? String(process.version) : null,
    processHistory: audit.length === 0
      ? null
      : audit.map((entry) => {
          const item = asRecord(entry)
          return {
            transitionId: text(item.event),
            from: null,
            to: text(item.status),
            actorId: text(item.actorId),
            actorType: 'human',
            at: text(item.at),
            detail: text(item.detail),
          }
        }),
    approvalFingerprint: fingerprint,
    policyChanged: false,
    approvalRecordFingerprint: text(approvalRecord.actionFingerprint),
    executionAudit: fields.executionAudit ?? null,
    // The host decides this from its own configuration, so the console never
    // infers who may approve on its own.
    viewer: { id: viewerId, soleOperator },
    source: NATIVE_SOURCE,
  }
}

/** Newest-first decision page, with per-status counts, from the host. */
export async function loadNativeDecisionList(
  host: NativeHostSettings,
  options: { statuses: readonly string[]; limit: number; before?: string | undefined },
  fetcher: Fetcher = fetch,
): Promise<DecisionList> {
  const query = new URLSearchParams({ limit: String(options.limit) })
  if (options.statuses.length) query.set('status', options.statuses.join(','))
  if (options.before !== undefined && options.before.trim() !== '') query.set('before', options.before.trim())

  const body = asRecord(await nativeGet<unknown>(host, `/api/decisions/recent?${query}`, fetcher))
  const decisions = Array.isArray(body.decisions) ? body.decisions : []
  return {
    observedAt: text(body.observedAt) ?? new Date().toISOString(),
    hasMore: body.hasMore === true,
    counts: Object.fromEntries(
      Object.entries(asRecord(body.counts)).map(([key, value]) => [key, typeof value === 'number' ? value : 0]),
    ),
    decisions: decisions.map(toDecisionRow),
    source: NATIVE_SOURCE,
  }
}

/** One decision in full from the host. */
export async function loadNativeDecision(
  host: NativeHostSettings,
  id: string,
  viewerId: string,
  fetcher: Fetcher = fetch,
): Promise<DecisionDetail> {
  const body = asRecord(await nativeGet<unknown>(host, `/api/decisions/${encodeURIComponent(id)}`, fetcher))
  const viewer = asRecord(body.viewer)
  return toDecisionDetail(body.record, viewerId, viewer.soleOperator === true)
}

/** The entity directory and capability catalog, joined from host records. */
export async function loadNativeCompany(host: NativeHostSettings, fetcher: Fetcher = fetch): Promise<Company> {
  const [entityBody, capabilityBody, departmentBody] = await Promise.all([
    nativeGet<unknown>(host, '/api/entity', fetcher),
    nativeGet<unknown>(host, '/api/capability', fetcher),
    nativeGet<unknown>(host, '/api/department', fetcher),
  ])

  const capabilityRecords = listRecords(capabilityBody)
  const capabilityNames = new Map(
    capabilityRecords.map((record) => [recordId(record), text(recordFields(record).name) ?? recordId(record)]),
  )
  const departments = new Map(listRecords(departmentBody).map((record) => [recordId(record), text(recordFields(record).name) ?? '']))
  const entityRecords = listRecords(entityBody)
  const entityNames = new Map(entityRecords.map((record) => [recordId(record), text(recordFields(record).name) ?? recordId(record)]))

  const entities = entityRecords.map((record): EntityRow => {
    const fields = recordFields(record)
    const reportsTo = text(fields.reportsTo)
    const departmentId = idList(fields.departments)[0] ?? text(fields.department)
    const risk = fields.riskProfile
    return {
      id: recordId(record),
      name: text(fields.name) ?? recordId(record),
      entityType: text(fields.kind) ?? 'unknown',
      availability: text(fields.availability),
      riskProfile: typeof risk === 'number' && Number.isFinite(risk) ? risk : null,
      costProfile: text(fields.costProfile),
      department: departmentId === null ? null : departments.get(departmentId) ?? departmentId,
      reportsTo: reportsTo === null ? null : { id: reportsTo, name: entityNames.get(reportsTo) ?? reportsTo },
      capabilities: idList(fields.capabilities).map((id) => ({ id, name: capabilityNames.get(id) ?? id })),
    }
  })

  const capabilities = capabilityRecords
    .map((record): CapabilityRow => {
      const fields = recordFields(record)
      const risk = fields.baseRiskLevel
      return {
        id: recordId(record),
        name: text(fields.name) ?? recordId(record),
        resource: text(fields.resource),
        action: text(fields.action),
        riskLevel: typeof risk === 'number' && Number.isFinite(risk) ? risk : null,
        authorizedEntities: idList(fields.entities).length,
      }
    })
    .sort((left, right) => left.name.localeCompare(right.name))

  // Match the directory contract: name first, id as the tie-breaker, then cap.
  entities.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
  const { rows, truncated } = capRows(entities, ENTITY_DIRECTORY_LIMIT)
  return { total: entities.length, entities: rows, truncated, capabilities, source: NATIVE_SOURCE }
}
