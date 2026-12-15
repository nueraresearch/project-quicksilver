import { createHash } from 'node:crypto'

import {
  verifyDepartmentPortfolioApproval,
  verifyDepartmentPortfolioProposal,
  type DepartmentChangeProposal,
  type DepartmentPortfolioApproval,
  type DepartmentPortfolioProposal,
} from '@quicksilver/kernel/playbooks/department-economics'
import { FileStore } from '@quicksilver/strapi-plugin-quicksilver/cms/file-store.ts'
import {
  DepartmentAuditRepository,
  DepartmentRepository,
  type ContentRecord,
} from '@quicksilver/strapi-plugin-quicksilver/cms/repositories.ts'

type DepartmentStatus = 'active' | 'retired'

interface DepartmentRecord extends ContentRecord {
  name?: string
  companyId?: string
  economicsRunId?: string
  economicsDepartmentId?: string
  economicsStatus?: DepartmentStatus
  economicsBudgetUsd?: number
  economicsRevision?: number
  economicsProposalId?: string
  economicsApprovalDigest?: string
  economicsEvidenceRefs?: string[]
}

const cents = (amount: number) => Math.round(amount * 100) / 100
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function departmentDocumentId(companyId: string, runId: string, departmentId: string): string {
  const key = createHash('sha256').update(`${companyId}\0${runId}\0${departmentId}`).digest('hex').slice(0, 40)
  return `department.qs.${key}`
}

function legacyAuditId(runId: string, proposalId: string, actionId: string): string {
  const key = createHash('sha256').update(`${runId}\0${proposalId}\0${actionId}`).digest('hex').slice(0, 40)
  return `department-execution.qs.${key}`
}

export interface NativeDepartmentExecutorOptions {
  /** Reuse an open store in tests; production opens the snapshot for each apply. */
  store?: FileStore
}

/**
 * Apply founder-approved department budget/status changes in one native C1
 * snapshot transaction (`qs_departments` plus append-only
 * `qs_department_execution_audits`). This is a real internal effect, but it
 * never moves money or dispatches external tools. Every action is bound to the
 * kernel proposal and the founder's exact approval; stale records fail closed.
 */
export class NativeDepartmentExecutor {
  private readonly root: string
  private readonly companyId: string
  private readonly runId: string
  private readonly store?: FileStore

  constructor(root: string, companyId: string, runId: string, options: NativeDepartmentExecutorOptions = {}) {
    if (typeof root !== 'string' || root.trim() === '') throw new Error('The native department store needs a data directory.')
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(companyId) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(runId)) {
      throw new Error('Invalid companyId or Operate runId for department execution.')
    }
    this.root = root.trim()
    this.companyId = companyId
    this.runId = runId
    this.store = options.store
  }

  async apply(
    portfolio: DepartmentPortfolioProposal,
    approval: DepartmentPortfolioApproval,
    actor: { id: string; kind: string },
    now: Date,
  ): Promise<{ status: 'applied' | 'already-applied' | 'no-approved-actions'; changed: number; auditIds: string[] }> {
    if (!verifyDepartmentPortfolioProposal(portfolio)) throw new Error('Department proposal digest or policy is invalid; refusing to execute.')
    if (!verifyDepartmentPortfolioApproval(portfolio, approval)) throw new Error('Founder approval does not match the exact department proposal; refusing to execute.')
    if (actor.kind !== 'human' || actor.id !== portfolio.owner || actor.id !== approval.approvedBy) throw new Error('Only the approving human owner may execute this department proposal.')
    if (!(now instanceof Date) || Number.isNaN(now.getTime()) || now.getTime() < Date.parse(approval.approvedAt)) throw new Error('Execution time is invalid or precedes founder approval.')

    const approvedIds = new Set(approval.approvedActionIds)
    const actions = portfolio.proposals.filter((proposal) => approvedIds.has(proposal.proposalId) && proposal.action !== 'maintain')
    if (!actions.length) return { status: 'no-approved-actions', changed: 0, auditIds: [] }

    const store = this.store ?? new FileStore({ root: this.root, clock: { now: () => now.toISOString() } })
    const tenant = this.companyId
    const departments = new DepartmentRepository(store)
    const audits = new DepartmentAuditRepository(store)
    const approvalDigest = digest(approval)
    const auditRows = store.rows('qs_department_execution_audits')
    const existing = actions.map((action, index) => {
      const legacyId = legacyAuditId(this.runId, portfolio.proposalId, action.proposalId)
      const matches = auditRows.filter((row) => row.tenant_id === tenant && (
        row.id === legacyId ||
        (row.runId === this.runId && row.proposalId === portfolio.proposalId && row.actionId === action.proposalId)
      ))
      if (matches.length > 1) throw new Error('Department execution history is partial or conflicts with this approval; refusing to retry.')
      const row = matches[0]
      return row && {
        row,
        action,
        matches: row.proposalDigest === portfolio.digest &&
          row.approvalDigest === approvalDigest &&
          row.actionDigest === digest(actions[index]!),
      }
    })
    if (existing.some((entry) => entry !== undefined)) {
      if (!existing.every((entry) => entry?.matches)) {
        throw new Error('Department execution history is partial or conflicts with this approval; refusing to retry.')
      }
      return { status: 'already-applied', changed: 0, auditIds: existing.map((entry) => String(entry!.row.id)) }
    }

    const auditIds: string[] = []
    store.atomically(() => {
      for (const action of actions) {
        const id = departmentDocumentId(this.companyId, this.runId, action.departmentId)
        const matches = store.rows('qs_departments').filter((row) =>
          row.tenant_id === tenant &&
          row.economicsRunId === this.runId &&
          row.economicsDepartmentId === action.departmentId) as DepartmentRecord[]
        if (matches.length > 1) throw new Error(`Department ${action.departmentId} has duplicate economic records; refusing to execute.`)
        const current = matches[0]
        const beforeStatus = current?.economicsStatus ?? null
        const beforeBudget = current?.economicsBudgetUsd ?? 0
        const beforeRevision = current?.economicsRevision ?? 0
        const afterStatus: DepartmentStatus = action.action === 'retire' ? 'retired' : 'active'

        if (action.action === 'spawn') {
          if (current) throw new Error(`Department ${action.departmentId} already exists; spawn requires a new record.`)
          if (action.currentBudgetUsd !== 0 || action.proposedBudgetUsd <= 0) throw new Error('Spawn proposal has invalid current or proposed budget.')
          departments.createSync(tenant, {
            name: action.departmentId,
            companyId: this.companyId,
            economicsRunId: this.runId,
            economicsDepartmentId: action.departmentId,
            economicsStatus: 'active',
            economicsBudgetUsd: cents(action.proposedBudgetUsd),
            economicsRevision: 1,
            economicsProposalId: portfolio.proposalId,
            economicsApprovalDigest: approvalDigest,
            economicsEvidenceRefs: action.evidenceRefs,
          }, { actorId: actor.id, id })
        } else {
          if (!current || typeof current.revision !== 'number' || current.revision < 1 || beforeStatus !== 'active' || !Number.isFinite(beforeBudget) || beforeRevision < 1) {
            throw new Error(`Department ${action.departmentId} is missing a versioned active record; refusing to apply ${action.action}.`)
          }
          if (cents(beforeBudget) !== cents(action.currentBudgetUsd)) throw new Error(`Department ${action.departmentId} has a stale budget (stored ${beforeBudget}, proposal ${action.currentBudgetUsd}).`)
          if (action.action === 'fund' && action.proposedBudgetUsd <= action.currentBudgetUsd) throw new Error('Funding must increase the department budget.')
          if (action.action === 'shrink' && (action.proposedBudgetUsd < 0 || action.proposedBudgetUsd >= action.currentBudgetUsd)) throw new Error('Shrinking must reduce the department budget without going below zero.')
          if (action.action === 'retire' && action.proposedBudgetUsd !== 0) throw new Error('Retirement must set the department budget to zero.')
          departments.updateSync(tenant, current.id, {
            economicsStatus: afterStatus,
            economicsBudgetUsd: cents(action.proposedBudgetUsd),
            economicsRevision: beforeRevision + 1,
            economicsProposalId: portfolio.proposalId,
            economicsApprovalDigest: approvalDigest,
            economicsEvidenceRefs: action.evidenceRefs,
          }, { actorId: actor.id, expectedRevision: current.revision })
        }

        const audit = audits.appendSync(tenant, {
          proposalId: portfolio.proposalId,
          proposalDigest: portfolio.digest,
          actionId: action.proposalId,
          actionDigest: digest(action),
          approvalDigest,
          companyId: this.companyId,
          runId: this.runId,
          departmentId: action.departmentId,
          action: action.action as DepartmentChangeProposal['action'],
          fromStatus: beforeStatus,
          toStatus: afterStatus,
          fromBudgetUsd: cents(beforeBudget),
          toBudgetUsd: cents(action.proposedBudgetUsd),
          fromRevision: beforeRevision,
          toRevision: beforeRevision + 1,
          approvedBy: approval.approvedBy,
          executedAt: now.toISOString(),
        }, { actorId: actor.id })
        auditIds.push(String(audit.id))
      }
    })
    return { status: 'applied', changed: actions.length, auditIds }
  }
}
