# Fresh-clone verification of main at 89a6dcb (2026-12-21)

The five native store migrations, the native decision, entity, operator and
shadow domains, the Studio/seeding replacement, both migration rehearsals and
the clean-install gate were verified from a fresh clone of `origin/main` at
`89a6dcb80e6f92c093107e2a635211340fbfae84` on 2026-12-21. The clone was made
into `/tmp/qs-mission-proof`. Local `main`, local `origin/main` and remote
`refs/heads/main` matched that commit. The clone had no `.env` files and no
`node_modules` directory before the run. The commands ran with Node 22.24.0 and
npm 11.19.1. This is local fresh-clone evidence, not a GitHub Actions run.

## Fresh-clone install and gates

| Command | Observed result |
|---|---|
| `npm ci` | Exit 0. Added 210 packages, audited 227 packages in 11s, and found 0 vulnerabilities. |
| Focused mission test run | Exit 0. `# tests 231`, `# pass 231`, `# fail 0`, `# skipped 0`. The run covered the five native stores, decision lifecycle, entity directory, operator queue/calendar/reviews and dashboard/inbox read models, host shadow store, Studio/seeding replacement, and rehearsal/runbook handoffs. |
| `npm run verify` | Exit 0. `VERIFY PASSED: 1994/1994 tests passed; type checks passed.` Both rehearsal stages ran inside the chain and printed their pass lines. |
| `npm run check:clean-install` | Exit 0. `CLEAN INSTALL CHECK PASSED: \`npm run dev\` starts with zero external configuration.` |

The `npm ci` command printed an `esbuild@0.28.2` postinstall warning because the
install script is not covered by `allowScripts`. The install still exited 0, and
the tests and type checks passed.

## Native seed rehearsal counts and digests

The fresh clone ran:

```sh
npm run native:rehearsal -- --root /tmp/qs-proof-rehearsal --tenant default --report /tmp/qs-proof-report
```

Observed summary:

```text
corpus: 77 source records in 20 domains
first import: 62 writes, 0 already matched, 0 drifted
total: 77 records, digest sha256:96b796a4f8847af5156da8130b2eb3b7d26cf0de80eff4a541760c9d2c39b0bf
absent fields: none across 20 domains
second run: identical counts and digests (idempotent, no duplicates); 0 writes, 62 already matched, 0 drifted
tenant isolation: second tenant matches under namespaced ids, primary unchanged; third tenant empty
sanity: no Sanity client, GROQ or write token in the rehearsal or seed path
report: rehearsal-24bbd04619f90223 written for default
NATIVE CORPUS REHEARSAL OK: 20 domains, 77 records, digest sha256:96b796a4f8847af5156da8130b2eb3b7d26cf0de80eff4a541760c9d2c39b0bf, absent fields: 0.
```

Per-domain counts and digests, with source and rehearsal matching on every row:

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
| `decisions` | 3 | `8b27cf49b0888fc10cb1c6c19fb25717b52bd9ee95eda7c6ca364701614a32e1` |
| `decision.policy-snapshots` | 3 | `31b6957f5132538b635dc9492311ce7986daeb61ec319b92075920f51b47ba08` |
| `decision.approvals` | 2 | `1528a525e878330317210d0164c8bc58634cffea0420bfaa1c8c83b0f12ee897` |
| `decision.audit` | 9 | `acad40000959a1d61041716f5ac8c2912d8d0f21c88c6760aa7b2e0fdef78696` |
| `decision.rollbacks` | 1 | `9aa28721614076530feb2cce1a55f7ea577aece7ea0ab274df508c2958400963` |
| `decision.process-definitions` | 1 | `eece0afc03bb2cf0d4532943721f452dd3694df8d9c3804c7735021c3bccf5c2` |
| `operator.commitments` | 1 | `5e7758c48a46eac21b69a1bff13ce17059f4363c8c552f2a513b1ba7630077e3` |
| `operator.scheduled-items` | 1 | `ed0b5d677805ae7b6bcaf38ada7acdcab645b839812bb6b32b086ebe4551d909` |
| `operator.reviews` | 1 | `d434629b6741639c82f78554b01e48368ed566fe3b5bd8a5af8ad7cab1e0e1e6` |
| `operator.metrics` | 1 | `9ec2966a2386652d4afb7802e363d6bc3c22d44aa6c0daab5f41a05e3524a21a` |
| `operator.experiments` | 1 | `a9c1c0ec3eec42899245d78fc71b2c8b1780e2f6019688bf067be7a50bf99d70` |
| `host.shadow` | 1 | `ff937e59bc8581dd97dfa8d97ef7b52518be890dfc5d90fafc52ffb3fd8a0340` |
| **Total** | **77** | `96b796a4f8847af5156da8130b2eb3b7d26cf0de80eff4a541760c9d2c39b0bf` |

## Legacy Sanity fixture rehearsal counts and digests

The fresh clone ran:

```sh
npm run native:rehearsal:legacy -- --root /tmp/qs-proof-legacy --tenant default
```

Observed summary:

```text
legacy export: /tmp/qs-mission-proof/scripts/fixtures/legacy-sanity-export.jsonl
source records: 67 documents in 21 domains
asset documents excluded: 2
production cases: 2 drafts (2 stored separately, 2 published pairs), 6 asset references (0 retained in native fields), deletion/restoration evidence on 1 record(s) (1 preserved)
import: 67 writes, 0 already matched, 0 drifted
total: 80 records, digest sha256:053e29d106b296d542d691aba80aa6ad3d6929ee8b9fff98c9bd0466aa101373
absent fields: none across 21 domains
LEGACY SANITY REHEARSAL OK: 21 domains, 80 records, digest sha256:053e29d106b296d542d691aba80aa6ad3d6929ee8b9fff98c9bd0466aa101373, absent fields: 0.
```

Per-domain counts and digests, with legacy and native matching on every row:

| Domain | Records | Content digest (SHA-256) |
|---|---:|---|
| `decisions` | 3 | `05dab9f0ad6cc2d4683c373e70c953ce865fae8c8ce29b4aa639ceffcfba66e3` |
| `decision.policy-snapshots` | 4 | `69f1e2d3e9299863938757ebdb3c2ced2b08e2d7bb3939a6c6b6ce69fdac0011` |
| `decision.approvals` | 2 | `2c80b93855d9b396666ccc30b41e47c3c669ab0ec0daa2fc98e5432f0449a023` |
| `decision.audit` | 6 | `7e85556948c8510dae9459f7add79f66fa1cd7fb45e8922b054d0559d1d314a6` |
| `decision.rollbacks` | 1 | `90fd12d209e5397ca539595aa26670c90786e3c60ad1157e859540530d0a877d` |
| `decision.process-definitions` | 1 | `eece0afc03bb2cf0d4532943721f452dd3694df8d9c3804c7735021c3bccf5c2` |
| `entities` | 19 | `a7e91af04d0b883b92a5099d21960f0411f4b3c6f5252f167f582771c263b9fb` |
| `content.seed.organization` | 1 | `84e7d562ed44e2802355aa4685d0a7f67aeadf5687fd76a913d3c4c38eb2fcee` |
| `content.seed.capabilities` | 10 | `5c17f9a6948f0d6fdf6ed9d1e446ba86e9eee02dfa4e693000200b1da03b0d0f` |
| `content.seed.policies` | 6 | `7e79274bb183d8aafbbfe03cfbe7366fb9c05ad15b1a8f09eafd7b386b5ec74f` |
| `content.seed.departments` | 6 | `273429efae1333c6a299fa1a94b1c3fca0ddca320e597795c7b6712cf300fdb7` |
| `content.seed.objectives` | 3 | `47fed1fd8caf0ca9fa7fe24bf8de241b5574a6effaba6f905688c014b4e6a869` |
| `content.seed.workflows` | 2 | `813756b46ccc1c1f149a47f19b6bf2a8955e6e0e4c45ccc85a6ad1c1721762d7` |
| `content.seed.evidence` | 6 | `64b4cc4898feb2f123283af74a2d97b16fbf19b810a6a351b021dafa770de454` |
| `content.records.contacts` | 3 | `46f57d37c5535019e114895a80ba1a6ec8e81cb9a002ac59aa7da6a4972dc47a` |
| `content.records.commitments` | 1 | `c366de6052d54ab5f025f9ac23ccd0068940d27c1c13a1d9ce0b0dc575431295` |
| `content.records.scheduled-items` | 1 | `c7acfeda512eacfe2d7543783bdcf0071d23f7aa501b6240838cf44233af840d` |
| `content.records.reviews` | 1 | `54f8fd0fd4082c1ba5088cc6369f6572b70c0ea88fc97e0520703a435d233aef` |
| `content.records.metrics` | 1 | `ee8319a531d725a83d9aa0909fd658630030a94a7e80b851e86b79910d9d14b6` |
| `content.records.content-reviews` | 1 | `6f1c842ea811cc2f1b665fed3df16d88e4a77fec528566ce717890985d9bd751` |
| `host.shadow` | 2 | `d37fb50e481ce60d948c8e38310d3d8362c0b12ed6136aa18b1a3d7aa3aadded` |
| **Total** | **80** | `053e29d106b296d542d691aba80aa6ad3d6929ee8b9fff98c9bd0466aa101373` |

## Verify gate

`npm run verify` ran both rehearsal wrappers on fresh temporary roots and
printed:

```text
NATIVE CORPUS REHEARSAL OK: 20 domains, 77 records, digest sha256:96b796a4f8847af5156da8130b2eb3b7d26cf0de80eff4a541760c9d2c39b0bf, absent fields: 0.
LEGACY SANITY REHEARSAL OK: 21 domains, 80 records, digest sha256:053e29d106b296d542d691aba80aa6ad3d6929ee8b9fff98c9bd0466aa101373, absent fields: 0.
VERIFY PASSED: 1994/1994 tests passed; type checks passed.
```

The chain exited 0. The legacy wrapper read the fixture at
`/tmp/qs-mission-proof/scripts/fixtures/legacy-sanity-export.jsonl`.

## Clean-install gate

`npm run check:clean-install` exited 0 and printed:

```text
> quicksilver@0.8.0 check:clean-install
> node scripts/clean-install-check.mjs

  ok    `npm run dev` starts only @quicksilver/web
  ok    console answered 200 at /, /sign-in, /api/auth/status from http://127.0.0.1:3000 with no configuration
  ok    native host answers /healthz and /readyz and writes/reads a native entity with no provider credential or Sanity configuration
  ok    Operator CLI answers --queue with no provider credential or Sanity configuration

CLEAN INSTALL CHECK PASSED: `npm run dev` starts with zero external configuration.
```

## Boundaries and residuals

- This proves lockfile installation, focused mission tests, both fixture-driven
  rehearsals, the full verify chain and the clean-install gate from a fresh clone
  of `main` at `89a6dcb`. It does not prove a real production Sanity export, live
  mailbox delivery (`email.live-delivery`), or GitHub Actions execution.
- `npm run check:clean-install` starts `next dev`, which modified
  `apps/web/next-env.d.ts` and created the untracked `apps/web/AGENTS.md` in the
  proof clone. The gate does not read that file as input. The project workspace
  stayed clean after verify.
- The fresh-clone logs are in `/tmp/qs-proof-*.log` and are not committed.
