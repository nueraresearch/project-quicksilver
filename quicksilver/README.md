# Quicksilver CMS Module

This directory is the Quicksilver-owned backend that replaces Sanity as the
project's default content and company-model store. The console, host, CLI,
operator reads, content administration and seeding use it; the legacy Sanity
Studio authoring app is deleted, and every native store resolves its root
through [`utils/store-root.ts`](./utils/store-root.ts). The owner sign-off and
the remaining gate rows are recorded in
[`docs/platform/native-local.md`](../docs/platform/native-local.md).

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
| Host | Kernel adapter | `host/kernel-authorize.ts` | Maps native entities, capabilities, policies and evidence onto the kernel's types and calls its `authorize()`. It fails closed: a capability without risk inputs is treated as maximum risk, `review` becomes `require-approval`, and a native `allow` policy carrying rule keys the kernel cannot evaluate becomes a review requirement, so an unevaluated condition never loosens a restriction. |
| `host/` | Registers the plugin's content types and serves the repository over HTTP, bound to loopback by default. Static bearer tokens are stored as digests only; the tenant and principal come from the matched token. A console instead sends a short-lived HMAC assertion per signed-in person (`host/assertion.ts`, shared with the console), bound to one method and path, so two users are two principals and an approval names a real person. Routes cover repository reads and writes, queries, context, decision history, the console's paged decision list (`/api/decisions/recent`), and approval/rollback. `npm run cms:host` wires the kernel adapter (`host/kernel-authorize.ts`), so approvals are evaluated by the kernel against the native company model; a host constructed without an adapter answers **501** rather than inventing authority. |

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
6. **The host authenticates; it does not authorize.** Tenant identity comes from
   the matched token digest, and approval is unavailable without an injected
   kernel adapter.

## Running the checks

```bash
npm ci
npm run cms:test        # 66 tests, credential-free
npm run typecheck       # includes this workspace
npm run cms:host        # local host; needs QUICKSILVER_NATIVE_CONFIG (see host/main.ts)
```

`npm run cms:test` is part of `npm run verify`, and this directory is a
workspace, so the credential-free type check covers it too.

## What remains before this replaces Sanity

- Capability risk inputs. The kernel adapter maps `baseRiskLevel`, `reversible`,
  `operationalImpact`, `uncertainty`, `financialExposure` and `customerFacing`,
  but a capability that omits them is treated as maximum risk, so the
  autonomous lane stays closed until the catalog states them.
- A Strapi chassis, if one is chosen. The native Content workspace at `/content`,
  the host HTTP API and the seeded records cover content administration.
- Data migration and a parity rehearsal against the Sanity-era corpus,
  including counts, digests, rollback and one authoritative writer.
- Local identity for a single-owner installation.
- The provider-by-provider capability matrix and owner sign-off that
  `docs/platform/native-local.md` requires before the default changes.

Until those land, the honest statement is: **the native domain layer builds,
is type-checked, and is regression-tested; the migration is not complete.**
