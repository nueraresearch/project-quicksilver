# Native local operation

## Target and boundaries

The migration proceeds from the current Sanity-backed application, through a
native store catalog and repository layer, to the Quicksilver CMS Module as the
product-owned backend. Strapi is not the chassis (decided 2026-11-19): it remains
an optional adapter example, not a reason to couple Quicksilver's domain logic to
generic CMS behavior. Sanity and standalone Strapi may remain optional adapters or
migration sources after cutover, but neither may be a required external service
for the built-in product.

The target is a Quicksilver-owned, self-hosted experience: no mandatory CMS
account, hosted model key, or paid API for features that can run locally. A clean
install should provision the supported local database, application and inference
runtime, then download a compatible model with explicit disk, memory, network,
license and checksum checks. That automated installation is a target, not an
implemented capability of this scaffold. Email, phone, payment and public web
features may still require the corresponding real-world service, carrier,
device or network; these must remain optional for unrelated core workflows.

## Provider Feature Parity and Cutover

Do not switch the default backend merely because Strapi schemas exist or because
the initial ontology queries work. The native Quicksilver backend must **meet or
exceed every feature available through the current Sanity implementation and
each supported optional provider**. Keep a versioned provider-by-provider
capability matrix; for every provider feature, record native behavior, evidence,
known gaps and whether the feature depends on an external account or service.
Features may not silently disappear when changing providers. A richer native
alternative is acceptable only when it preserves the old workflow's guarantees
and has documented acceptance coverage.

Parity evidence must cover, at minimum:

- All schemas, fields, relations, validation, drafts/publication, query filters,
	sorting, pagination, API response contracts, import/export and migration.
- All admin/editor workflows, preview, seeding, content lifecycle, backups,
	restore, search and agent-context retrieval that each provider currently
	supplies or that Quicksilver promises as a core feature.
- Decisions, policy snapshots, approvals, audit history, sessions, profiles,
	evaluations and workflow execution, including human separation of duties and
	fail-closed behavior.
- Tenant isolation, same-tenant relation enforcement, unauthorized-access
	refusals, audit durability, replay/idempotency and provider failure behavior.
- A repeatable data migration rehearsal with counts and content digests,
	restart/restore checks, documented rollback, and no lost or duplicated writes.
- The full credential-free regression/build gates with Sanity and external
	Strapi settings unset, plus representative workflow acceptance tests and owner
	sign-off on every difference.

Before cutover, use read comparisons or a disposable migration dataset. Never
perform uncoordinated dual writes: they create split-brain state. Cut over one
tenant/deployment at a time, select one authoritative writer, freeze or drain
writes for final synchronization, verify parity, and retain a tested rollback
path. After cutover, optional provider adapters are read-only by default; any
write-back mode needs explicit conflict resolution and audit semantics.

**Default-backend removal gate:** on a clean install with all Sanity and
external-Strapi settings unset, every core feature must work against the
Quicksilver-owned backend. Only after the complete feature matrix passes may
Sanity cease to be required. The native module must not require an externally
provisioned Strapi service or project either.

"Native" means Quicksilver owns its data, workflows, administration and UI. It
does not mean rewriting TLS, cryptography, databases or model inference engines.
Audited libraries and bundled local runtimes are different from mandatory
credentialed services. Existing integrations stay optional; missing credentials
must never grant authority or silently switch a configured live action to another
provider.

The NQC Kernel remains the authority. Human approvals, tenant isolation, durable
audit records and fail-closed execution apply equally to local deployments.
Local credentials can be generated during setup; no external identity account
should be required for a single-owner installation.

## Capability matrix and removal gate

The parity inventory is versioned in [native-capabilities.json](native-capabilities.json)
(version 1, updated 2026-11-19). It records, per provider feature, the native status
(`native`, `partial`, `absent`), whether an external account is required, the
evidence path, the known gap, and the R1 disposition.

The gate is executable and fail-closed:

```sh
npm run native:gate          # exit 0 only when every core capability is native
node scripts/native-capability-matrix.mjs --json
```

Exit codes: `0` the removal gate passes; `1` blocked, with each non-native core
capability and its gap printed; `2` the matrix itself is missing, empty,
malformed, references a missing evidence path, or claims `native` without a
test as evidence. A blocked gate is the expected state today: local BYO-model
planning, the native decision store, the agent catalog, native workflow
publication, native seed fixtures, native content administration, the native
entity directory, the native operator read models, the native host shadow store,
chat history, context retrieval, the tenant-scoped query contracts, the
migration rehearsal harness, backup/restore, the native session store, local
enrollment, local identity, model provisioning, SMTP submission, STARTTLS
submission, inbound email, credential-free startup, API response contracts,
tenant isolation and the ontology scaffold are the native core rows, no core row
is partial, and live native delivery and only that row are absent.
Sanity, OIDC and Resend stay required until their rows are native; removing a
provider earlier would violate the gate and R1.

### Migration rehearsal harness

`scripts/native-migration-rehearsal.mjs` is the rehearsal mechanism the gate
requires, over exported JSONL keyed by `_id`:

```sh
npm run native:rehearse -- compare --source source.jsonl --target target.jsonl
npm run native:rehearse -- snapshot --source source.jsonl --out rehearsal/
npm run native:rehearse -- verify --snapshot rehearsal/
npm run native:rehearse -- restore --snapshot rehearsal/ --target restored.jsonl
```

It prints source and target counts and overall SHA-256 digests, refuses empty
datasets and duplicate ids, exits 1 on any missing, extra or changed record, and
writes a snapshot manifest with a per-record digest. `verify` detects a tampered
snapshot; `restore` is the rollback path and re-verifies the written file. Exit
codes are 0 clean, 1 diverged or corrupt, 2 invalid input.

`scripts/native-migration-rehearsal-native.ts` is the native-corpus rehearsal.
It takes the Sanity-era seed corpus, writes all of it through the native stores
(ontology repository plus the five C1 operator repositories), and audits the
result. The operator slice is a deterministic fixture because the Sanity-era
seed contained no operator rows; it exists so every migrated store is exercised.
For each domain it prints the source count, the rehearsal count, and the SHA-256
digest of the business content on both sides, marked `=` or `!=`; a source field
it cannot read back is printed as `absent fields:` rather than dropped. The
summary line reports the same absent-field count, so a lost field is visible in
the run.

```sh
npm run native:rehearsal -- --root data/rehearsal
```

`scripts/native-legacy-migration-rehearsal.ts` is the legacy Sanity-shape
rehearsal. It reads the checked-in legacy Sanity JSONL fixture
(`scripts/fixtures/legacy-sanity-export.jsonl`, 69 raw documents: 67 content
documents in Sanity document shape plus two asset documents) by default, or a
real Sanity JSONL export with `--source <path>`, maps the legacy shapes
independently and writes them through the native decision, entity, C1 and host
shadow stores. It prints legacy and native counts and SHA-256 digests for 21
domains: decisions (3), policy snapshots (4), approvals (2), audit (6), rollbacks
(1), process definitions (1), entities (19), the seven content seed domains
(organization 1, capabilities 10, policies 6, departments 6, objectives 3,
workflows 2, evidence 6), six content record collections (contacts 3, commitments
1, scheduled items 1, reviews 1, metrics 1, content reviews 1) and host shadow
(2) — 80 records with total digest
`sha256:053e29d106b296d542d691aba80aa6ad3d6929ee8b9fff98c9bd0466aa101373` and
no absent fields. The fixture includes two drafts, six asset references and a
restored contact with deletion and restoration evidence. The rehearsal stores
drafts separately, keeps raw asset references out of native fields, preserves
that evidence, and excludes the two asset documents. A second run writes nothing.
A count or digest difference,
stored drift or changed fixture exits 1 without overwriting; a missing export
path exits 2 naming the exact path and `--source`. `npm run
native:rehearsal:legacy:verify` runs it in `npm run verify` on a temporary root
with no Sanity credential.

```sh
npm run native:rehearsal:legacy -- --root data/rehearsal-legacy
npm run native:rehearsal:legacy -- --root data/rehearsal-legacy --source /path/to/export.jsonl
```

Each of the five store journals also has a migration contract: the record
kinds its readers require, its replay rule, and a test that drives the real file
with environment configuration only. See
[native store migrations](native-store-migrations.md).

Recorded on an empty root from a fresh clone at `804fe3f` on 2026-12-16
(matrix core 26: 25 native, 0 partial, 1 absent):

| Domain | Records | Content digest (SHA-256) |
|---|---:|---|
| `organization` | 1 | `84e7d562ed44e2802355aa4685d0a7f67aeadf5687fd76a913d3c4c38eb2fcee` |
| `capabilities` | 10 | `5c17f9a6948f0d6fdf6ed9d1e446ba86e9eee02dfa4e693000200b1da03b0d0f` |
| `policies` | 6 | `7e79274bb183d8aafbbfe03cfbe7366fb9c05ad15b1a8f09eafd7b386b5ec74f` |
| `entities` | 18 | `4ba75eb26bb8060a8bacb6a746260c9c1950fad09ddbf5ef787c89fbb7190d64` |
| `departments` | 6 | `273429efae1333c6a299fa1a94b1c3fca0ddca320e597795c7b6712cf300fdb7` |
| `objectives` | 3 | `47fed1fd8caf0ca9fa7fe24bf8de241b5574a6effaba6f905688c014b4e6a869` |
| `workflows` | 2 | `813756b46ccc1c1f149a47f19b6bf2a8955e6e0e4c45ccc85a6ad1c1721762d7` |
| `evidence` | 6 | `64b4cc4898feb2f123283af74a2d97b16fbf19b810a6a351b021dafa770de454` |
| `decisions` | 3 | `8c145bb7dd287aea82ccc566658332c6a312bf89fbcd7eb46a36d49c8d93b20b` |
| `decision.policy-snapshots` | 3 | `31b6957f5132538b635dc9492311ce7986daeb61ec319b92075920f51b47ba08` |
| `decision.approvals` | 2 | `66cdca51447f64f8680e8bf2525451cdd737da4f6626f47d3c19b7f25fc169c0` |
| `decision.audit` | 9 | `acad40000959a1d61041716f5ac8c2912d8d0f21c88c6760aa7b2e0fdef78696` |
| `decision.rollbacks` | 1 | `9aa28721614076530feb2cce1a55f7ea577aece7ea0ab274df508c2958400963` |
| `decision.process-definitions` | 1 | `eece0afc03bb2cf0d4532943721f452dd3694df8d9c3804c7735021c3bccf5c2` |
| `operator.commitments` | 1 | `5e7758c48a46eac21b69a1bff13ce17059f4363c8c552f2a513b1ba7630077e3` |
| `operator.scheduled-items` | 1 | `ed0b5d677805ae7b6bcaf38ada7acdcab645b839812bb6b32b086ebe4551d909` |
| `operator.reviews` | 1 | `d434629b6741639c82f78554b01e48368ed566fe3b5bd8a5af8ad7cab1e0e1e6` |
| `operator.metrics` | 1 | `9ec2966a2386652d4afb7802e363d6bc3c22d44aa6c0daab5f41a05e3524a21a` |
| `operator.experiments` | 1 | `a9c1c0ec3eec42899245d78fc71b2c8b1780e2f6019688bf067be7a50bf99d70` |
| `host.shadow` | 1 | `ff937e59bc8581dd97dfa8d97ef7b52518be890dfc5d90fafc52ffb3fd8a0340` |
| **total** | **77** | `36220d9aa3e8bd136673e2c93ac9b603d3aa77663e9c623d2ae52985f98bf061` |

The digest is over ids and canonical business fields, excluding storage
timestamps, revision counters and the tenant column, so it is stable across
machines and repeated imports. The script proves a second import produces
identical counts and digests with no duplicates; that a second tenant receives
the same corpus under namespaced ids without changing the first tenant; that a
third tenant stays empty; and that the rehearsal and seed sources contain no
Sanity client, GROQ or write token. A rogue record fails the audit, which the
suite pins.

What it still does not prove: a real production Sanity export (the checked-in
legacy fixture rehearsal above proves the legacy document shape with synthetic
asset references, drafts and deletion/restoration evidence, not production
data), production asset or tombstone evidence, a deployed restart/restore, or
owner sign-off. The local
asset manifest and tombstone reconciliation tools are exercised in the
fresh-clone [clean-install and rehearsal evidence](../ci-status/2026-12-16-clean-install-main.md).
The row is nevertheless **native** because the served rehearsal and its report
are product-owned and fail closed; those residuals are stated in its gap text
and are cutover conditions, not gaps in the native path.

### Backup and restore

`scripts/native-backup.ts` backs up and restores every native content store for
one tenant: ten ontology types and all 58 C1 tables, including the audit,
revision, join, observation and idempotency tables.

```sh
npm run native:backup -- backup  --root data/native --tenant <id> --out backup.json
npm run native:backup -- verify  --backup backup.json
npm run native:backup -- restore --root data/native --backup backup.json
```

`backup` prints a per-domain count and SHA-256 digest and writes one JSON file.
`verify` refuses a duplicate, malformed or drifted record. `restore` verifies
the file, writes the records through the ontology repository or the C1 store,
then re-reads the tenant and refuses unless the counts and digests match. A
second restore writes nothing, a backup of the restored store is byte-identical,
a file for another tenant is refused, and a root that cannot be opened fails
closed. Media and asset bytes (the native CMS has no asset store), configuration,
a backup cadence, tombstone replay and a deployed restart drill are absent.

## Delivery Order

These are proposed implementation stages, not claims of completed migration.

| Stage | Work | Acceptance check |
|---|---|---|
| 1. Native chassis and parity inventory | Add the local Quicksilver CMS store catalog and repositories and map current Sanity schemas, APIs, workflows and data to the ontology. Keep Sanity active until parity is evidenced. | Versioned capability matrix covers every provider feature, with migration fixtures and documented differences. |
| 2. Quicksilver-owned default backend | Complete local repositories, admin/API experience, authorization, audit, migrations, backups and recovery. Make both CMS integrations optional. | Clean install works with Sanity and external Strapi settings unset; existing capability and refusal suites pass against the new backend. |
| 3. Parity rehearsal and cutover | Rehearse import, compare records and behavior, test rollback, then switch one deployment at a time with one authoritative writer. | Full feature matrix passes, data divergence is resolved, rollback is rehearsed, and owner signs off before changing defaults. |
| 4. Local identity | Add first-owner enrollment and local authentication using standard security primitives; generate local signing/encryption keys and support rotation, recovery and revocation. Keep OIDC optional. | No external identity account required; remote unauthenticated enrollment, self-grants and invalid sessions refuse. |
| 5. Managed inference | Detect hardware, provision a pinned local runtime, verify model artifacts, support interrupted downloads and expose model health. Preserve structured-output validation. | Fresh install downloads and runs a local model without a hosted model key; insufficient resources, invalid artifacts and unavailable inference produce actionable refusals. |
| 6. Standard communication | Add SMTP submission, then STARTTLS, IMAP inbox polling and MIME/thread handling. Bridge the same transport into operator channels and drafted communications without using inbound email identity as approval authority. | Approved mail is submitted through a dedicated mailbox; receiving mail works without a vendor webhook; failed delivery is never reported as successful. |
| 7. Local services and packaging | Unify installation, migrations, backups, search/indexing, file/media handling, monitoring and schedules into the local lifecycle. Keep hosted services optional. | Isolated installation completes representative workflows without SaaS keys; backup/restore preserves decisions and grants. |
| 8. Phone transport | Add a governed SIP/PBX adapter for voice and supported messaging, or a user-owned cellular modem adapter. Retain vendor APIs only as optional transports. | Supported hardware/service can send and receive with approval and audit controls; unsupported number capabilities refuse clearly. |

A phone number is an address, not a transport. Ordinary cellular and PSTN access
still requires a carrier, SIP service/PBX, or modem and SIM. Not every VoIP number
supports SMS, and SIP voice support does not imply SMS support. Software cannot
remove those network requirements. Payments, domains and third-party account
actions similarly require the relevant external account when explicitly used;
they must not become prerequisites for unrelated local features. Public web
research still requires a network/source even without a paid search API.

## Implemented: native domain layer

The `quicksilver/` workspace now implements the provider-independent core the
migration needs, without a Strapi host and without Sanity credentials:

- **Tenant-scoped repository.** `TenantRepository` takes the tenant from the
authenticated scope, never from a record or request body. It refuses foreign
tenant writes before a store is reached, refuses any record a store returns for
another tenant, validates ids before they become paths, and keeps an existing
`audit` array append-only. `MemoryStore` and `FileStore` are provided; the file
store writes one owner-only JSON file per record with an atomic rename.
- **Queries and analysis.** Capability graph, workflow DAG validation
(duplicates, dangling states, cycles, unreachable states), objective hierarchy,
evidence for a metric, deterministic decision history, allow-vs-deny policy
conflicts with an explicit priority rule, disagreeing measurements with
provenance, and metric drift that reports missing inputs instead of inventing
values.
- **Decision lifecycle.** Approval requires an injected kernel authorization
that permits the action **and** a verified human who did not propose or submit
it; a refused approval is still written to the audit trail. Rollback requires an
observed deviation and a human other than the approver. The one exception is a
host configured with a single operator (`soleOperatorId`): that principal may
approve their own proposal only with a written justification of at least 20
characters, and the record is stamped `override: 'sole-operator'` so the
exception is never silent.
- **Context.** Bounded, deterministic, with an explicit truncation flag and a
provenance list of exactly the records included.

A **local host** (`npm run cms:host`) registers the plugin's content types and
serves that repository over HTTP, bound to loopback by default. Bearer tokens are
configured as SHA-256 digests and compared in constant time; the tenant and
principal come from the matched token, never from the request. Routes cover
repository reads and writes, the ontology queries, bounded context, decision
history, and approval/rollback. `npm run cms:host` wires the kernel adapter
(`host/kernel-authorize.ts`), which maps the native company model onto the
kernel's own types and calls `authorize()`; the host still never authorizes by
itself, and a host constructed without an adapter answers 501.

Capabilities can now carry the kernel's risk inputs (`baseRiskLevel`,
`reversible`, `operationalImpact`, `uncertainty`, `financialExposure`,
`customerFacing`). Missing risk inputs are treated as maximum risk, native
`review` becomes `require-approval`, and an `allow` policy with rule keys the
kernel cannot evaluate becomes a review requirement, because an unevaluated
condition must never loosen a restriction.

The coverage runs credential-free as `npm run cms:test` inside
`npm run verify`, and the workspace type check covers it.

## Implemented: console read path

With `QUICKSILVER_NATIVE_API_URL` and `QUICKSILVER_NATIVE_ASSERTION_KEY` set on
the web app, the console's decision list, decision detail, entity directory and
capability catalog read the host's HTTP API instead of Sanity. The host serves
the list from `GET /api/decisions/recent` (newest first, paged, with per-status
counts) and the directory from `GET /api/entity`, `/api/capability` and
`/api/department`, all through the same repository as every other route. A
half-configured or unreachable host is an error the page shows; it never falls
back to Sanity. Responses carry `source: 'native'`, and both pages say the
source. Naming `QUICKSILVER_READ_SOURCE=sanity` or another legacy Sanity
selector is refused with `sanity-read-retired`; the Sanity company-model adapter
is deleted.

## Implemented: entity writes

Entities are validated in one place, `quicksilver/engine/entityDirectory.ts`, and
written through the same tenant repository as decisions. `POST /api/entity`
takes `{ fields, id? }` (an omitted id gets a native `entity-<uuid>` id) and
`PUT /api/entity/:id` takes `{ fields }`; both require a verified human. An
unknown kind or field, a duplicate id on create, a missing id on update, a
self-reports-to relation and a dangling capability, department or reports-to
relation are refused before anything is persisted. Each write appends an
`entity-created` or `entity-updated` audit event. The directory is bounded at
500 entities, sorted by name then id and says when it truncated. The console's
local mode reads the same repository, so the directory, the decision detail
adapters and the planner's actor read see one entity store. A legacy Sanity
selection (`QUICKSILVER_READ_SOURCE=sanity`, `QUICKSILVER_ENTITY_SOURCE=sanity`,
`QUICKSILVER_ENTITY_STORE=sanity`, `QUICKSILVER_DECISION_SOURCE=sanity`,
`QUICKSILVER_OPERATOR_SOURCE=sanity`, `QUICKSILVER_OPERATOR_STORE=sanity`, or a
legacy shadow, seed, content, CMS or Studio source/store selector) fails closed
before the store opens.

## Implemented: decision writes

There is one decision store: the native tenant repository described in
[native store migrations](native-store-migrations.md#decision-domain). Planning,
approval, execution, observation, resume, audit and rollback all write through
it, and none of those modules imports the Sanity client or carries a GROQ query.
Naming a Sanity decision source no longer selects an adapter; the shared source
flags were removed with the adapters they chose.

A decision moves through `proposed → approved → executed`, with `rejected`,
`rollback-proposed → rolled-back` and `resumed` as the alternatives. The host
exposes one route per move — `POST /api/decisions/:id/reject`, `/execute`,
`/observe`, `/resume` — and every one requires a verified human, writes an audit
entry with the acting principal and returns the updated record.

- **Reject** works on a proposed decision (or a proposed rollback) and records
the reason. Rejecting a rollback proposal returns the original decision to
`approved` instead of leaving it stranded.
- **Execute** works only on an approved decision. Executing an approved rollback
closes the decision it names: a parent in `rollback-proposed` becomes
`rolled-back` and the rollback decision becomes `executed`. A rollback cannot
close a parent in any other state.
- **Observe** appends a note (and an optional deviation) to an approved,
executed or rolled-back decision without changing its status; a deviation is its
own audit event.
- **Resume** withdraws a proposed rollback, returns the decision to `approved`
and marks the rollback decision rejected. The person who proposed the rollback
cannot also withdraw it.

Reads and writes share one revision: `GET /api/decisions/:id` returns `rev` (a
SHA-256 digest of the record) and an `ETag`. A transition accepts `If-Match`; a
stale revision is refused with `412` before anything is written, so two readers
cannot silently overwrite each other. `Idempotency-Key` is accepted on the same
routes: the key is recorded on the decision, the last 20 keys are kept, and a
replay returns the current record with `replay: true` without repeating the
transition.

### Trust boundary

The assertion key is a root credential: the host derives the tenant, principal
and human flag from it, so anyone holding it can act as any person the console
will mint for. Keep the host on loopback (the default) and never expose it to a
browser; rotating the key means updating the host and every console process
together, because there is no overlap window yet.

Reads go through one seam (`apps/web/lib/company-reads.ts`) backed only by the
native store (`apps/web/lib/company-reads.test.ts`). The routes do not branch on
the source. `apps/web/lib/sanity-boundary.test.ts` fails on any `@sanity/*`
import or dependency in `apps/web`, and on any import of the retired local
`sanity-client` helper. The `sanity-boundary.allowlist.json` ledger stays at 0
entries: the agent catalog, workflow publication and authorization audit stores
were the last three retired, and the shared client helper is gone.

Each console request proves **the signed-in person**, not a shared service
identity. The console mints a short-lived HMAC assertion for the principal
`guardWebRoute` already authenticated, bound to one method and one path, and the
host derives the tenant, principal and human flag from the verified claim. The
shared `QUICKSILVER_NATIVE_API_TOKEN` is no longer used for console reads: a
console without the assertion key refuses instead of collapsing every user into
one principal. That is what makes approval attribution and separation of duties
provable on the native path; `quicksilver/host/host.test.ts` exercises both
through assertions, and `quicksilver/host/assertion.test.ts` covers tampering,
expiry, audience, tenant, method and path binding.

The request guard appends one authorization-audit record per guarded call and
fails closed without it. On the native path that record goes to the append-only
JSONL file named by `QUICKSILVER_AUTHORIZATION_AUDIT_PATH`, so the read does not
reach Sanity for its audit trail either. An unset path refuses the request.

Actions no longer stop at the seam's Sanity adapter. Approve, reject, execute,
observe, resume, rollback and request-evidence are native by default, and the
policy snapshot, process definition, approval and execution fingerprints and
append-only audit are written to the same tenant repository. Observe reads the
newest native metric and the decision's own evidence, writes the observation
(and a deviation as its own audit event) and changes no status; a rollback now
refuses until an observation has recorded a deviation. Resume re-runs the
kernel on the stored proposal and moves the decision to `approved` only when the
kernel returns `execute-autonomously`; any other answer refuses and leaves it
`proposed`. The host route of the same name keeps its other meaning: withdrawing
a proposed rollback. The Sanity decision path is retired: naming
`QUICKSILVER_DECISION_SOURCE=sanity` or the old Sanity-mock harness does not
select an adapter, and the entity seam fails closed on that selection. Measured
evidence titles, the audit export, the kernel's stored explanation and record
editing all resolve from the native store through the Content workspace.

The operator read models have their own seam (`apps/web/lib/operator-reads.ts`).
The queue, calendar, reviews and business dashboard read native decisions,
commitments, scheduled items, reviews, metrics and experiments from the tenant
store, and calendar items and review snapshots are written natively. The
inbox's decision cards come from the same native decisions with the exact
approval fingerprint the action route checks, and staleness compares the stored
policy snapshot with the live policy records. Sanity is no longer an adapter:
any legacy Sanity source or store selector refuses with `sanity-read-retired`
rather than falling back to another backend.

The host now serves those operator collections from the tenant's C1 store:
`/api/operator/{commitments,scheduled-items,reviews,metrics,experiments}` reads
and, for scheduled items and reviews, writes under the same per-person
assertion, and a non-human principal cannot record an operator item. The inbox's
fingerprints and staleness come from `/api/decisions/attention` instead of being
recomputed in the console. With a host configured the read models go through
that API and no local data directory is needed; the in-process store is only
the explicit no-host mode. Host and in-process reads keep the same dashboard
totals, recent-row limits, metric and experiment ordering, review inputs and
attention cap. Legacy Sanity selections fail closed on every operator,
dashboard and inbox read path rather than silently using a fallback. `quicksilver/host/operator-shadow.test.ts` covers a
populated tenant, an empty tenant and cross-tenant isolation, and
`apps/web/lib/native-operator-host.test.ts` proves the console's queue,
calendar, reviews, dashboard and inbox read through the host while their
configured local directory stays empty. Console pages outside the decision,
company-data and operator views (agent catalog, workflows, monitoring, memory)
still read their existing sources.

This is the native domain layer with a local HTTP surface, not the chassis.
Still missing from the stages above: the remaining native admin workflows
(typed forms, preview, validation and relation editing), a Strapi chassis if
one is chosen, data migration and parity rehearsal, local identity, and the
owner sign-off that changes the default backend. Seeding, demo/history reset and
demo decision seeding come from the CMS module (`apps/studio/seed/native.ts`,
`apps/studio/lib/native-demo-reset.ts`, `apps/web/lib/native-plan.ts`,
`quicksilver/cms/catalog-sections.ts`), resolving their root through
`quicksilver/utils/store-root.ts`; no seed or reset script imports a Sanity
client, GROQ query, token or write API, and every legacy Sanity source or store
selection is refused before writing anything. The legacy Sanity Studio authoring
app, schemas, config, CLI and schema deploy wrapper are deleted; optional Context
MCP content reads remain clearly separate from runtime storage.

## Implemented First Increment: SMTP

The host's governed `notification.send` action now supports a built-in SMTP
transport using Node's TLS and stream APIs, with no additional npm dependency
or Resend account. This is outbound operational notification delivery only, not
a complete email channel or a finished local installation.

Use `deploy/actions/actions.smtp.example.json` as the policy template. Set
`QUICKSILVER_ACTIONS_CONFIG` to the configured policy file and provide
`QUICKSILVER_SMTP_USERNAME` and `QUICKSILVER_SMTP_PASSWORD` through the existing
secret environment. The configured `from` address must be permitted by the mail
server; restrict `recipients` to intended internal recipients. Existing host
identity, action authorization-key and human-approval prerequisites still apply.
Never store actual mailbox passwords in tracked policy files.

The transport supports **implicit TLS** (normally port **465**) and **STARTTLS**
(port **587**), with `AUTH PLAIN` only inside verified TLS. In STARTTLS mode the
host reads the greeting and EHLO in the clear, sends `STARTTLS`, upgrades the
same socket with certificate validation, repeats EHLO and only then authenticates.
A server that does not advertise STARTTLS, or answers 454, is refused before a
credential is written; there is no plaintext downgrade or fallback to Resend,
and a plaintext socket can never authenticate. `packages/host/src/smtp.ts`
exports the mode (`smtpMode`), and the mode plus the port it resolves to are part
of the action's config fingerprint, so a transport change makes a pending
approval stale.

Optional attachments are supported as `multipart/mixed` (at most 10 files and
5 MB in total, with control characters refused in the file name and content
type). Without attachments the message body is byte-identical to the earlier
single-part form. It does not support OAuth-only mail accounts,
unauthenticated local relays, POP3, operator-channel SMTP wiring or a live
mailbox on record. Unsupported configurations refuse submission. Existing email
policies without `provider` retain Resend behavior for compatibility.
Invalid email settings leave the existing host action in explicit dry-run mode;
no real delivery is then claimed.

Delivery keeps the recipient allowlist, exact-call human approval and policy
fingerprint. Changing the SMTP server, account, sender or recipient policy makes
pending approvals stale. Certificate validation remains enabled; subjects are
MIME encoded and bodies are base64 encoded to prevent protocol injection. The
transport has a bounded response size and total timeout, and errors do not echo
server text or mailbox credentials.

A successful result means the SMTP server accepted the message, not that it
arrived in an inbox. SMTP has no general idempotency guarantee: the stable
Message-ID is not server-side deduplication. Repeated approvals are refused by
the action service, but a lost connection after submission is ambiguous; inspect
the mailbox before a new proposal or retry. Credential-free scripted-stream
tests cover the approval path, both TLS modes and the transport refusals. No real
mailbox submission or live interoperability has been proven by these tests;
that is the `email.live-delivery` row, which stays open until a real mailbox is
supplied.

### Operator mail uses the same transport

Operator mail does not have a second SMTP client. `packages/host/src/operator-mail.ts`
adapts the same `sendSmtpMail` to the operator's channel shape, and
`packages/operator/src/channels/smtp-email.ts` is the email channel that
`adaptersFromEnv` chooses when `QUICKSILVER_SMTP_HOST` and
`QUICKSILVER_SMTP_FROM` are set and the host transport is injected. When both
SMTP and the Resend settings are present, SMTP wins; the operator never picks a
provider the deployment did not choose.

The gateway and automations CLIs (`gateway-cli.ts`, `automations-cli.ts`) build
their adapters with `buildOperatorAdapters(env)`, so SMTP configuration alone is
enough: no manual injection. The module is resolved at runtime by specifier
(`@quicksilver/host/operator-mail` by default, override with
`QUICKSILVER_SMTP_TRANSPORT`), which keeps the dependency one-way: the operator
does not import the host package, and the host never imports operator internals.
The keys are `QUICKSILVER_SMTP_HOST`, `QUICKSILVER_SMTP_USERNAME`,
`QUICKSILVER_SMTP_PASSWORD`, `QUICKSILVER_SMTP_FROM`, `QUICKSILVER_SMTP_RECIPIENTS`,
and optionally `QUICKSILVER_SMTP_PORT` (465 or 587) and `QUICKSILVER_SMTP_MODE`.
A configured transport that cannot be loaded refuses with an actionable error;
operator mail never falls back to a vendor silently.

A drafted communication is sent only after a human approves it.
`CommunicationsDispatcher` refuses an email whose status is not `approved`, an
`approved` status with no `approval` record, an approval with no valid
timestamp, and an approver equal to the recorded drafter. The channel then
checks the recipient against the allowlist and the subject and body bounds
before the transport is reached. `communications.test.ts` proves the SMTP submit
is never called for a draft, is called once for an approved draft with its
subject and id, and is never called for a recipient outside the allowlist;
`operator-mail.test.ts` proves the channel writes through the same scripted SMTP
conversation, refuses injection and an outside recipient before any connection,
and reports a transport failure as a failure. `channels/build.test.ts` drives the
CLI-built path with SMTP environment only: the adapter set contains the SMTP
channel, the default specifier resolves to the host module, a draft and an
approved status with no approval record never reach the transport, and an
approved one reaches it once with its subject and id. A live gateway process
started with only those SMTP variables logged `listening on email-smtp (email)`
and served the channel.

## Implemented: inbound mail

`packages/host/src/inbound.ts` reads one mailbox natively, with no vendor webhook
and no npm dependency. It speaks bounded IMAP over certificate-validated TLS
(greeting, `CAPABILITY`, `LOGIN`, `SELECT`, `UID SEARCH UNSEEN`, a literal
`UID FETCH BODY.PEEK[]`, `UID STORE +FLAGS (\\Seen)`, `LOGOUT`), parses MIME
(unfolded headers, RFC 2047 encoded words, nested multipart, base64 and
quoted-printable, attachments, bounded depth and part count), and groups messages
into threads from `References`/`In-Reply-To` with normalised subjects.

Inbound identity is deliberately weak: `senderIdentity` reports `verified: false`
unless the caller supplies a DKIM/SPF verifier, and no inbound header is ever
approval authority. A refused login, a truncated literal, an oversized reply or a
non-encrypted socket fails closed with a typed error that never contains the
password or the server's text. `inbound.test.ts` proves each of those with a
scripted IMAP server. Residual: IMAP only (no POP3), `AUTH PLAIN`/`LOGIN` only
(no OAuth SASL), DKIM/SPF delegated to the caller, and no real mailbox polled.

## Implemented: local model provisioning

`packages/host/src/local-model-install.ts` is the credential-free path from an
empty directory to a verified local runtime and model:

- a versioned manifest pins llama.cpp `b13171` and Qwen2.5-1.5B-Instruct
  `q4_k_m` for Linux x64 and arm64 with an exact size and SHA-256, and refuses an
  unpinned platform instead of downloading "latest";
- hardware detection refuses by name when the machine is below the pinned CPU,
  memory or free-disk floor, and refuses when free disk cannot be read;
- the download is checksum-verified before an atomic rename, keeps a `.part` file,
  resumes it with an HTTP `Range` request and refuses a `200` answer to a range
  request, a wrong `Content-Range` or a short read without leaving a file at the
  final path;
- `modelHealth` reports ready, absent, drifted or unsupported and never reports
  ready on a digest mismatch.

The suite runs against a loopback HTTP fixture, so it proves the refusals and the
resume path, not the publishers' bytes. The runtime is not extracted or executed
and no inference smoke run happens here (local planning keeps its dated P-017
evidence); detection covers CPU, memory and disk, not GPU/VRAM.

## Verified on a fresh clone (2026-12-16)

A clean sandbox cloned `origin/main` at `804fe3f` into an empty directory,
installed from the lockfile (`npm ci` with a fresh npm cache, exit 0), and ran
the native corpus rehearsal against an empty native database (`--root` pointed
at a directory with zero files):

```sh
npm ci
npm run native:rehearsal -- --root <empty-dir> --tenant default --report <dir>
```

The run printed 77 source records in 20 domains, every domain `=` its source
digest, no absent fields, the total digest
`sha256:36220d9aa3e8bd136673e2c93ac9b603d3aa77663e9c623d2ae52985f98bf061`,
an identical second run and passing tenant isolation, then wrote
`rehearsal-ce7f337053b2ea10`. The empty directory held 0 files before the run
and 114 after it. `npm run check:clean-install`, `npm run typecheck`,
`npm run build --workspace=@quicksilver/web`, `npm run audit:deps` and
`npm run verify` (1980/1980 tests) also passed in that clone. The same evidence
includes the local asset manifest and tombstone reconciliation runs; see
[clean-install and rehearsal evidence](../ci-status/2026-12-16-clean-install-main.md).

See [current status](../CURRENT-STATUS.md) for the existing operational gaps.