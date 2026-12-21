# Native store migrations

The five journal stores, plus the decision, entity, operator and shadow domains
that replaced their Sanity slices, what each writes, and how a replay is
supposed to behave. `apps/web/lib/native-store-migrations.test.ts`
checks this table against the real files; it is registered in `npm run
seed:test`, so `npm run verify` runs it.

| Store | Module | Configure with | Journal | Record kinds | Replay rule |
|---|---|---|---|---|---|
| Workflow publications | `apps/web/lib/workflow-publication-store.ts` | `QUICKSILVER_WORKFLOW_PUBLICATION_STORE_PATH`, else `QUICKSILVER_DATA_DIR` | one JSONL file, rewritten whole through a sibling temp file and a rename | `automationWorkflow`, `workflowPublicationHead`, `workflowPublicationAudit`, `workflowExecution` | id-keyed: re-recording a run leaves one row, re-publishing a published version is a 409, no record is written by a refused call |
| Agent catalog | `apps/web/lib/agent-catalog-store.ts` | `QUICKSILVER_AGENT_CATALOG_STORE_PATH`, else `QUICKSILVER_DATA_DIR` | one JSONL file, rewritten whole on commit | `agentDefinition`, `agentPublicationHead`, `agentPublicationAudit` | `_rev`-keyed and immutable per version: a second publication of the same version is a 409 and adds nothing |
| Evaluations | `apps/web/lib/evaluation-store.ts` | `QUICKSILVER_EVALUATION_STORE_PATH`, else `QUICKSILVER_DATA_DIR` | append-only JSONL | `evaluationRecord` | append-only: a repeated write is a second record with its own id, by design |
| Trace spans | `apps/web/lib/telemetry-store.ts` | `QUICKSILVER_TRACE_SPAN_PATH`, else `QUICKSILVER_DATA_DIR` | append-only JSONL, the same file and shape the host reads | `telemetryTraceSpan` | append-only: a repeated span is a second record, by design |
| OIDC sessions | `apps/web/lib/oidc-session-store.ts` | `QUICKSILVER_OIDC_SESSION_STORE_PATH`, else `QUICKSILVER_DATA_DIR` | append-only JSONL of markers | `login`, `login-consumed`, `session`, `session-revoked` | a duplicate login transaction is refused and a consumed one cannot be replayed |

## Decision domain

The decision domain is not a JSONL journal: it is the tenant repository the
native host also serves, one file per record, under
`<QUICKSILVER_NATIVE_DECISION_STORE_DIR>/<tenant>/<type>/<id>.json`.

| Record | Type directory | Holds | Replay rule |
|---|---|---|---|
| Decision | `decision/` | question, selected action, policy checks, `policySnapshotVersion` and `policySnapshot.revisions`, process id/name/version, status, approval record, execution audit, appended audit entries, `rollbackOf` on a rollback | a second approval or execution from a stale state is refused by the kernel and the fingerprint; a refused transition writes nothing |
| Process definition | `workflow/process-decision-lifecycle.json` | `kind: decision-process`, version, states and transitions | writing the same id and version again is a no-op; a new version is a new record |
| Policy, capability, entity, evidence, metric | `policy/`, `capability/`, `entity/`, `evidence/`, `metric/` | the tenant records the lifecycle resolves against | ordinary record writes; a malformed relation is refused before anything is stored |

No decision-domain module imports the Sanity client or carries a GROQ query:
`apps/web/app/api/plan/route.ts`, the four decision routes, `native-decision-store.ts`,
`native-plan.ts`, `nqc-approval.ts` and `decision-audit.ts` are checked for those
strings by `native-plan.test.ts` and `clean-install-surfaces.test.ts`, and
`sanity-boundary.test.ts` fails if any of them is added back to the allowlist.

## Entity domain

| Record | Type directory | Holds | Replay rule |
|---|---|---|---|
| Entity | `entity/` | `name`, `kind`, capabilities, departments, `reportsTo`, permissions, constraints, availability, risk and cost profiles, and an append-only `audit` of `entity-created` / `entity-updated` with the acting principal | the id is the key: an omitted create id gets a fresh native `entity-<uuid>`, a second create is a 409 and leaves the file unchanged, an update rewrites one record and appends one audit entry |
| Capability, department, policy | `capability/`, `department/`, `policy/` | the names and relations the directory resolves for a row and the planner resolves for an actor | ordinary record writes; a malformed or dangling relation is refused before anything is stored |

The store root is `QUICKSILVER_NATIVE_ENTITY_STORE_DIR`, else `QUICKSILVER_NATIVE_DECISION_STORE_DIR`, else `QUICKSILVER_NATIVE_DATA_DIR`. Decisions and entities share one tenant root on purpose: a decision references an entity the directory must see. The reader is `apps/web/lib/native-entity-store.ts` over `quicksilver/engine/entityDirectory.ts`.

No entity module imports the Sanity client or carries a GROQ query. `company-reads.ts` refuses any legacy Sanity read, entity, decision or operator selector with `sanity-read-retired`, and `assertNativeEntitySelection` fails closed on a legacy entity/decision/read/operator selection before the host or web store opens. `company-data.test.ts` fails if the route, the store, the engine or the page grows a Sanity import, a `client.fetch`, a `*[_type` query or a `sanity` source label back. The host serves entities sorted by name then id, like the directory, and the web host path applies the same sort and 500-row cap.

## Operator domain

The operator read models are not journals: they are the C1 store catalog in
`quicksilver/cms`, one `snapshot.json` per configured root, with one table per
record kind and a `tenant_id` on every row.

| Record | Table | Holds | Replay rule |
|---|---|---|---|
| Commitment | `qs_commitments` | title, direction (`i-owe` / `they-owe`), status, `dueAt`, `checkBackAt`, counterparty, linked decision | the id is the key; a create with an existing id is refused and the snapshot is unchanged |
| Scheduled item | `qs_scheduled_items` | title, kind, `startsAt` / `endsAt`, `allDay`, recurrence, links, notes, status | created through `createNativeScheduledItem` with the caller's id, so a retry keeps one row |
| Review | `qs_reviews` | cadence, period, summary, highlights, metrics, decisions and commitments, `generatedAt` / `generatedBy` | created through `createNativeReview`; a stored review wins over the live preview |
| Metric, experiment | `qs_metrics`, `qs_experiment_records` | the dashboard's operating numbers | ordinary writes; the dashboard reads the newest first |

The read models are derived in code, not in a query language: the queue buckets (`operator-queue.ts`), calendar range, kind and status filtering and start order (`@quicksilver/operator`), review assembly, dashboard tallies (`business-dashboard.ts`) and the inbox attention list (`attention.ts`) all take native rows. Tenant identity comes from the call, never from a row or a request body.

`QUICKSILVER_NATIVE_OPERATOR_STORE_DIR` sets the root, else `QUICKSILVER_NATIVE_DATA_DIR`, else `QUICKSILVER_DATA_DIR`. No operator module imports the Sanity client; `operator-reads.ts` refuses any legacy Sanity selector with `sanity-read-retired`, and `openNativeOperatorStore` and `openNativeDecisionDomain` fail closed before opening. `native-operator-reads.test.ts` and `native-dashboard-inbox-http.test.ts` check the six routes, the four pages, the libraries and the boundary ledger for Sanity imports, GROQ queries, source refusal and tenant isolation. Review inputs use the pending queue decisions (newest 50); dashboard totals count every tenant decision while keeping the 50-row page, newest 8 metrics/experiments, and the 60-item attention cap in both host and in-process reads.

## Rehearsal stores

`npm run native:rehearsal -- --root <dir>` audits 20 stores on a clean root and
prints, for each one, the source count, the rehearsal count and a SHA-256 digest
of the business content on both sides, marked `=` or `!=`:

- the nine ontology domains written by the seed (organization, capabilities,
  policies, entities, departments, objectives, workflows, evidence, decisions);
- four derived decision artifacts counted where they live inside the decision
  record: `policyChecks`/`policySnapshot`, the approval record or `approvedBy`,
  the `audit` entries, and a `kind: rollback` record (or a legacy
  `rollback`/`rollbackDecisionId` field);
- the decision process definition, written through the same `defineProcess`
  call the console uses and stored as one `decision-process` record in the
  `workflow` type, with its version, states and transitions;
- the five C1 operator collections (commitments, scheduled items, reviews,
  metrics, experiments);
- the host shadow log (`host-shadow/` under the same root), written through
  `createHostShadowStore` with one recommendation and one overlay.

A count or digest that differs on either side fails the run (exit 1). A second
run must print the same counts and digests and `0 writes`, or the run fails. The
process definition is written through `DecisionLifecycle.defineProcess`, so a
replay proves its idempotency rather than reading it back.

`--read-only` (also `--dry-run` or `--check`) audits an existing root without
writing records, creating directories or writing a report; an absent root is
reported as an empty audit and fails without being created. `--report` is
refused in read-only mode because it writes a file. Every run, including the
JSONL export harness, checks the shared legacy-selector guard first and refuses
any legacy Sanity selector with a clear error before touching storage.

The decision artifact stores are not zeros. A deterministic fixture,
`decision-rehearsal-lifecycle`, is proposed, approved, executed, observed with a
deviation, has a rollback proposed and approved, and executes the rollback to
close the parent, all through the same `DecisionLifecycle` on a fixed clock. The
parent ends `rolled-back` and the rollback records ends `executed`. The rehearsal
therefore writes and audits two approvals, nine audit entries (six on the parent,
three on the rollback) and one executed rollback, plus the fixture's policy
snapshot and both decision records. The expected rows come from a reference run
against the in-memory store; the rehearsal writes the same sequence through the
file store and compares the read-back, so a changed record fails the digest. A
second run finds both records and writes nothing. The seed decision itself stays
`awaiting-approval`. Lifecycle transitions, refusals and different-human rules
remain covered by `apps/web/lib/native-decisions.test.ts`,
`quicksilver/engine/decisionLifecycle.test.ts` and
`native-store-migrations.test.ts`.

That audit is part of `npm run verify`. `npm run native:rehearsal:verify` makes a
fresh temporary root, runs the rehearsal there, prints its count and digest
lines, and removes the root. The verify stage passes only when the rehearsal
exits 0 and prints `NATIVE CORPUS REHEARSAL OK`, so a lost record, a changed
field or a lost summary line fails verify instead of waiting for a manual run.
The rehearsal's own test suite (`npm run parity:test`) stays the quick check.

## Legacy Sanity export rehearsal

`npm run native:rehearsal:legacy -- --root <dir>` proves parity between the
legacy Sanity document shape and the native stores with no live Sanity
export or credential. Its default source is the checked-in JSONL fixture at
`scripts/fixtures/legacy-sanity-export.jsonl`: 69 raw documents. They are 67
content documents plus two asset documents (`sanity.imageAsset` and
`sanity.fileAsset`). The content documents use Sanity shape (`_id`, `_type`,
`_rev`, `_createdAt`, `_updatedAt`, references as `{_type: 'reference', _ref}`,
policy checks, approval and audit arrays). The fixture also has two `drafts.*`
documents, six asset references, and one restored contact with deletion and
restoration evidence. The rehearsal excludes the asset documents and prints
`asset documents excluded: 2`; it stores drafts separately and keeps raw asset
references out of native fields. `--source <path>` substitutes a real Sanity
JSONL export. When that path is absent the command exits 2, names the exact missing
path and documents `--source <path>`; it never reports parity over nothing.

The rehearsal maps the legacy documents independently of the seed mapper, writes
them through the native decision lifecycle, ontology repository, C1 repositories
and host shadow store on a fresh root, reads them back from disk and prints for
each of 21 domains the legacy count, native count and SHA-256 content digest on
both sides, marked `=` or `!=`. The fixture imports to 80 native records: decisions
(3), decision policy snapshots (4), approvals (2), audit (6), rollbacks (1),
process definitions (1), entities (19), content seed organization (1),
capabilities (10), policies (6), departments (6), objectives (3), workflows (2),
evidence (6), content record contacts (3), commitments, scheduled-items, reviews,
metrics and content-reviews (one each), and host shadow (2). Total digest:
`sha256:053e29d106b296d542d691aba80aa6ad3d6929ee8b9fff98c9bd0466aa101373`,
no absent fields. The run prints `production cases: 2 drafts (2 stored separately,
2 published pairs), 6 asset references (0 retained in native fields),
deletion/restoration evidence on 1 record(s) (1 preserved)`.

A count or digest that differs on either side fails the run (exit 1). Stored drift
or a changed fixture against a populated store fails the same way and is reported
without overwriting the stored record. A second run over the same store prints
`0 writes, 67 already matched`, the same counts and the same digests. Invalid
input (malformed JSON, duplicate `_id`, missing `_type`, empty input, unsupported
document type, missing root, missing export path) and a named legacy selector
exit 2 before touching storage; a quoted legacy selector is refused before any
store opens.

`npm run native:rehearsal:legacy:verify` runs the rehearsal on a fresh temporary
root and removes it. The `npm run verify` stage passes only when the rehearsal
exits 0 and prints `LEGACY SANITY REHEARSAL OK: 21 domains, 80 records, digest
sha256:..., absent fields: 0.` The parity test suite
(`scripts/native-legacy-migration-rehearsal.test.mjs`) pins the fixture parity,
the asset-reference, draft and deletion/restoration-evidence cases, idempotent
replay, drift refusal in both directions, invalid-input exits and the verify
wrapper. The handoff test (`scripts/native-rehearsal-handoffs.test.mjs`)
reconstructs the fixture's restored contact pre-delete revision with both
canonical digests, builds its delete/restore audit events and tombstone chain,
and runs the tombstone reconciler to one clean `restored` classification with
zero blockers. The fresh-clone run at `ba00ee1` is recorded in [legacy Sanity
rehearsal and clean-install evidence](../ci-status/2026-12-17-legacy-sanity-rehearsal-main.md).
The fresh-clone verification of `main` at `89a6dcb` is recorded in
[fresh-clone verification evidence](../ci-status/2026-12-21-fresh-clone-verification-main.md).

## Real-data rehearsal tools

Two fail-closed CLIs prepare the asset and deletion evidence for a real export
rehearsal. Both exit `0` only for a verified pass, `1` for divergence, corruption
or blockers, and `2` for invalid input. Neither fetches Sanity data, requires
live Sanity credentials, or applies changes to the native content plane. The
full command sequence, evidence to capture and asset/tombstone checks are in the
[production Sanity export rehearsal runbook](production-sanity-export-rehearsal-runbook.md).

`npm run native:assets -- build --assets <asset-documents.json> --content
<source-raw.jsonl> --binaries <dir> --out <assets-manifest.json>` builds the
private asset manifest: each binary is named by its source asset `_id`, hashed
with SHA-256 and checked against declared size/hash; every source content asset
reference must resolve, extra binaries fail, and duplicate asset IDs fail.
Entries carry reference counts split into active and tombstoned references,
verified tenant IDs from referencing records, and an ID-sorted
`assetsManifestDigest`. `build` writes no manifest on failure. `npm run
native:assets -- verify --manifest <manifest> --binaries <dir> [--content
<source-raw.jsonl>]` re-verifies the digest, entries, binaries and, when given,
the content reference closure and tenant associations. Purged assets keep their
metadata and declared digest without a binary and fail if a binary reappears.

`npm run native:tombstones -- reconcile --baseline <baseline.jsonl> --current
<current.jsonl> --deletions <deletions.jsonl> --tombstones
<native-tombstones.jsonl> [--creations <creations.jsonl>] [--audit
<audit-events.jsonl>] [--scope <baseline-scope.json>] [--current-scope
<scope.json>] [--json]` validates immutable deletion evidence (Sanity history,
operator-confirmed or retention-policy only; export diffs are rejected), checks
creation evidence for post-baseline records, recomputes canonical record
digests, validates that each deletion evidence `tombstoneDigest` matches its
canonical fields, and requires a matching latest tombstone (including digests,
timestamp, actor, reason and source) for every deleted or created-then-deleted
record. It reports `active`, `created`, `deleted`, `created_then_deleted`,
`restored` and informational `pre_baseline` counts, and blocks on unexplained
missing records, unexpected deletions, resurrected records, tombstone/evidence
digest or chain mismatches, duplicate tombstone states, restored records
without matching `content.delete.applied`, `content.restore.requested` and
`content.restored` audit events (including prior deletion, actor, approval,
time and digest agreement), changed records, unexplained extras, creation
gaps, scope changes (`scope_excluded`, with `--scope` and `--current-scope`
required together) and cross-tenant tombstones. Deletion records before the
baseline export start are counted as pre-baseline reference only and are
excluded from reconciliation. The fresh-clone run on main at `804fe3f`
exercised both tools and recorded their counts and digests in [clean-install and rehearsal evidence](../ci-status/2026-12-16-clean-install-main.md).

## Shared root resolver

Every native store root is resolved by `resolveNativeStoreDir` in
`quicksilver/utils/store-root.ts`. A store-specific override wins, then the
shared `QUICKSILVER_NATIVE_DATA_DIR`, then `QUICKSILVER_DATA_DIR`, then the
caller's explicit local fallback. The domains choose their specific keys in one
place:

| Domain | Store-specific keys, in order | Shared fallbacks |
|---|---|---|
| Ontology (decision, entity, seed) | `QUICKSILVER_NATIVE_ENTITY_STORE_DIR`, `QUICKSILVER_NATIVE_DECISION_STORE_DIR` | `QUICKSILVER_NATIVE_DATA_DIR`, `QUICKSILVER_DATA_DIR` |
| Operator | `QUICKSILVER_NATIVE_OPERATOR_STORE_DIR` | `QUICKSILVER_NATIVE_DATA_DIR`, `QUICKSILVER_DATA_DIR` |
| Content | `QUICKSILVER_NATIVE_CONTENT_STORE_DIR`, `QUICKSILVER_NATIVE_OPERATOR_STORE_DIR` | `QUICKSILVER_NATIVE_DATA_DIR`, `QUICKSILVER_DATA_DIR` |
| Shadow | `QUICKSILVER_NATIVE_SHADOW_STORE_DIR`, `QUICKSILVER_NATIVE_OPERATOR_STORE_DIR` | `QUICKSILVER_NATIVE_DATA_DIR`, `QUICKSILVER_DATA_DIR` |

Seed writes where decisions and entities live, and content, operator and shadow
share the operator root unless one names its own override. The in-process
console keeps its test-directory and repository-default fallbacks through the
same resolver, so no path reads the environment variables on its own.

## Seed corpus

The seed is not a separate store: `npm run seed` writes the ontology records the
decision and entity domains read, through `apps/studio/seed/native.ts`, and
resolves its root with `resolveNativeOntologyStoreDir` from
`quicksilver/utils/store-root.ts`. The legacy Sanity Studio authoring app,
`apps/studio/schemas`, `sanity.config.ts`, `sanity.cli.ts`, the schema deploy
wrapper and `scripts/dev-preflight.ts` are deleted, and
`apps/studio/package.json` declares no Sanity dependencies. Its migration rule
is the one `native-seed.test.ts` holds:

- a record is written only when its fields differ from the stored record, so a
  second `npm run seed` writes nothing and leaves every file byte-identical;
- `npm run seed:processes` follows the same rule for workflows only;
- another tenant receives its own copy and the first tenant's files do not
  change;
- a seed root that cannot be opened as a store fails closed;
- every legacy Sanity source or store selector (seed, content, CMS, Studio,
  shadow, decision, entity, operator or read) refuses before any file is
  written.

`npm run smoke` reads that store back and checks the corpus: record counts, the
`policy-ops-17` / `policy-emergency-4` conflict pair, the entities
`cap-process-param` authorizes and `decision-cnc2-param`. No seeding, reset,
content or smoke script imports a Sanity client, token or write API.
`native-seed.test.ts` covers the shared root, write, read-back and byte-identical
replay; `native-content-admin.test.ts` covers content create, read, update,
publish, archive, soft-delete, restore, revisions, stale-revision conflicts,
cross-tenant refusal, the shared root and the content boundary.

## Shadow domain

The host shadow store is the C1 snapshot pattern too: `<root>/snapshot.json`, one
`qs_shadow_recommendations` row per source recommendation and at most one
`qs_shadow_overlays` row per recommendation, both carrying `tenant_id`.

| Record | Table | Holds | Replay rule |
|---|---|---|---|
| Source recommendation | `qs_shadow_recommendations` | `intentId`, department, description, `proposedAt`, kernel verdict and risk, prediction and features, `source: 'human'`, `executed: false` | the id is the key; a create with an existing id is refused with `invalid-input` and writes nothing, and the source fields are never rewritten through this surface |
| Owner overlay | `qs_shadow_overlays` | `recommendation_id`, `verdict`, `outcome`, `note`, `revision`, who and when | one row per recommendation; an update needs `expectedRevision`, so a stale revision refuses with `conflict` and a source field refuses with `invalid-input` |

The list is a bounded page of 100, newest `proposedAt` first and id as the
tiebreak. Another tenant reads nothing, and a cross-tenant id refuses with
`tenant-mismatch` rather than reading as missing.

The store root is shared by every shadow path through
`resolveNativeShadowStoreDir`, which delegates to the shared resolver in
`quicksilver/utils/store-root.ts`: `QUICKSILVER_NATIVE_SHADOW_STORE_DIR`, else
`QUICKSILVER_NATIVE_OPERATOR_STORE_DIR`, else `QUICKSILVER_NATIVE_DATA_DIR`,
else `QUICKSILVER_DATA_DIR`. With none of those set, the in-process console
uses the operator root and a local Onboard pilot falls back to
`<intentDir>/shadow-native`. No shadow module imports the Sanity client;
`native-shadow.ts` refuses a legacy Sanity-selected source or store with
`sanity-shadow-not-native`, and `createHostShadowStore` refuses the same
selections before opening storage. `native-shadow.test.ts` checks the web
client, routes, page, host store/server, Onboard/Operate/What-if CLI paths,
task autonomy seam and rehearsal script for a Sanity client, GROQ query, API
token or write API, and asserts the boundary ledger names no shadow file.
`shadow-admin.test.ts` and `operate.test.ts` cover write, read-back, overlay
upsert, stale-revision conflict, cross-tenant refusal and the shared root.

The web OIDC session, agent catalog and workflow publication stores are
also native JSONL records: none carries a GROQ query or an injected Sanity-style
client, and all fail closed on a legacy Sanity selection. Seeding, demo reset,
smoke and process seed scripts refuse every legacy selector through the same
shared guard before writing or deleting anything.

## Host domain

The host no longer has a Sanity client helper, an `@sanity/client` dependency,
or Sanity-backed stores. `packages/host/src/sanity-stores.test.ts` and
`packages/host/src/evaluation-store.test.ts` check the native replacements.

| Store | Module | Configure with | Records | Replay rule |
|---|---|---|---|---|
| Host evaluations | `packages/host/src/evaluation-store.ts` | `QUICKSILVER_EVALUATION_STORE_PATH`, else `<dataDir>/evaluations.jsonl` | append-only JSONL `evaluationRecord` | append-only; no private chain-of-thought is written |
| Genesis ledger, experiments, reviews | `packages/host/src/genesis-store.ts` | `QUICKSILVER_GENESIS_DIR` (default `data/genesis`) | native files under `<tenant>/<runId>/` | ledger and reviews append-only; `QUICKSILVER_GENESIS_STORE=sanity` is refused |
| Department execution | `packages/host/src/department-executor.ts` | `QUICKSILVER_NATIVE_DATA_DIR`, else `QUICKSILVER_DATA_DIR`, else `data/native` | C1 snapshot `qs_departments` and append-only `qs_department_execution_audits` | proposal and founder approval are rechecked; one atomic snapshot; a retry verifies existing audits |

## What the contract test holds

For every store the test configures only the environment, never a client or a
writer, then:

1. drives the store through its public API;
2. reads the file back with the parser that store's readers use;
3. asserts the fields those readers require: `_id`, `_type` and `tenantId` on
   the id-keyed stores, `_rev` where a write checks a revision, `kind` on the
   session journal, `startedAt` as the ISO string the host parses;
4. reopens the store over the same file and asserts the state is unchanged;
5. applies the replay rule from the table, including that a refused call writes
   nothing.

Tenant isolation is asserted where the store implements it: the agent catalog,
trace spans, decisions and entities return nothing for another tenant, and a
cross-tenant id is refused instead of silently reading as missing.

## Not covered here

- This is a store contract, not a corpus migration. Counts and digests for the
  Sanity-era corpus belong to the rehearsal harness above and to
  `npm run native:rehearse`. The checked-in legacy Sanity fixture is rehearsed
  into the native stores with matching counts and digests by
  `npm run native:rehearsal:legacy`; a real production Sanity export has not
  been copied or rehearsed yet, and that remains a cutover condition.
- Multi-process writers. The id-keyed stores rewrite the whole file under a
  rename, which is crash-safe but assumes one writer, as the matrix rows for
  those stores already say.
- The legacy Sanity Studio authoring app and schema deploy tooling are deleted.
  Context MCP verification remains optional and samples content, not entity
  documents. The host, CLI and web entity runtime are native, and
  `company-data.test.ts` keeps them so.
