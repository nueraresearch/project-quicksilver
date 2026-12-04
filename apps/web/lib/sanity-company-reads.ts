/**
 * Sanity as a `CompanyModelReads` source.
 *
 * This is the only console read path that issues GROQ. It exists so the rest of
 * the console has one boundary to migrate off, and so the two sources can be
 * compared by one conformance suite. Removing an entry from the Sanity allowlist
 * is how a page finishes moving.
 */
import type { SanityClient } from '@sanity/client'

import type {
  Company,
  CompanyModelReads,
  DecisionDetail,
  DecisionList,
  DecisionRow,
  ReadViewer,
} from './company-model.ts'
import { DECISION_DETAIL_QUERY } from './decision-audit.ts'
import { loadEntityDirectory } from './entity-directory.ts'
import { currentPolicySnapshotVersion, decisionActionFingerprint, soleOperatorId } from './nqc-approval.ts'
import { getSanityClient } from './sanity-client.ts'

type FetchClient = Pick<SanityClient, 'fetch'>

const LIST_QUERY = `*[_type == "decision" && (count($statuses) == 0 || status in $statuses) && (!defined($before) || coalesce(createdAt, _createdAt) < $before)]
  | order(coalesce(createdAt, _createdAt) desc)[0...$limit]{
  _id, question, selectedAction, status, riskLevel, requiredApproval, safetyDecision, requestedBy, createdAt, kind
}`

const COUNTS_QUERY = `{
  "proposed": count(*[_type == "decision" && status == "proposed"]),
  "awaiting-approval": count(*[_type == "decision" && status == "awaiting-approval"]),
  "approved": count(*[_type == "decision" && status == "approved"]),
  "executed": count(*[_type == "decision" && status == "executed"]),
  "failed": count(*[_type == "decision" && status == "failed"]),
  "rejected": count(*[_type == "decision" && status == "rejected"]),
  "rollback-proposed": count(*[_type == "decision" && status == "rollback-proposed"]),
  "rolled-back": count(*[_type == "decision" && status == "rolled-back"])
}`

interface RawRow {
  kind?: string | null
  _id: string
  question?: string | null
  selectedAction?: string | null
  status?: string | null
  riskLevel?: number | null
  requiredApproval?: boolean | null
  safetyDecision?: string | null
  requestedBy?: string | null
  createdAt?: string | null
}

function toRow(row: RawRow): DecisionRow {
  return {
    id: row._id,
    title: row.question?.trim() || row.selectedAction?.trim() || 'Untitled decision',
    action: row.selectedAction ?? null,
    status: row.status ?? 'proposed',
    riskLevel: row.riskLevel ?? null,
    requiredApproval: row.requiredApproval === true,
    safetyDecision: row.safetyDecision ?? null,
    requestedBy: row.requestedBy ?? null,
    kind: row.kind ?? null,
    createdAt: row.createdAt ?? null,
  }
}

/** The configured Sanity read client as a source. The only place the console's reads build one. */
export function createSanityCompanyReads(): CompanyModelReads {
  return sanityCompanyReads(getSanityClient('read'))
}

export function sanityCompanyReads(client: FetchClient): CompanyModelReads {
  return {
    source: 'sanity',

    async listDecisions({ statuses, limit, before }): Promise<DecisionList> {
      const [found, counts] = await Promise.all([
        client.fetch<RawRow[]>(LIST_QUERY, { statuses, before, limit: limit + 1 }),
        client.fetch<Record<string, number>>(COUNTS_QUERY),
      ])
      const rows = found ?? []
      return {
        observedAt: new Date().toISOString(),
        hasMore: rows.length > limit,
        counts,
        decisions: rows.slice(0, limit).map(toRow),
        source: 'sanity',
      }
    },

    async getDecision(id: string, viewer: ReadViewer): Promise<DecisionDetail | null> {
      const doc = await client.fetch<Record<string, unknown> | null>(DECISION_DETAIL_QUERY, { id })
      if (!doc) return null

      const { _id, policyIds, ...rest } = doc as Record<string, unknown> & {
        _id: string
        policyIds?: string[] | null
        selectedAction?: string | null
        policySnapshotVersion?: string | null
        riskLevel?: number | null
        requiredApproval?: boolean | null
        status?: string | null
      }
      // What an approval covers, and whether the policies it was planned under have changed:
      // the same two facts the approve route checks, so the page can show a button only when it can work.
      const pending = rest.status === 'awaiting-approval' || rest.status === 'proposed'
      const live = pending && rest.policySnapshotVersion ? await currentPolicySnapshotVersion(client, policyIds ?? []) : null
      const policyChanged = pending && (!rest.policySnapshotVersion || live !== rest.policySnapshotVersion)
      const approvalFingerprint = rest.selectedAction && rest.policySnapshotVersion
        ? decisionActionFingerprint({
          decisionId: _id,
          selectedAction: rest.selectedAction,
          policySnapshotVersion: rest.policySnapshotVersion,
          riskLevel: rest.riskLevel ?? 0,
          requiredApproval: rest.requiredApproval ?? false,
        })
        : null

      return {
        id: _id,
        ...rest,
        approvalFingerprint,
        policyChanged,
        source: 'sanity',
        viewer: { id: viewer.id, soleOperator: soleOperatorId()?.trim() === viewer.id },
      } as DecisionDetail
    },

    async listCompany(): Promise<Company> {
      const directory = await loadEntityDirectory(client)
      return { ...directory, capabilities: [], source: 'sanity' }
    },
  }
}
