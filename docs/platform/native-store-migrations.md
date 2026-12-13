# Native store migrations

The five stores that replaced their Sanity slices, what each writes, and how a
replay is supposed to behave. `apps/web/lib/native-store-migrations.test.ts`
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

Tenant isolation is asserted where the store implements it: the agent catalog
and trace spans return nothing for another tenant.

## Not covered here

- This is a store contract, not a corpus migration. Counts and digests for the
  Sanity-era corpus belong to the rehearsal harness above and to
  `npm run native:rehearse`. Existing Sanity decision documents have not been
  copied into the native store; that is the rehearsal item.
- Multi-process writers. The id-keyed stores rewrite the whole file under a
  rename, which is crash-safe but assumes one writer, as the matrix rows for
  those stores already say.
