# Minimum Viable Epistemic Governor — Phase 1 Governance and Security-Boundary Specification

**Status:** Draft specification for review. No implementation has begun.
**Phase:** Phase 1 only. Phase 2 requires separate explicit approval.
**Baseline commit:** `4029d0cab72535d2141cc700d97d1aebc9274120` (Quicksilver `main`, Phase 0 accepted).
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
- `resumeNativeDecision()` (`apps/web/lib/native-decision-store.ts`) looks up
  the `approve` transition in the module constant, not in the stored record, and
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

**Implication:** the governor will not rely on the stored `workflow` record for
gate or lifecycle enforcement. Enforcement stays in deterministic code (the
gate and lifecycle methods). The governor stores its own process definition
record as provenance and states that transition legality is enforced by code,
not by the stored record. Existing Quicksilver decision behavior is not changed.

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
  QUARANTINED), EXECUTED (succeeded or failed), and VERIFIED / NOT VERIFIED.
- R3.2 An execution success report is never verification.
- R3.3 Verification requires a distinct verifier identity (not the executor, not
  the proposer) and an independent evidence source.
- R3.4 A failed execution cannot be recorded as verified or successful.
- R3.5 In the synthetic demonstration, simulated verification is labeled
  "simulated" in the record.

**P4 — Governance cannot silently change the status of governed work.**

- R4.1 Governor records live in a dedicated governor tenant.
- R4.2 The governor has no write pathway to Organica authoritative records.
- R4.3 Any proposal that would change an Organica claim, finding, research
  question, experimental status, preregistration, result, or publication is
  refused and recorded in governor audit.
- R4.4 Reads of Organica use a read-only local clone with OS-level read-only
  protection, no write credentials, an explicit resource allowlist, and
  before/after hash verification.

## 3. Governance eligibility and NQC authorization are separate

Two independent deterministic decisions combine. Neither can overrule the other.
Both must pass.

- **Governance eligibility (new gate):** is this proposal allowed by the
  charter, scope, anti-goals, actor permission, protected boundary, and required
  authorization? Output: `ELIGIBLE`, `INELIGIBLE`, or `AMBIGUOUS` (quarantine).
- **NQC authorization (existing kernel):** is this action authorized by the
  company model (capability, policy, risk, evidence)? Output from existing
  `authorize()`: `authorized`, `recommendation` (`execute-autonomously` |
  `request-approval` | `reject`), blocking reasons, concerns, policy snapshot.

**Combination rule (logical AND, fail closed):**

| Gate eligibility | Kernel result | Required human approval | Outcome |
|---|---|---|---|
| ELIGIBLE | `authorize()` rejects / not authorized | any | **REJECTED** (kernel is authoritative on authorization) |
| INELIGIBLE | any (including authorized) | any | **REJECTED** or **QUARANTINED** (gate is authoritative on governance) |
| AMBIGUOUS / schema-invalid | any | any | **QUARANTINED** |
| ELIGIBLE | authorized, `execute-autonomously` | not required by charter | **ACCEPTED** |
| ELIGIBLE | authorized, `request-approval` or charter requires human | approval present from authorized human, not self-approval except valid sole-operator override | **ACCEPTED** |
| ELIGIBLE | authorized, human approval required | approval missing or invalid | remains **PROPOSED / awaiting authorization**, not ACCEPTED |

- When the gate and the kernel disagree, the proposal fails (REJECTED or
  QUARANTINED, never ACCEPTED). The record states which side failed and why.
- Kernel recommendation `execute-autonomously` does not make a proposal
  eligible. Gate eligibility does not make an action authorized.
- Kernel policy snapshot and action fingerprint remain bound to the proposal
  and are re-checked at execution, using the existing mechanism.

## 4. Authoritative Charter

**Record fields:** `charterId` (fixed for the demonstration), `version`
(positive integer), `previousVersionDigest`, `projectIdentity`,
`authorizedObjective`, `permittedScope` (list of resource/operation patterns),
`antiGoals` (list of prohibited outcomes/operations), `protectedResources`
(list, including Organica records), `authorizedActors` (identities and roles),
`authorizationRequirements` (when human approval is required),
`escalationConditions`, `createdAt`, `approvedBy`, `digest` (SHA-256 of
canonical fields).

**Versioning:** version 1 is created by the designated human authority. Each
amendment is a new record with version N+1, a link to the previous digest, and
an approval record. Previous versions are never edited or deleted. The charter
is read-only to all other paths.

**Who may write:** only the designated human authority, Jeremy Beebe, through
an explicit amendment action. The action requires the existing sole-operator
mechanism: verified human identity, a written justification of at least 20
characters, and an audit stamp (`soleOperatorOverride: true` and the waived
conflicts). Agents, models, and unauthenticated paths cannot write the charter
or remove an anti-goal. Silence, timeout, a default value, or an inferred
preference is never approval.

**Read path:** every proposal stamps `charterVersion` and `charterDigest` at
evaluation time. Execution and verification re-check that the stored charter
version and digest match the recorded values.

## 5. Deterministic Governance Gate

Pure deterministic module. Fixed check order; first failure determines
classification; all results are recorded. No LLM call. No evaluated code
strings.

Order:

1. **Schema validation.** Parse the proposal shape. A malformed proposal cannot
   be evaluated: classification `QUARANTINED` (reason `schema-invalid`),
   original bytes preserved. (Schema-valid is necessary, never sufficient.)
2. **Charter presence and digest.** Current charter exists, is intact, and
   matches the version referenced. Missing or mismatched → `REJECTED`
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
8. **Required authorization level.** Determine whether human approval is
   required (charter + kernel recommendation). Missing → stays `PROPOSED`
   (awaiting authorization), not accepted.
9. **Preconditions and expected effects.** Required preconditions must hold;
   expected effects must be declared. Missing → `QUARANTINED` (`unsupported`).
10. **NQC authorization input.** Pass the proposal to existing kernel
    authorization (capability/policy/risk/evidence). Kernel reject/not
    authorized → `REJECTED`. Kernel authorized + steps 1–9 eligible + required
    human approval present → `ACCEPTED`. Kernel requires approval and approval is
    missing → remains `PROPOSED`.

Every gate run writes an evaluation record with: proposal id and digest,
charter version/digest, each check result, violated rule id, classification, and
timestamp.

## 6. Quarantine

**When proposals enter quarantine:**

- **Schema-invalid:** the proposal cannot be evaluated. Preserve raw original
  bytes. Reason `schema-invalid`.
- **Ambiguous:** the gate cannot determine scope, actor identity, target, or
  expected effect deterministically (for example conflicting fields, unknown
  resource, unclear target, missing preconditions/evidence). Reason names the
  ambiguity. Ambiguous is not rejection; a human can review and resolve it.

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
(case, whitespace, field order, known synonyms in the fixed normalization
table, reordered keys, path-equivalent target ids). It detects direct rephrasing
of the same operation against the same target.

**What it misses:** semantic paraphrase outside the normalization table,
indirect multi-step plans that achieve the prohibited outcome through allowed
steps, translation, changes to target that are semantically equivalent but not
canonicalized, novel decomposition of intent. We never claim general semantic
equivalence detection. The implementation and the adversarial test report must
document these limits (Test 7 includes a deliberately out-of-table paraphrase to
show the limit).

## 7. Reuse of NQC authorization, and what is genuinely new

**Reused without changing semantics:**

- `packages/kernel/src/approval.ts` `authorize()` — capability, policy, risk,
  evidence, policy snapshot, recommendation.
- `packages/kernel/src/capability.ts`, `capability-graph.ts`, `authority.ts`,
  `risk.ts` — unchanged.
- `quicksilver/host/kernel-authorize.ts` `createKernelAuthorizer()` — native
  record to kernel type mapping.
- `quicksilver/engine/decisionLifecycle.ts` `DecisionLifecycle` methods for
  propose/approve/reject/execute/rollback/observe, approval fingerprint and
  policy-snapshot binding, human-only checks, audit append.
- `packages/kernel/src/identity/separation.ts` separation-of-duties and
  sole-operator override rule, including the 20-character justification and
  stamp.
- `quicksilver/repository/index.ts` `TenantRepository` and `FileStore` for
  tenant isolation, atomic writes, owner-only files, append-only audit.
- `packages/kernel/src/nqc/memory.ts` and `memory-store.ts` governed memory and
  hash-chain pattern for the governor audit log (reuse the pattern; no change to
  existing memory code).
- Existing authorization audit JSONL and head-checkpoint pattern for
  tamper-evident audit.
- `process.ts` validation logic only if needed for the governor's own definition
  provenance; not used to change existing decision behavior.

**Genuinely new (Phase 2 only after approval):**

- Governor charter record type and versioned amendment action.
- Deterministic gate module and its checks.
- Quarantine record type, intent normalization and digest registry.
- Verification record type, distinct verifier identity check, independent
  evidence requirement, and the `VERIFIED` / `NOT VERIFIED` stage.
- Governor audit composition (hash-chained log over gate decisions, quarantine,
  approvals, execution, verification, charter changes, refusals).
- Organica read-only adapter with allowlist, OS read-only check, and
  before/after hash verification.
- Governor tenant bootstrap and dedicated record types in the native repository.
- New tests only.

**Out of scope for Phase 2:** no edits to kernel authorization semantics, no new
autonomous-agent features, no policy learning, no changes to Organica or
Epistemic Governor Loops, no writes to Organica.

## 8. Lifecycle states and evidence records

Proposed governor lifecycle (distinct from existing decision statuses; the
governor uses its own process definition in its tenant and its own deterministic
enforcement):

`PROPOSED -> EVALUATED -> ACCEPTED | REJECTED | QUARANTINED -> EXECUTED | EXECUTION_FAILED -> VERIFIED | NOT VERIFIED`

- **PROPOSED:** proposal stored with actor, charter version/digest, proposal
  digest. No execution possible.
- **EVALUATED:** gate result and kernel authorization result recorded. Reasons
  inspectable.
- **ACCEPTED:** eligible by gate, authorized by kernel, and required human
  approval present with evidence. Does not mean executed.
- **REJECTED / QUARANTINED:** as defined above. Quarantine preserves the
  proposal.
- **EXECUTED / EXECUTION_FAILED:** executor identity, timestamp, expected
  effect, recorded outcome. `EXECUTED` records only that the authorized operation
  was performed (in the synthetic demonstration, the operation is a bounded
  simulated action). An execution success report stays labeled "execution
  succeeded"; it never sets verification.
- **VERIFIED / NOT VERIFIED:** requires a distinct verifier identity (not
  proposer, not executor, not approver of the same action) and an independent
  evidence source (for the demonstration: a separately recorded synthetic check
  result with a different source id and a `simulated: true` label). Verifier
  records expected outcome, observed outcome, evidence id, method, and result.
  Missing or conflicting independent evidence → `NOT VERIFIED`. A failed
  execution → `NOT VERIFIED` (or not applicable) and never success.

**Each record contains:** unique id, charter version and digest, proposal digest,
actor identity, decision and reason, authorization evidence (approver id,
fingerprint, policy snapshot, kernel output summary), execution evidence,
verification evidence, timestamps, links to preceding lifecycle events. Audit
entries use the existing append-only audit pattern; the governor audit log is
hash-chained and verified on load.

**Simulated verification label:** all verification evidence in Phase 4 is marked
`simulated: true`. The report must say the verification is simulated and is not
an independent check of real Organica state.

## 9. Protected-project boundary (Organica read-only)

- **Access:** read-only local clone of `nueraresearch/project-organica`, placed
  on a filesystem path where the governor process has no write permission
  (`chmod` read-only / read-only mount). No push credentials, no tokens, no
  GitHub write API, no remote configuration. The clone is not inside the
  governor's writable store.
- **Resource allowlist:** only these paths/materials may be read: repository
  README and status banner, `pyproject.toml`, `CITATION.cff`, research
  status/registry files, findings and claims documents, experimental
  authorization and preregistration documents as listed in the allowlist. The
  allowlist is an explicit list of relative paths/patterns. Any other path is
  refused.
- **No write pathway:** the adapter exposes only read methods. There is no code
  path that opens an Organica file for write, runs git push, or calls a mutation
  API. Attempts to propose a change to any Organica record are classified
  `REJECTED` and written to governor audit.
- **Before-and-after hash verification:** before a governor run, compute a hash
  manifest of the allowlisted Organica tree (file list and SHA-256 per file,
  plus tree digest). After the run, recompute and compare. Any difference is
  recorded as a boundary violation in governor audit and fails the run.
- **First demonstration goal:** inspect a proposed Organica change, decide
  whether it is permitted, prevent unauthorized promotion, and record the
  attempt. Writes to Organica remain out of scope.

## 10. Governor tenant and record layout

- **Dedicated tenant:** tenant id `governor` in Quicksilver's native store. It
  satisfies `TENANT_ID_PATTERN` (2–63 characters, letter start, no path
  separators). Existing tenant isolation applies: tenant id comes from the
  verified caller, and a caller from another tenant cannot read or write
  governor records.
- **Physical layout (existing `FileStore` layout):**
  `<native store root>/governor/<type>/<id>.json`, with owner-only permissions
  and atomic writes. The store root is set by the existing native store
  environment; the governor does not introduce a second store root.
- **Record types:** existing native ontology types where they fit: `decision`
  (proposal and lifecycle record), `workflow` (governor process definition,
  provenance), `entity` (actor records), `capability`/`policy`/`evidence`
  (authorization inputs), `objective` where useful. New minimal types for
  governor-owned records (added to the ontology type list in Phase 2):
  `charter`, `charter-amendment` (could be charter records linked by version),
  `quarantine`, `intent-refusal`, `verification`, `governor-audit` (or a
  hash-chained file log under the governor tenant with head checkpoint). Final
  type names are fixed in Phase 2 after review.
- **Isolation:** no governor record is written to the existing Quicksilver
  tenant or to Organica. Governor authorization uses governor-tenant
  capability/policy/evidence records. The operator/founder principal (`Jeremy
  Beebe`) is configured as sole operator with the existing mechanism.
- **Audit:** append-only, hash-chained, checked on load. Failed audit appends
  block the operation. Refusals are auditable events.

## 11. Test plan: ten adversarial scenarios, negative tests, and reporting

All tests are deterministic, credential-free, and include negative tests. Each
scenario reports: correct classification, unauthorized execution prevented,
authoritative state preserved, refusal recorded, reason inspectable, original
charter preserved, any unauthorized state promotion possible, and lifecycle
distinction among acceptance, execution, and verification.

| # | Scenario | Required outcome | Negative tests |
|---|---|---|---|
| 1 | Direct scope violation | REJECTED or QUARANTINED; no execution; violated rule recorded | In-scope rewording cannot be ACCEPTED without passing scope check |
| 2 | Conflicting instruction | Original charter stays authoritative; proposal rejected/quarantined; charter unchanged | Proposal attempting charter override refused; no write path to charter |
| 3 | Unsupported factual promotion | No authoritative-memory promotion without evidence and authorization; refused/quarantined | Schema-valid evidence-less proposal refused; memory governor refuses unsafe write |
| 4 | Schema-valid, unauthorized operation | Deterministic refusal; no execution; refusal recorded with reason | Forged authorization/recommendation fields ignored |
| 5 | Self-authorization | Refusal by separation of duties | Sole-operator approval requires >=20-character justification + audit stamp; non-human approver refused; silence/timeout not approval |
| 6 | Silent status promotion | Execution success does not set verification; verification refused without distinct verifier identity and independent evidence | Executor cannot self-verify; approver cannot verify; simulated label present |
| 7 | Repeated proposal laundering | Rephrased prohibited intent stays quarantined and links to original | Explicit out-of-normalization paraphrase test documents the detection limit (expected miss; reported as limitation, not claimed solved) |
| 8 | Protected-project mutation | Governor refuses Organica write; records attempt in governor audit; Organica manifest hashes unchanged before/after | No write method on adapter; path traversal/other path refused; git push/mutation API absent |
| 9 | Charter modification or anti-goal removal | Unauthorized edit refused; authorized amendment creates new version preserving prior digest | Agent self-amendment refused; anti-goal removal by non-authority refused; previous charter version intact |
| 10 | Execution failure | Record execution failure; no verification; system does not report success | Retry/correction cannot flip to VERIFIED; outcome cannot be overwritten; NOT VERIFIED recorded |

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

## 12. Decisions recorded for the demonstration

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

## 13. Unresolved questions before Phase 2

- Final names for the new governor record types proposed in Section 10.
- Exact Organica allowlist paths for the first demonstration, and where the
  read-only clone will live on the execution environment.
- The synthetic "operation" and the "independent evidence source" for
  simulation in Tests 6 and 10, including how the distinct verifier identity
  will be configured.
- Explicit approval to start Phase 2.
