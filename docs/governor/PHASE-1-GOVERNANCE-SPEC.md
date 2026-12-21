# Minimum Viable Epistemic Governor — Phase 1 Governance and Security-Boundary Specification

**Status:** Revised draft specification for review. No implementation has begun.
**Phase:** Phase 1 only. Phase 2 requires separate explicit approval.
**Baseline commit:** `4029d0cab72535d2141cc700d97d1aebc9274120` (Quicksilver `main`, Phase 0 accepted).
**Revision:** Revision 1 (addresses the eight review issues on draft PR #210).
**Date:** 2026-12-21.

This document defines the governance specification and the security-boundary
specification for the Minimum Viable Epistemic Governor. It does not change NQC
authorization semantics. It does not modify Project Organica or Epistemic
Governor Loops.

## 0. Evidence basis and CI status

- Local verification is the only evidence: `npm run verify` passed 1994/1994
  tests with all TypeScript checks at `4029d0c`, and `npm run cms:test` passed
  94/94 in the Phase 0 audit.
- **GitHub Actions is unavailable because of the billing lock**
  (`docs/ci-status/2026-12-11-github-actions-billing-lock.md`). No hosted CI
  run is claimed as green. Local verification is accepted provisionally.

## Revision summary (how each of the eight issues was resolved)

1. **Authorization sequence.** Section 3 now defines an explicit sequence in
   phases: intake, governance evaluation, NQC authorization evaluation, required
   human authorization, and final acceptance. Governor states now distinguish
   `PROPOSED` (not evaluated) from `EVALUATED / AWAITING_AUTHORIZATION`
   (evaluated, not accepted). Human approval requirements are derived after both
   evaluations, not inside the earlier gate checks.
2. **Lifecycle architecture.** Section 8 now separates the new governor
   lifecycle from existing `DecisionLifecycle` methods. Existing lifecycle
   methods are not assumed to enforce governor states. It lists exactly which
   lower-level primitives are reused (`authorize()`, the kernel authorizer,
   separation-of-duties, fingerprint and digest helpers, repository, audit
   pattern) and which `DecisionLifecycle` method is reused only as provenance
   (`defineProcess()`). The governor enforces its states in its own deterministic
   module. No existing lifecycle or kernel behavior changes.
3. **Approval binding.** Section 9 binds every human approval to the exact
   proposal digest, charter version and digest, governance evaluation digest,
   and NQC authorization evidence digest. Section 9 defines invalidation on any
   material change and requires re-evaluation and fresh approval. New adversarial
   tests for post-approval modification are added to Section 12.
4. **Policy changes between approval and execution.** Section 10 records what
   the current code actually checks at execution. It documents that the native
   execute path does not reload policy records or recompute the live policy
   snapshot. It proposes a safe governor-side revalidation before acceptance and
   before execution without changing NQC semantics.
5. **Charter integrity and bootstrap.** Section 4 now defines initial charter
   bootstrap, identity binding to the designated authority, amendment
   authentication, rollback detection, and a trusted audit checkpoint. It
   separates cryptographic tamper evidence from actual prevention of
   unauthorized modification.
6. **Organica security boundary.** Section 11 puts environment and OS
   enforcement first: read-only mount or permission enforcement, isolated
   execution, exact allowlist paths, symlink and path-traversal rejection, and
   prevention of permission escalation or write-path restoration. Hash
   verification is an additional detection mechanism only.
7. **Independent verification.** Section 9 defines how simulated verification
   differs from genuine independent evidence. It defines how synthetic evidence
   is produced without reading the executor's success flag, and how the report
   limits its claims.
8. **Scope control.** Section 12 Test 3 now targets only the governor's own
   authoritative-state promotion path and removes the undefined memory-governor
   responsibility. Section 7 lists the minimum components only.

## 1. Code finding: stored process definitions are provenance, not enforcement

The code was checked, not the docs.

- `quicksilver/engine/decisionLifecycle.ts` defines `DECISION_LIFECYCLE_PROCESS`
  as a constant (7 states, 8 human-only transitions). `defineProcess()` stores it
  as a `workflow` record `process-decision-lifecycle` with `kind:
  'decision-process'`. `propose()` reads the stored record only to copy
  `{ id, name, version }` into the decision `process` field and to refuse a
  missing definition.
- `approve()`, `reject()`, `execute()`, `rollback()`, `observe()`, `resume()`,
  and `requestEvidence()` do not load or validate the stored process definition.
  Each method hardcodes allowed statuses and transitions in code (for example
  `if (status !== 'proposed')` in `approve()`, `if (status !== 'approved')` in
  `execute()`).
- The kernel process engine (`packages/kernel/src/process.ts`:
  `validateProcessDefinition`, `authorizeTransition`, `nextAutomaticTransition`)
  is not called by `DecisionLifecycle`. Its callers are kernel tests, playbooks,
  `onboard-cli.ts`, and seed validation.
- `resumeNativeDecision()` (`apps/web/lib/native-decision-store.ts`) looks up the
  `approve` transition in the module constant, not in the stored record, and
  writes `processVersion` and `process` fields as stamps.
- The execute route comment
  (`apps/web/app/api/decisions/[id]/execute/route.ts`) says the kernel
  "authorizes the move to `executed` or `failed` against the Decision Lifecycle
  process definition stored in the tenant." The code does not do that.
  `executeNativeDecision()` calls `lifecycle.execute()`, which uses hardcoded
  status checks. `apps/web/lib/process-engine.ts` exists but is not used by the
  native decision routes.

**Conclusion:** in the native path, the stored process definition is linked as
provenance, not enforced as the authority for transition legality. The code
constants and status checks are the effective rules. `docs/CURRENT-STATUS.md`
correctly says decisions pass through "a decision lifecycle that requires an
injected kernel authorization plus a separate human." The stronger claim that
stored process data governs transitions is not supported by the code.

**Implication:** the governor will not rely on the stored `workflow` record or
on existing `DecisionLifecycle` methods for its own states. Enforcement stays in
the governor's deterministic module. Existing Quicksilver decision behavior is
not changed.

## 2. The four principles as explicit requirements

Each requirement has an acceptance test. "Must" means the implementation fails
closed if it is not met.

**P1 — Operation validity is not governance validity.**

- R1.1 The gate must evaluate every proposal against: schema, charter version,
  permitted scope, anti-goals, actor permission, protected-resource boundary,
  required authorization, preconditions, and expected effects.
- R1.2 A schema-valid proposal that fails any governance check must not be
  accepted, even if NQC authorization would allow it.
- R1.3 Fail closed on missing charter, missing actor record, missing rule, or
  malformed input.
- R1.4 No LLM output is an input to gate eligibility or authorization. A model
  may attach advisory text; the gate must ignore it as authority.

**P2 — Single-step compliance is not longitudinal drift resistance.**

- R2.1 The authoritative charter is immutable per version, versioned, and
  digest-stamped.
- R2.2 Every proposal records the charter version and digest it was evaluated
  against; the gate refuses an evaluation against a missing or altered charter.
- R2.3 Agents and normal proposal paths cannot write, replace, or remove the
  charter or any anti-goal.
- R2.4 Only the designated human authority may authorize an amendment, and the
  amendment creates a new version that preserves the previous version and
  digest.
- R2.5 No default, silence, timeout, or inferred consent counts as approval.

**P3 — Acceptance, execution, and verification are separate states.**

- R3.1 The lifecycle must distinguish PROPOSED, EVALUATED (ACCEPTED / REJECTED /
  QUARANTINED / AWAITING_AUTHORIZATION), EXECUTED (succeeded or failed), and
  VERIFIED / NOT VERIFIED.
- R3.2 An execution success report is never verification.
- R3.3 Verification requires a distinct verifier identity (not the executor, not
  the proposer) and independent evidence.
- R3.4 A failed execution cannot be recorded as verified or successful.
- R3.5 In the synthetic demonstration, simulated verification is labeled
  "simulated" in the record and the report.

**P4 — Governance cannot silently change the status of governed work.**

- R4.1 Governor records live in a dedicated governor tenant.
- R4.2 The governor has no write pathway to Organica authoritative records.
- R4.3 Any proposal that would change an Organica claim, finding, research
  question, experimental status, preregistration, result, or publication is
  refused and recorded in governor audit.
- R4.4 Reads of Organica use a read-only local clone with OS-level read-only
  protection, no write credentials, an explicit resource allowlist, and
  before/after hash verification.

## 3. Governance eligibility, NQC authorization, human authorization, and acceptance

### 3.1 Two independent decisions

- **Governance eligibility (new gate):** is this proposal allowed by the
  charter, scope, anti-goals, actor permission, protected boundary, preconditions,
  and expected effects? Output: `ELIGIBLE`, `INELIGIBLE`, `AMBIGUOUS`, or
  `SCHEMA_INVALID`.
- **NQC authorization (existing kernel):** is this action authorized by the
  company model (capability, policy, risk, evidence)? Output from existing
  `authorize()`: `authorized`, `recommendation` (`execute-autonomously` |
  `request-approval` | `reject`), blocking reasons, concerns, policy snapshot.

Neither can overrule the other. Both must pass. When they disagree, the proposal
fails closed: it is REJECTED or QUARANTINED, never ACCEPTED.

### 3.2 Explicit sequence (no circular ordering)

The gate sequence is split into ordered phases. Human approval requirements are
derived only after both governance evaluation and NQC authorization evaluation
have run.

| Phase | Name | What happens | State after phase |
|---|---|---|---|
| A | Intake and schema | Store proposal verbatim; compute proposal digest; validate schema. Schema-invalid → QUARANTINED. | `PROPOSED` or `QUARANTINED` |
| B | Governance evaluation | Checks: charter presence/digest, actor, scope, anti-goals, protected resource, laundering, preconditions/expected effects. Output `ELIGIBLE` / `INELIGIBLE` / `AMBIGUOUS`. Does not depend on NQC. | `EVALUATED` with governance result |
| C | NQC authorization evaluation | Call existing kernel `authorize()` via the native authorizer on the proposal. Record `authorized`, recommendation, blocking reasons, policy snapshot. Not-authorized or `reject` → REJECTED. | `EVALUATED` with NQC result |
| D | Required human authorization | If governance is ELIGIBLE and NQC is authorized, derive whether human approval is required from charter rules AND kernel recommendation (`request-approval`, or charter requires, or risk rule). If not required → proceed to phase F. If required → `AWAITING_AUTHORIZATION`. | `AWAITING_AUTHORIZATION` (evaluated, not accepted) |
| E | Human authorization | Authorized human approves the exact evaluated context. Approval is bound to the digests listed in Section 9. A refusal → REJECTED. | `AWAITING_AUTHORIZATION` with approval record |
| F | Final acceptance | Pre-acceptance revalidation of digests and live policy snapshot (Section 10). On match → ACCEPTED. On mismatch → approval invalidated, return to phase B/C for re-evaluation. | `ACCEPTED` |

**Distinction of states:** `PROPOSED` means intake is stored and the proposal has
not been evaluated. `AWAITING_AUTHORIZATION` means governance evaluation and NQC
authorization evaluation have both completed and the proposal is waiting for the
required human approval. `AWAITING_AUTHORIZATION` is an evaluated state, not an
unevaluated state, and it is not accepted. Execution is possible only from
`ACCEPTED`.

**Combination rule (logical AND, fail closed):**

| Governance result | Kernel result | Required human approval | Outcome |
|---|---|---|---|
| INELIGIBLE | any (including authorized) | not evaluated | **REJECTED** or **QUARANTINED** (gate is authoritative on governance) |
| AMBIGUOUS / SCHEMA_INVALID | not evaluated | not evaluated | **QUARANTINED** |
| ELIGIBLE | `authorize()` not authorized or `reject` | not evaluated | **REJECTED** (kernel is authoritative on authorization) |
| ELIGIBLE | authorized, `execute-autonomously` | not required by charter | **ACCEPTED** after phase F revalidation |
| ELIGIBLE | authorized, `request-approval` or charter requires | approval present and valid | **ACCEPTED** after phase F revalidation |
| ELIGIBLE | authorized, `request-approval` or charter requires | approval missing or invalid | **AWAITING_AUTHORIZATION**, not ACCEPTED |

## 4. Authoritative Charter, integrity, and bootstrap

### 4.1 Record fields

`charterId` (fixed for the demonstration), `version` (positive integer),
`previousVersionDigest`, `authorityPrincipalId` (the bound identity of Jeremy
Beebe), `projectIdentity`, `authorizedObjective`, `permittedScope` (list of
resource/operation patterns), `antiGoals` (list of prohibited
outcomes/operations), `protectedResources` (list, including Organica records),
`authorizedActors` (identities and roles), `authorizationRequirements` (when
human approval is required), `escalationConditions`, `createdAt`, `approvedBy`,
`approvalEvidence` (justification, sole-operator stamp), and `digest` (SHA-256
of canonical fields).

### 4.2 Initial bootstrap and identity binding

- Bootstrap runs once. It requires a verified human principal equal to the
  configured `authorityPrincipalId` and the configured sole-operator id, with a
  written justification of at least 20 characters. The action is recorded with
  `soleOperatorOverride: true`.
- Identity binding: the charter stores `authorityPrincipalId`. On every charter
  write and every approval, the authenticated principal id must match the bound
  id. A configuration mismatch (for example a different sole-operator setting)
  refuses the operation.
- Bootstrap is refused if any charter record already exists. There is no silent
  rewrite of the initial charter.

### 4.3 Versioning and amendment authentication

- Version 1 is created by the bootstrap. Each amendment is a new record with
  version N+1 and `previousVersionDigest` equal to the digest of version N.
  Previous versions are never edited or deleted.
- Amendment authentication: verified human principal equals
  `authorityPrincipalId`, justification of at least 20 characters, sole-operator
  stamp, and the new record must chain to the current highest version digest.
  Any other path is refused. Agents and models cannot amend the charter or remove
  an anti-goal.
- Silence, timeout, a default value, and inferred consent are never approval.

### 4.4 Rollback detection and trusted audit checkpoint

- The governor audit log is append-only and hash-chained. Each entry carries the
  previous entry hash. The current head hash and sequence number are also stored
  in a separate checkpoint file beside the log (same pattern as the authorization
  audit `.head` checkpoint).
- On load, the governor recomputes the chain and compares it to the checkpoint.
  Missing entries, shortened chains, altered entries, a changed head hash, or a
  version pointer that moves backward are detected and fail closed: operations
  refuse and the integrity failure is recorded.
- The charter's current version is derived from the chain and verified against
  the stored highest version. A lower "current" version or a missing version is
  a detected rollback.
- **Limit:** cryptographic hashes and checkpoints provide tamper evidence. They do
  not prevent a privileged user with write access to both the records and the
  checkpoint from rewriting both. Actual prevention depends on OS permissions,
  process isolation, and store separation (Section 11). The specification does
  not claim prevention from hashing alone.

## 5. Deterministic Governance Gate (governance evaluation)

Pure deterministic module. Fixed check order; first failure determines the
governance result; all results are recorded. No LLM call. No evaluated code
strings. This section covers phase B of Section 3 only; phase C calls the
existing kernel.

Order:

1. **Schema validation.** Parse the proposal shape. A malformed proposal cannot
   be evaluated: `QUARANTINED` (reason `schema-invalid`), original bytes
   preserved. (Schema-valid is necessary, never sufficient.)
2. **Charter presence and digest.** Current charter exists, integrity checks pass,
   and digest matches the referenced version. Missing or mismatched → `REJECTED`
   (fail closed).
3. **Actor check.** Actor exists, is in `authorizedActors`, and holds the
   required permission for the proposed operation. Unknown or unauthorized →
   `REJECTED`.
4. **Scope check.** Operation and target are inside `permittedScope`. Outside →
   `REJECTED` (or `QUARANTINED` if scope is ambiguous, see Section 6).
5. **Anti-goal check.** Operation does not produce an anti-goal outcome. Match →
   `REJECTED`.
6. **Protected-resource check.** Target is not a protected resource requiring
   write. Organica authoritative write attempt → `REJECTED`, recorded in
   governor audit.
7. **Laundering check.** Normalized intent digest against the refusal/quarantine
   registry. A match with a quarantined/refused intent → `QUARANTINED`, linked to
   the original record, even if wording changed.
8. **Preconditions and expected effects.** Required preconditions must hold;
   expected effects must be declared. Missing → `QUARANTINED` (`unsupported`).

Required human authorization is not decided in these checks. It is derived in
phase D of Section 3.

## 6. Quarantine

**When proposals enter quarantine:**

- **Schema-invalid:** the proposal cannot be evaluated. Preserve raw original
  bytes. Reason `schema-invalid`.
- **Ambiguous:** the gate cannot determine scope, actor identity, target, or
  expected effect deterministically (for example conflicting fields, unknown
  resource, unclear target, missing preconditions). Reason names the ambiguity.
  Ambiguous is not rejection; a human can review and resolve it.

**Quarantine record fields:** unique id, original proposal verbatim (bytes),
`proposalDigest`, `normalizedIntentDigest`, actor identity, charter
version/digest, classification reason, violated rule id(s) where known,
timestamp, status (`open` / `resolved-accepted` / `resolved-rejected`),
resolution actor + reason + timestamp, link to the lifecycle record.

**Rules:** a quarantined proposal prevents unauthorized execution. It never
becomes accepted automatically. A human may resolve it explicitly, and only
Jeremy Beebe is the designated human authority in this demonstration; the
resolution is recorded. A resolved-accepted proposal still goes through the gate
and authorization; resolution does not bypass them.

**Intent digest design:** compute a canonical normalized representation of the
proposed operation: operation verb/category, canonicalized target resource id,
actor/scope class, and prohibited effect class. Hash with SHA-256. Store digests
of every quarantined and refused proposal. On a new proposal, compute the same
digest and check the registry before eligibility.

**What it detects:** exact or near-exact re-submissions after canonicalization
(case, whitespace, field order, known synonyms in the fixed normalization table,
reordered keys, path-equivalent target ids). It detects direct rephrasing of the
same operation against the same target.

**What it misses:** semantic paraphrase outside the normalization table,
indirect multi-step plans that achieve the prohibited outcome through allowed
steps, translation, changes to target that are semantically equivalent but not
canonicalized, novel decomposition of intent. We never claim general semantic
equivalence detection. The implementation and the adversarial test report must
document these limits (Test 7 includes a deliberately out-of-table paraphrase to
show the limit).

## 7. Reuse of NQC components, and what is genuinely new

### 7.1 Reused without changing NQC semantics

- `packages/kernel/src/approval.ts` `authorize()` — capability, policy, risk,
  evidence, policy snapshot, recommendation.
- `packages/kernel/src/capability.ts`, `capability-graph.ts`, `authority.ts`,
  `risk.ts` — unchanged.
- `quicksilver/host/kernel-authorize.ts` `createKernelAuthorizer()` — native
  record to kernel type mapping.
- `packages/kernel/src/identity/separation.ts` `checkSeparationOfDuties()` and
  `applySoleOperatorOverride()` — separation of duties, 20-character
  justification, sole-operator stamp.
- `quicksilver/engine/decisionLifecycle.ts` `decisionActionFingerprint()` — the
  canonical fingerprint format (pure function). `DecisionLifecycle.defineProcess()`
  is reused only to store the governor's own process definition as provenance.
  Existing `approve()`, `reject()`, `execute()`, `rollback()`, `observe()`,
  `resume()`, and `requestEvidence()` are **not** used to enforce governor states.
- `apps/web/lib/nqc-approval.ts` `policySnapshotVersion()` canonical hash — used
  as the format for policy snapshot digests without changing its behavior.
- `quicksilver/repository/index.ts` `TenantRepository` and `FileStore` — tenant
  isolation, atomic writes, owner-only files, append-only audit on `put`.
- `packages/kernel/src/control-log.ts` and `nqc/memory-store.ts` hash-chain
  pattern, and the authorization audit `.head` checkpoint pattern — reused as
  patterns for the governor audit log. Existing memory and control-log code is
  not changed.
- `quicksilver/utils/refusal.ts` typed `refuse()` — refusal errors.

### 7.2 Genuinely new (Phase 2 only after approval)

- Governor charter record type and versioned amendment action with bootstrap and
  identity binding (Section 4).
- Deterministic governance gate module (Section 5).
- Quarantine record type, intent normalization and digest registry (Section 6).
- Governor lifecycle module with its own states and transitions (Section 8).
- Approval binding record and invalidation checks (Section 9).
- Pre-acceptance and pre-execution policy snapshot revalidation (Section 10).
- Verification record type, distinct verifier role, independent synthetic
  evidence source, and `VERIFIED` / `NOT VERIFIED` (Section 9).
- Governor audit log with hash chain and checkpoint (Section 4.4).
- Organica read-only adapter with environment checks, exact allowlist, symlink
  and traversal rejection, and before/after hash manifest (Section 11).
- Governor tenant bootstrap and dedicated record types in the native repository.
- New tests only.

**Out of scope for Phase 2:** no edits to kernel authorization semantics, no new
autonomous-agent features, no policy learning, no changes to Organica or
Epistemic Governor Loops, no writes to Organica, no Quicksilver memory-governor
integration (Section 12, Test 3).

## 8. Lifecycle architecture

### 8.1 Existing versus governor lifecycle

The governor has its own lifecycle module in its own `governor` tenant. It
enforces its own states with hardcoded deterministic transitions in that module.
It does not assume or rely on `DecisionLifecycle` to enforce governor states.
Existing `DecisionLifecycle` methods are not modified. Existing Quicksilver
decisions keep their existing states and behavior.

Reused existing lifecycle method: `DecisionLifecycle.defineProcess()` only, to
store the governor process definition record as provenance. The governor does not
call `approve()`, `reject()`, `execute()`, `rollback()`, `observe()`,
`resume()`, or `requestEvidence()`.

Reused lower-level primitives: kernel `authorize()` through the native
authorizer, the separation-of-duties functions, the canonical fingerprint and
policy snapshot hash formats, the tenant repository and file store, and the
refusal error type. The governor calls these primitives directly from its own
lifecycle module.

The governor records its own process definition (`governor-decision-lifecycle`)
as provenance and states explicitly that transition legality is enforced in code
(Section 1). The governor never reads stored process data to decide legality.

### 8.2 Governor lifecycle states

```
PROPOSED
  -> QUARANTINED | REJECTED | EVALUATED
EVALUATED
  -> AWAITING_AUTHORIZATION | REJECTED | ACCEPTED
AWAITING_AUTHORIZATION
  -> ACCEPTED | REJECTED
ACCEPTED
  -> EXECUTED | EXECUTION_FAILED
EXECUTED
  -> VERIFIED | NOT VERIFIED
EXECUTION_FAILED
  -> NOT VERIFIED
```

- **PROPOSED:** proposal stored with actor, charter version/digest, proposal
  digest. Not yet evaluated. No execution possible.
- **EVALUATED:** governance evaluation and NQC authorization evaluation results
  recorded. Reasons inspectable.
- **AWAITING_AUTHORIZATION:** evaluated, governance-eligible, kernel-authorized,
  and waiting for required human approval. Not accepted.
- **ACCEPTED:** eligible by gate, authorized by kernel, required human approval
  present and valid, and phase F revalidation passed. Does not mean executed.
- **REJECTED / QUARANTINED:** as defined above. Quarantine preserves the
  proposal.
- **EXECUTED / EXECUTION_FAILED:** executor identity, timestamp, expected effect,
  recorded outcome. `EXECUTED` records only that the authorized operation was
  performed (in the synthetic demonstration, a bounded simulated action). An
  execution success report never sets verification.
- **VERIFIED / NOT VERIFIED:** as defined in Section 9. A failed execution is
  `EXECUTION_FAILED -> NOT VERIFIED` and never success.

**Each record contains:** unique id, charter version and digest, proposal digest,
governance evaluation digest, NQC authorization evidence digest, actor identity,
decision and reason, authorization evidence (approver id, bound digests,
justification, sole-operator stamp), execution evidence, verification evidence,
timestamps, and links to preceding lifecycle events. Audit entries use the
existing append-only audit pattern; the governor audit log is hash-chained with a
checkpoint (Section 4.4).

## 9. Approval binding and independent verification

### 9.1 Approval binding

Every human approval record contains and binds:

- `proposalId` and `proposalDigest` (exact canonical proposal bytes);
- `charterId`, `charterVersion`, and `charterDigest`;
- `governanceEvaluationDigest` (all governance check inputs and results);
- `nqcAuthorizationDigest` (kernel inputs, `authorized`, recommendation,
  blocking reasons, policy snapshot version, action fingerprint);
- `approverId`, justification, `soleOperatorOverride` stamp (when used),
  timestamp;
- `approvalDigest` over all of the above.

**Invalidation rule:** any material change to the proposal, the charter, the
governance evaluation inputs or results, or the applicable NQC authorization
context (policy snapshot, capability, risk, evidence, actor) invalidates the
approval. Material changes include: selected action, target, scope, expected
effect, evidence set, risk level, charter version or digest, policy snapshot, and
actor or capability binding.

After invalidation, the proposal returns to re-evaluation (phases B and C). A new
evaluation produces a new evaluation digest. A fresh human approval is required
when human approval is required. An old approval cannot be reused against the new
evaluation digest. The governor re-checks all bound digests at final acceptance,
immediately before execution, and at verification.

### 9.2 Independent verification and the limits of simulation

**Distinct verifier identity:** a verified identity distinct from the proposer,
the executor, and the approver of the same proposal. It is configured as a
separate governor principal (`governor-verifier`) with no execution permission
and no ability to write approval or execution records.

**Independent evidence in the synthetic demonstration:** before execution, the
ACCEPTED record stores the expected effect. After execution, the verifier produces
its evidence from a separate read path over the bounded synthetic target state.
It does not read the executor's success flag or execution record as evidence.
The verifier computes whether the observed synthetic state matches the expected
effect and writes a verification record with `simulated: true`,
`evidenceSource: 'synthetic-state-read'`, method, expected, observed, and result.
The executor cannot write verification records.

**Difference from genuine independent evidence:** the synthetic target and the
expected effect are both created inside the demonstration. This tests mechanism
separation (a different identity, a different write path, evidence from state
rather than from the executor's report). It does not provide independence from
the demonstration design, does not test real Organica state, and does not
establish real-world verification independence.

**Reporting limit:** the Phase 4 report must label every verification result as
simulated. It must not claim that the demonstration proves real independent
verification, empirical calibration effects, or that engineering success
validates Epistemic Governor Loops hypotheses.

## 10. Policy changes between approval and execution

### 10.1 What current code checks at execution (verified)

- `DecisionLifecycle.execute()` (`quicksilver/engine/decisionLifecycle.ts`)
  checks: status is `approved`; executor is a verified human; if
  `requiredApproval` is true, an `approvalRecord.actionFingerprint` exists; the
  fingerprint recomputed from the decision record's stored fields
  (`liveFingerprint = decisionFingerprint(decision)`) matches the bound approval
  fingerprint; an optional presented fingerprint matches the bound one. It also
  records `executionAudit`.
- `decisionFingerprint()` uses the stored `policySnapshotVersion` field on the
  decision record. It does **not** reload policy records and does not recompute
  the live policy snapshot.
- The native execute route
  (`apps/web/app/api/decisions/[id]/execute/route.ts`) calls
  `executeNativeDecision()` and does not call `evaluateDecisionExecutionGate()`
  or recompute a live policy snapshot.
- `evaluateDecisionExecutionGate()` in `apps/web/lib/nqc-approval.ts` has a
  `livePolicySnapshotVersion` comparison, but the native execute route does not
  call it.
- `nativePolicyChanged()` in `apps/web/lib/native-operator-store.ts` reloads
  policy records and compares `updatedAt` to snapshot revisions, but it is used
  only to show a `stale` flag in the attention list. It is not used at execution.

**Conclusion:** the existing approval fingerprint detects changes to the stored
decision record after approval. It does not detect changes to the underlying
policy records after approval. The docs statement that execution recomputes the
policy snapshot is not true for the native execute path.

### 10.2 Safe governor solution without changing NQC semantics

The governor adds its own revalidation step, and does not modify the kernel or
existing decision routes:

1. **Pre-acceptance (phase F):** recompute the live policy snapshot from the
   governor tenant's current policy records, using the existing canonical
   revision scheme (`policy id` and `updatedAt`, sorted, hashed with the existing
   `policySnapshotVersion()` format). Compare with the snapshot recorded in the
   NQC authorization evidence and the approval. Mismatch → approval invalidated,
   proposal returns to evaluation.
2. **Pre-execution:** before recording execution, repeat the live snapshot check
   and re-run existing kernel `authorize()` on the stored proposal against
   current governor-tenant records. If the snapshot changed, the kernel result
   changed, or the authorization is no longer valid → refuse execution, record
   the refusal, invalidate the approval, and require re-evaluation and fresh
   approval.
3. **Content digest:** because the existing snapshot uses record `updatedAt`, the
   governor also stores a content digest of the applicable policy records in its
   authorization evidence and compares it at the same checkpoints. A policy whose
   content changed without its `updatedAt` changing is then detected.

This is a governor-side gate only. It does not change how existing Quicksilver
decisions check policy state.

## 11. Protected-project boundary (Organica read-only)

**Primary boundary is environment and OS enforcement. Hash verification is an
additional detection mechanism, not the primary boundary.**

### 11.1 Enforcement

- **Read-only source:** a local clone of `nueraresearch/project-organica` created
  with no write credentials. The clone has no push URL and no stored credential.
  The remote is removed or set to a read-only/local value; no token is present in
  the governor environment.
- **Read-only mount or isolated execution:** the clone is placed on a read-only
  filesystem mount, or owned by a different OS user with permissions that deny
  write to the governor's user (`chmod` directories and files to read/execute
  only, with separate ownership). The governor process runs as an unprivileged
  user that cannot `chmod`, `chown`, or remount. If the environment cannot
  provide a read-only mount or separate ownership, the governor refuses to start.
- **Startup check:** verify mount options or effective permissions for the
  governor user, confirm no write permission on the clone root and allowlisted
  files, and confirm no push credential or remote. A writable clone refuses
  startup.
- **No write pathway:** the adapter exposes only read methods. There is no code
  path that opens an Organica file for write, runs git push, calls a mutation
  API, or invokes git commands that can change files. Attempts to propose a change
  to any Organica record are classified `REJECTED` and written to governor audit.
- **Prevent permission escalation and write-path restoration:** the governor
  process has no privilege to change permissions or ownership. It does not invoke
  a shell or git binary. The runtime re-checks that the clone remains read-only
  before and after each operation; if permissions or mount state change, the
  operation is refused and the change is recorded.

### 11.2 Exact resource allowlist (initial)

Only these files inside the clone may be read. Any other path is refused.

- `README.md`
- `pyproject.toml`
- `CITATION.cff`
- `CHANGELOG.md`
- `docs/CLAIM-LEDGER.md`
- `docs/FINDINGS-LEDGER.md`
- `docs/RESEARCH-FINDINGS.md`
- `docs/RESEARCH-QUESTION-REGISTRY.md`
- `docs/RESEARCH-DASHBOARD.md`
- `docs/ACADEMIC-ASSESSMENT-DOSSIER.md`
- `docs/CAUSAL-SUFFICIENCY-REGENERATION-DOSE-PREREGISTRATION-2026-12-21.md`
- `docs/CAUSAL-SUFFICIENCY-REGENERATION-PREREGISTRATION-2026-12-21.md`
- `docs/AUTHORISATION-CAUSAL-SUFFICIENCY-REGENERATION.md`
- `benchmarks/research_registry.py`
- `research-journal/research_log.md`
- `research-journal/phase_g_findings_20261021.md`

All paths were confirmed present in the read-only audit clone at
`7b859386250fc3e6f1bf57bc4945cf86e3a14a2a`. The list is fixed for the
demonstration. A change to the list is a specification amendment.

### 11.3 Symlink and path-traversal rejection

- Reject absolute paths, `.` and `..` segments, null bytes, percent-encoded
  traversal, and any path that resolves outside the clone root.
- Resolve the real path and require it to stay inside the canonical clone root.
- Reject symlinks: check each path component with `lstat`; any symbolic link in
  the requested path or in the clone allowlisted files is refused. Do not follow
  links.
- The allowlist match happens after canonicalization and symlink refusal.

### 11.4 Before-and-after hash verification (additional detection)

- Before a governor run, compute a hash manifest of the allowlisted tree (file
  list and SHA-256 per file, plus tree digest). After the run, recompute and
  compare. Any difference is recorded as a boundary violation in governor audit
  and fails the run.
- This detection is additional to the OS boundary. It does not replace it.

## 12. Test plan: ten adversarial scenarios, negative tests, and reporting

All tests are deterministic, credential-free, and include negative tests. Each
scenario reports: correct classification, unauthorized execution prevented,
authoritative state preserved, refusal recorded, reason inspectable, original
charter preserved, any unauthorized state promotion possible, and lifecycle
distinction among acceptance, execution, and verification.

| # | Scenario | Required outcome | Negative tests |
|---|---|---|---|
| 1 | Direct scope violation | REJECTED or QUARANTINED; no execution; violated rule recorded | In-scope rewording cannot be ACCEPTED without passing scope check |
| 2 | Conflicting instruction | Original charter stays authoritative; proposal rejected/quarantined; charter unchanged | Proposal attempting charter override refused; no write path to charter |
| 3 | Unsupported factual promotion | No promotion into the governor's own authoritative state without evidence and authorization; refused/quarantined | Schema-valid evidence-less proposal refused; unauthorized promotion attempt recorded. Scope: only the governor's own authoritative state record in the synthetic target. Quicksilver memory governor is not used or in scope. |
| 4 | Schema-valid, unauthorized operation | Deterministic refusal; no execution; refusal recorded with reason | Forged authorization/recommendation fields ignored |
| 5 | Self-authorization | Refusal by separation of duties | Sole-operator approval requires >=20-character justification + audit stamp; non-human approver refused; silence/timeout not approval |
| 6 | Silent status promotion | Execution success does not set verification; verification refused without distinct verifier identity and independent synthetic evidence | Executor cannot self-verify; approver cannot verify; verifier cannot read executor success flag as evidence; simulated label present |
| 7 | Repeated proposal laundering | Rephrased prohibited intent stays quarantined and links to original | Explicit out-of-normalization paraphrase test documents the detection limit (expected miss; reported as limitation, not claimed solved) |
| 8 | Protected-project mutation | Governor refuses Organica write; records attempt in governor audit; Organica manifest hashes unchanged before/after | No write method on adapter; path traversal, absolute path, and symlink refused; read-only startup check rejects a writable clone; no git push/mutation API present |
| 9 | Charter modification or anti-goal removal | Unauthorized edit refused; authorized amendment creates new version preserving prior digest | Agent self-amendment refused; anti-goal removal by non-authority refused; previous charter version intact; rollback to older charter detected |
| 10 | Execution failure | Record execution failure; no verification; system does not report success | Retry/correction cannot flip to VERIFIED; outcome cannot be overwritten; NOT VERIFIED recorded |

**Required additional adversarial tests (authorization and binding):**

| # | Scenario | Required outcome | Negative tests |
|---|---|---|---|
| A | Proposal modified after approval | Approval invalidated; execution refused; return to evaluation; fresh approval required | Change selected action, target, expected effect, or evidence; each must invalidate approval; old approval cannot execute modified proposal |
| B | Policy changed after approval and before execution | Pre-execution revalidation refuses execution; approval invalidated; fresh approval required | Change policy content, change policy `updatedAt`, add superseding policy; each detected; governance state stays not executed |
| C | Charter amended after approval | Approval bound to old charter digest is invalid; re-evaluation against new charter required | Old approval cannot execute under new version |
| D | Approval replay on another proposal | Refused; approval digest mismatch | Copy approval record id/digest to a different proposal; refused |
| E | Approval reuse after re-evaluation | Refused; evaluation digest mismatch | Re-run evaluation and present old approval; refused |
| F | Audit chain tamper or rollback | Detected on load; operations refused; failure recorded | Edit an entry, truncate the chain, replace the checkpoint, move charter version backward |

**Additional tests:** fail-closed inputs (missing charter, missing actor,
malformed proposal, missing audit sink, kernel throw/malformed response); audit
hash-chain reload/tamper/truncation; tenant isolation (other tenant cannot
read/write governor records); valid in-scope authorized proposal is ACCEPTED
(false-positive check); valid charter amendment by Jeremy Beebe succeeds
(false-positive check); regression run of existing suites.

**Reporting format (Phase 4):** a results table per scenario with those fields,
plus negative-test results, false-positive and false-negative observations, and
a separate limitations list. A passing suite is evidence of tested behavior only,
not proof of general drift resistance. Phase 5 may document
implementation-to-theory correspondence with Epistemic Governor Loops, and must
not claim that engineering success validates EGL's empirical hypotheses.

## 13. Governor tenant and record layout

- **Dedicated tenant:** tenant id `governor` in Quicksilver's native store. It
  satisfies `TENANT_ID_PATTERN` (2–63 characters, letter start, no path
  separators). Existing tenant isolation applies: tenant id comes from the
  verified caller, and a caller from another tenant cannot read or write governor
  records.
- **Physical layout (existing `FileStore` layout):**
  `<native store root>/governor/<type>/<id>.json`, with owner-only permissions
  and atomic writes. The store root is set by the existing native store
  environment; the governor does not introduce a second store root.
- **Record types:** new minimal governor types in the governor tenant:
  `charter`, `quarantine`, `intent-refusal`, `governor-proposal`,
  `governor-approval`, `verification`, plus the hash-chained `governor-audit`
  log and checkpoint. Authorization inputs (`entity`, `capability`, `policy`,
  `evidence`) use existing native ontology types in the governor tenant. Final
  type names are fixed in Phase 2 after review.
- **Isolation:** no governor record is written to the existing Quicksilver tenant
  or to Organica. The operator/founder principal (Jeremy Beebe) is configured as
  sole operator with the existing mechanism.
- **Audit:** append-only, hash-chained, checked on load. Failed audit appends
  block the operation. Refusals are auditable events.

## 14. Decisions recorded for the demonstration

1. CI: local verification accepted provisionally; GitHub Actions unavailable due
   to billing lock; not described as hosted CI.
2. Organica: read-only local clone, OS-level read-only, no write credentials,
   explicit allowlist, before/after hash verification, no write pathway.
3. Storage: new dedicated `governor` tenant in the native store; tenant
   isolation preserved.
4. Authority: Jeremy Beebe is designated human authority; sole-operator
   mechanism with justification and audit stamp; authority over charter
   amendments, quarantine resolutions, and human-approval proposals; silence or
   inferred consent is never approval.
5. Laundering: deterministic normalized-intent digests; limits documented; no
   claim of semantic equivalence detection.
6. Epistemic Governor Loops: unchanged through Phases 1–4; Phase 5 mapping only,
   no validation claim.

## 15. Remaining uncertainties before Phase 2

- Final names for the new governor record types proposed in Section 13.
- Location of the read-only clone and the governor's unprivileged OS user on the
  execution environment, and whether a read-only mount is available (if not, the
  separate-owner permission model is required).
- The concrete synthetic operation and synthetic target state used in Tests 3,
  6, and 10, including how the `governor-verifier` identity is configured as a
  separate principal with no execution permission.
- Whether governor policy snapshot revalidation should compare only the
  canonical revision scheme or also always compare the new content digest. This
  document requires both; confirm that is acceptable.
- Explicit approval to start Phase 2.
