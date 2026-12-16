# Clean install and rehearsal evidence on main (2026-12-16)

The final clean-install gate ran from a fresh clone of `origin/main` checked
out at `555251ac4206e4dd590ed6a3da2ed6abb8e0f588` into
`/tmp/qs-clean-install-final` on 2026-12-16. The full gate was rerun there,
including `npm run verify` and the empty-database migration rehearsal. The
clone had no `.env` files, no tracked changes, and no untracked files before
the run. The commands ran with Node 22.24.0, npm 11.19.1, and Go 1.22.12.

## Install and gates

| Command | Observed result |
|---|---|
| `npm ci --cache /tmp/qs-clean-install-final-cache` | Exit 0. Added 1178 packages, audited 1195 packages in 40s. |
| `npm run check:clean-install` | Exit 0. Console answered 200 at `/`, `/sign-in`, `/api/auth/status`; native host answered `/healthz` and `/readyz` and wrote/read one entity; operator CLI answered `--queue`; Studio refused and named the zero-config console. |
| `npm run typecheck` | Exit 0 across all workspaces and `quicksilver`. |
| `npm run build --workspace=@quicksilver/web` | Exit 0. Next.js 16.5.0 built all 24 pages and routes. |
| `npm run audit:deps` | Exit 0. 28 advisories reported; 0 runtime high/critical blockers; 0 advisories without a recorded decision. |
| `npm run verify` | Exit 0. `VERIFY PASSED: 1980/1980 tests passed; type checks passed.` The chain includes `native:rehearsal:verify`. |
| `python3 -m unittest discover -s packages/sdk-python/tests` | Exit 0. |
| `go vet ./...`, `go test -v -timeout=2m ./...`, `go build ./...` in `packages/sdk-go` | Exit 0 each at `555251ac4206e4dd590ed6a3da2ed6abb8e0f588` with Go 1.22.12. All 7 top-level tests and all subtests passed. |
| `QUICKSILVER_NATIVE_DATA_DIR=/tmp/qs-final-seed QUICKSILVER_TENANT_ID=default npm run seed` | Exit 0. Seeded 53 native records: organization 1, capabilities 10, policies 6, entities 18, departments 6, objectives 3, workflows 2, evidence 6, decisions 1. Wrote 53 files into an empty directory. |

## Native migration rehearsal

Command run from the fresh clone against an empty root (0 files before the
run):

```sh
npm run native:rehearsal -- --root /tmp/qs-final-db --tenant default --report /tmp/qs-final-report
```

Observed summary:

```text
corpus: 77 source records in 20 domains
first import: 62 writes, 0 already matched, 0 drifted
total: 77 records, digest sha256:36220d9aa3e8bd136673e2c93ac9b603d3aa77663e9c623d2ae52985f98bf061
absent fields: none across 20 domains
second run: identical counts and digests (idempotent, no duplicates); 0 writes, 62 already matched, 0 drifted
tenant isolation: second tenant matches under namespaced ids, primary unchanged; third tenant empty
report: rehearsal-ce7f337053b2ea10 written for default
NATIVE CORPUS REHEARSAL OK: 20 domains, 77 records, digest sha256:36220d9aa3e8bd136673e2c93ac9b603d3aa77663e9c623d2ae52985f98bf061, absent fields: 0.
```

Per-store counts and digests (both sides matched for every store):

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

The empty root held 0 files before the run and 114 after it. The report was
written as
`rehearsal-reports/default/rehearsal-ce7f337053b2ea10.json`.

## Asset manifest path

This run used the real PNG files in `docs/images/` as the binaries and the real
migrated seed entity ids from the rehearsal root as content records:

- `image-architecture` (`architecture.png`, 188036 bytes, SHA-256
  `89e2ac11097368bceadf046cf2e01b133849578bdd199e4c1412c00b3f38f2df`)
- `image-console` (`console.png`, 31808 bytes, SHA-256
  `5cba462645d14b5d6d8af8ebef883162dd17aad9583b65bb8a33af083c90d348`)
- `image-cover` (`cover.png`, 176902 bytes, SHA-256
  `7c3cfcddac0262702dd4e19d74c588d6dc012dfa5b0848072941e36dfe5e0f1d`)

```sh
node scripts/native-cms-asset-manifest.mjs build \
  --assets /tmp/qs-tools-evidence/asset-documents.json \
  --content /tmp/qs-tools-evidence/source-raw.jsonl \
  --binaries /tmp/qs-tools-evidence/binaries \
  --out /tmp/qs-final-assets-manifest.json
node scripts/native-cms-asset-manifest.mjs verify \
  --manifest /tmp/qs-final-assets-manifest.json \
  --binaries /tmp/qs-tools-evidence/binaries \
  --content /tmp/qs-tools-evidence/source-raw.jsonl
```

Observed results:

```text
ASSET MANIFEST OK: 3 assets, 396746 bytes, digest sha256:cfa796ac89523d9b183236296bb76f7188b3bbcb9cb20e432b656f07a219dc2a.
ASSET MANIFEST VERIFY OK: 3 assets, digest sha256:cfa796ac89523d9b183236296bb76f7188b3bbcb9cb20e432b656f07a219dc2a.
```

Manifest summary: asset count 3, total bytes 396746, all `sanity.imageAsset`,
all `active`, all `image/png`, all tenant `default`, active references 4,
tombstoned references 0, unresolved tenants 0, duplicate/unresolved/hash/binary
failures 0.

## Tombstone reconciliation path

This run used migrated seed records from the fresh rehearsal root as baseline
and current records (`entity-cnc-1`, `entity-cnc-2`, `entity-cnc-3`,
`entity-amara-okafor`, `entity-apex-hydraulics`) with local deletion, creation,
tombstone and restore-audit evidence:

```sh
node scripts/native-cms-tombstone-reconcile.mjs reconcile \
  --baseline /tmp/qs-tools-evidence/baseline.jsonl \
  --current /tmp/qs-tools-evidence/current.jsonl \
  --deletions /tmp/qs-tools-evidence/deletions.jsonl \
  --creations /tmp/qs-tools-evidence/creations.jsonl \
  --tombstones /tmp/qs-tools-evidence/tombstones.jsonl \
  --audit /tmp/qs-tools-evidence/audit.jsonl \
  --scope /tmp/qs-tools-evidence/scope.json \
  --current-scope /tmp/qs-tools-evidence/scope.json \
  --json
```

Observed counts (exit 0, `"ok": true`, `"blockerTotal": 0`):

- baseline: 3 records; current: 3 records.
- deletions: 4 total, 3 eligible, 1 pre-baseline excluded.
- creations: 2 records.
- tombstones: 4 events across 3 keys; latest states deleted 2, restored 1.
- classifications: active 1, created 1, deleted 1, created_then_deleted 1,
  restored 1, pre_baseline 1.
- blockers: all 0 (unexplained missing, unexpected deletions, restored missing,
  restore audit mismatches, resurrected, tombstone mismatches, changed,
  unexplained extras, creation gaps, duplicate tombstones, scope excluded,
  cross-tenant).

Record and evidence digests:

| Document | Digest | Value |
|---|---|---|
| `entity-cnc-2` | `preDeleteDigest` | `7503465509825f0bc8a87da6e431a315a7169a0d8c0c9a10bb1e2515f63493c6` |
| `entity-cnc-2` | `tombstoneDigest` | `d736bb2222ce63126a461e94b64213d3812ae9c546564c3959bbb430cecee239` |
| `entity-cnc-3` | `preDeleteDigest` | `27e9e87b02201315b45db0963a30179effca999d2391ee7efe6d8ef53224446b` |
| `entity-cnc-3` | `tombstoneDigest` | `169c0be8e2ba6ea5e207ffb8a22506bee0ab4bb447e70f95d1107f3a4a5499f3` |
| `entity-cnc-3` | `restoredDigest` | `ae92466d86811927aa4004a9a89ca119a07b468dc389e954508af5684c88bec8` |
| `entity-cnc-3` | `restoredTombstoneDigest` | `54a4e59d9d6dea448a695110e96cf733d57047de8cffadd2b30e8636341326dd` |
| `entity-amara-okafor` | `initialDigest` | `b29459f1b19f5b03f00b6b88ae5c4b91e603256e267af807c1f6ad0ed88329ba` |
| `entity-amara-okafor` | `tombstoneDigest` | `bcd4f534333ed8e5e6bea9b2a33391d37f682d822371348012a161c0dabd6f3e` |

## Boundaries and residuals

- The asset and tombstone runs use local rehearsal fixtures built from main's
  real migrated seed records and repository images. They do not prove a live
  Sanity export; no Sanity credential was configured or needed.
- `npm run native:gate` still exits 1 for the one content capability outside this
  work: `email.live-delivery` needs a real mailbox. Its output is `core: 26
  (native 25, partial 0, absent 1)`.
- `npm run build` (all workspaces) exits 1 at `@quicksilver/studio` without
  `SANITY_STUDIO_PROJECT_ID`, as documented in `CONTRIBUTING.md`. The
  credential-free `@quicksilver/web` build passes.
- `npm run check:clean-install` starts `next dev`, which creates the untracked
  `apps/web/AGENTS.md` file. No untracked file existed before the run and the
  gate does not read that file as input.
