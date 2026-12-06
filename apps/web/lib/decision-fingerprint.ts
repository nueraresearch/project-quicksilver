import { createHash } from 'node:crypto'

/**
 * The approval fingerprint every decision path computes.
 *
 * It must serialize exactly like `decisionActionFingerprint` in
 * `nqc-approval.ts` and in the native lifecycle engine, or an approval granted
 * through one path would refuse at execution through another.
 */
export interface DecisionActionBinding {
  decisionId: string
  selectedAction: string
  policySnapshotVersion: string
  riskLevel: number
  requiredApproval: boolean
}

export function decisionActionFingerprint(binding: DecisionActionBinding): string {
  const canonical = JSON.stringify({
    decisionId: binding.decisionId,
    selectedAction: binding.selectedAction,
    policySnapshotVersion: binding.policySnapshotVersion,
    riskLevel: binding.riskLevel,
    requiredApproval: binding.requiredApproval,
  })
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`
}
