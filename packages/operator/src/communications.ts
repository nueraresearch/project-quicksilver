/**
 * Operator Communications Engine.
 *
 * Implements governed dispatch for drafted communications:
 * - Systems of record: draftedCommunication documents.
 * - Human-in-the-loop: communication must be in 'approved' status to dispatch.
 * - Fail-closed: unapproved or missing recipient refuses dispatch.
 * - Sync target: dispatches to external channel adapters (email, slack, etc.) or generates mailto/export payloads.
 */

import type { ChannelAdapter } from './channels/types.ts'

export interface CommunicationApproval {
  /** The human who approved the draft. Never the principal that drafted it. */
  by: string
  /** When they approved it, as an ISO timestamp. */
  at: string
  /** Optional immutable record the approval came from (a host action proposal). */
  reference?: string
}

export interface DraftedCommunicationRecord {
  id: string
  kind: 'email' | 'message' | 'note'
  to: {
    name?: string
    email?: string
    handle?: string
  }
  subject?: string
  body: string
  status: 'draft' | 'approved' | 'sent' | 'cancelled'
  /** The principal that drafted it, so approval can prove separation of duties. */
  createdBy?: string
  /** Required before an email leaves: a status alone is not an approval record. */
  approval?: CommunicationApproval
  deliveryChannel?: string
  linkedCommitmentId?: string
  linkedDecisionId?: string
  createdAt?: string
  sentAt?: string
}

export interface DispatchResult {
  success: boolean
  communicationId: string
  deliveredVia: string
  dispatchedAt: string
  externalId?: string
  error?: string
}

export function formatMailtoUrl(comm: DraftedCommunicationRecord): string {
  if (!comm.to.email) {
    throw new Error(`Cannot generate mailto URL for communication "${comm.id}": recipient has no email address.`)
  }
  const params = new URLSearchParams()
  if (comm.subject) params.set('subject', comm.subject)
  params.set('body', comm.body)
  return `mailto:${encodeURIComponent(comm.to.email)}?${params.toString()}`
}

/**
 * Why an email must not leave, or `undefined` when the approval is complete.
 * A draft, a status flip with no approver, an unparseable timestamp or an
 * approver equal to the drafter all refuse before an adapter is reached.
 */
export function approvalProblem(comm: DraftedCommunicationRecord): string | undefined {
  const approval = comm.approval
  if (!approval) {
    return `Refusing to dispatch communication "${comm.id}": it has no approval record, so no human has approved it.`
  }
  if (typeof approval.by !== 'string' || !approval.by.trim()) {
    return `Refusing to dispatch communication "${comm.id}": the approval names no approver.`
  }
  const at = Date.parse(approval.at)
  if (typeof approval.at !== 'string' || !Number.isFinite(at)) {
    return `Refusing to dispatch communication "${comm.id}": the approval has no valid timestamp.`
  }
  if (comm.createdBy !== undefined && approval.by === comm.createdBy) {
    return `Refusing to dispatch communication "${comm.id}": the approver is the principal that drafted it.`
  }
  return undefined
}

export class CommunicationsDispatcher {
  private readonly adapters = new Map<string, ChannelAdapter>()

  constructor(adapters: ChannelAdapter[] = []) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.kind, adapter)
      this.adapters.set(adapter.id, adapter)
    }
  }

  /**
   * Dispatch an approved communication.
   * Enforces fail-closed human approval: only 'approved' status may be dispatched.
   */
  async dispatch(comm: DraftedCommunicationRecord, now = new Date()): Promise<DispatchResult> {
    if (comm.status !== 'approved') {
      return {
        success: false,
        communicationId: comm.id,
        deliveredVia: comm.deliveryChannel ?? 'none',
        dispatchedAt: now.toISOString(),
        error: `Refusing to dispatch communication "${comm.id}": status is "${comm.status}", must be "approved" by a human.`,
      }
    }

    const channel = comm.deliveryChannel ?? (comm.kind === 'email' ? 'email' : 'message')

    if (channel === 'email') {
      const recipient = comm.to.email
      if (!recipient) {
        return {
          success: false,
          communicationId: comm.id,
          deliveredVia: channel,
          dispatchedAt: now.toISOString(),
          error: `Cannot dispatch email: recipient email address is missing for "${comm.id}".`,
        }
      }

      const approval = approvalProblem(comm)
      if (approval) {
        return {
          success: false,
          communicationId: comm.id,
          deliveredVia: channel,
          dispatchedAt: now.toISOString(),
          error: approval,
        }
      }

      const emailAdapter = this.adapters.get('email')
      if (emailAdapter) {
        try {
          // The subject and the communication id travel with the body: the
          // adapter must not invent either, and a retried send reuses the id.
          await emailAdapter.send(recipient, comm.body, { ...(comm.subject ? { subject: comm.subject } : {}), idempotencyKey: comm.id })
          return {
            success: true,
            communicationId: comm.id,
            deliveredVia: 'email-adapter',
            dispatchedAt: now.toISOString(),
          }
        } catch (err) {
          return {
            success: false,
            communicationId: comm.id,
            deliveredVia: 'email-adapter',
            dispatchedAt: now.toISOString(),
            error: err instanceof Error ? err.message : String(err),
          }
        }
      }

      // If no live adapter is wired, provide mailto export target
      return {
        success: true,
        communicationId: comm.id,
        deliveredVia: 'mailto-export',
        dispatchedAt: now.toISOString(),
        externalId: formatMailtoUrl(comm),
      }
    }

    // Generic adapter lookup
    const adapter = this.adapters.get(channel)
    if (!adapter) {
      return {
        success: false,
        communicationId: comm.id,
        deliveredVia: channel,
        dispatchedAt: now.toISOString(),
        error: `No configured adapter for delivery channel "${channel}".`,
      }
    }

    const recipient = comm.to.handle ?? comm.to.email ?? comm.to.name
    if (!recipient) {
      return {
        success: false,
        communicationId: comm.id,
        deliveredVia: channel,
        dispatchedAt: now.toISOString(),
        error: `Missing recipient identifier for channel "${channel}".`,
      }
    }

    try {
      await adapter.send(recipient, comm.body)
      return {
        success: true,
        communicationId: comm.id,
        deliveredVia: channel,
        dispatchedAt: now.toISOString(),
      }
    } catch (err) {
      return {
        success: false,
        communicationId: comm.id,
        deliveredVia: channel,
        dispatchedAt: now.toISOString(),
        error: err instanceof Error ? err.message : String(err),
      }
    }
  }
}
