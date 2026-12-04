# Quicksilver CMS Module

This directory is the Quicksilver-owned backend that replaces Sanity as the
project's default content and company-model store. Sanity remains the source of
truth for the running console until the cutover gate in
[`docs/platform/native-local.md`](../docs/platform/native-local.md) passes; the
module is not the default yet, and this README does not claim it is.

The NQC Kernel remains the authority. Nothing in this directory authorizes,
approves or executes privileged work on its own.

## What is implemented

| Layer | File | Behaviour |
|---|---|---|
| Repository | `repository/index.ts` | Tenant-scoped reads and writes through `TenantRepository`. The tenant comes from the authenticated `TenantScope`, never from a record or a request body. The repository refuses foreign-tenant writes before a store is touched, refuses any record a store returns for another tenant, validates ids before joining a path, and keeps an existing `audit` array append-only. `MemoryStore` and `FileStore` are provided; the file store writes one owner-only (`0600`) JSON file per record with an atomic rename. |
| Query | `query/index.ts` | Capability graph, workflow DAG validation (duplicate/dangling state, cycle, unreachable state), objective hierarchy, evidence for a metric, and deterministic decision history. Invalid graphs refuse rather than returning a partial answer. |
| Contradiction engine | `engine/contradictionEngine.ts` | Allow-vs-deny policy conflicts with an explicit priority rule (equal top priority is an unresolved, blocking conflict; a higher priority names the winner), disagreeing measurements with the provenance of each, and metric drift against the latest measurement. Metrics without a current value or without a measurement are reported as such; no value is invented. |
| Decision lifecycle | `engine/decisionLifecycle.ts` | Propose → approve → propose rollback. Approval requires **both** an injected kernel authorization that permits the action and a verified human who did not propose or submit it. A missing, malformed or throwing authorization refuses. A refused approval is written to the audit trail before the refusal is thrown. Rollback requires an observed deviation, a different human from the approver, and an approved or executed decision. |
| Context | `context/contextBuilder.ts` | Deterministic, bounded context in a fixed section order, with per-type limits, an explicit `truncated` flag, and a `provenance` list of exactly the records included. |

The `ontology/` directory holds the ten collection-type schemas with a required
`tenantId`, and `server/src/` is the thin Strapi plugin registration that
publishes those schemas as `plugin::quicksilver.<type>`.

## Invariants

1. **Tenant identity is never an input.** Every call takes a `TenantScope`.
2. **Fail closed.** Malformed stored data, dangling relations, cycles, unknown
   records and missing principals refuse; they are never guessed around.
3. **The audit trail only grows.** A write that shortens or rewrites an audit
   entry is refused by the repository.
4. **The module never authorizes.** `DecisionLifecycle` calls an injected
   `AuthorizeFn`; the host supplies the kernel adapter.
5. **Human transitions stay human.** A non-human entity, a missing human flag,
   a proposer or submitter approving, or an approver requesting the rollback
   are all refused.

## Running the checks

```bash
npm ci
npm run cms:test        # 34 tests, credential-free
npm run typecheck       # includes this workspace
```

`npm run cms:test` is part of `npm run verify`, and this directory is a
workspace, so the credential-free type check covers it too.

## What remains before this replaces Sanity

- A Strapi chassis (or an equivalent local host) that registers the plugin and
  serves the admin/API experience. This repository has no such host.
- Data migration and a parity rehearsal against the current Sanity project,
  including counts, digests, rollback and one authoritative writer.
- Local identity for a single-owner installation, and the console reading this
  backend instead of Sanity.
- The provider-by-provider capability matrix and owner sign-off that
  `docs/platform/native-local.md` requires before the default changes.

Until those land, the honest statement is: **the native domain layer builds,
is type-checked, and is regression-tested; the migration is not complete.**
