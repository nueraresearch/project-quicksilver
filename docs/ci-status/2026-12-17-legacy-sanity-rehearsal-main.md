# Legacy Sanity rehearsal and clean-install evidence on main (2026-12-17)

The legacy Sanity export rehearsal is on `main` at
`ba00ee19e4b7242137bec075f6e416df85c22c30`
(`feat(rehearsal): prove legacy Sanity export parity in native stores`), and it
is a verify stage. The clean-install gate ran from a fresh clone of
`origin/main` checked out at that exact tip into
`/tmp/qs-clean-install-legacy` on 2026-12-17. `git ls-remote origin
refs/heads/main` matched the local commit. The clone had no `.env` files and no
tracked or untracked changes before the run. The commands ran with Node 22.24.0
and npm 11.19.1.

## Fresh-clone install and gates

| Command | Observed result |
|---|---|
| `npm ci` | Exit 0. Added 210 packages from the lockfile. |
| `npm run verify` | Exit 0. `VERIFY PASSED: 1989/1989 tests passed; type checks passed.` The chain includes the legacy Sanity rehearsal stage and requires its pass line. |
| `npm run build --workspace=@quicksilver/web` | Exit 0. Next.js 16.5.0 built the console routes, including `/rehearsal`, `/operator/queue`, `/shadow` and `/content`. |
| `npm run check:clean-install` | Exit 0. `CLEAN INSTALL CHECK PASSED: \`npm run dev\` starts with zero external configuration.` The console answered 200 at `/`, `/sign-in` and `/api/auth/status`; the native host answered `/healthz` and `/readyz` and wrote and read one native entity; the Operator CLI answered `--queue`. |

The fresh-clone verify log is 496 KB, so it is not committed. The verify stage
for the legacy rehearsal printed the following, verbatim:

```text
==> Legacy Sanity export migration rehearsal (counts and digests) (npm run native:rehearsal:legacy:verify)

> quicksilver@0.8.0 native:rehearsal:legacy:verify
> node scripts/native-legacy-rehearsal-verify.mjs

legacy export: /tmp/qs-clean-install-legacy/scripts/fixtures/legacy-sanity-export.jsonl
source records: 64 documents in 21 domains
import: 64 writes, 0 already matched, 0 drifted
total: 77 records, digest sha256:42a3de36676e3dc3884aa3efee699d0508a444113faff5a948816553f7afae7f
absent fields: none across 21 domains

LEGACY SANITY REHEARSAL OK: 21 domains, 77 records, digest sha256:42a3de36676e3dc3884aa3efee699d0508a444113faff5a948816553f7afae7f, absent fields: 0.
```

The `native:rehearsal:legacy:verify` wrapper made a fresh temporary root for the
run and removed it afterwards.

## Legacy Sanity rehearsal counts and digests

The rehearsal read the checked-in fixture
`scripts/fixtures/legacy-sanity-export.jsonl`: 64 Sanity-shaped documents. It
mapped them independently to the native decision lifecycle, ontology
repository, C1 repositories and host shadow store, read the records back from
disk, and compared count and SHA-256 content digest for each of 21 domains. Both
sides matched on every domain:

| Domain | Legacy | Native | Content digest (SHA-256) |
|---|---:|---:|---|
| `decisions` | 3 | 3 | `05dab9f0ad6cc2d4683c373e70c953ce865fae8c8ce29b4aa639ceffcfba66e3` |
| `decision.policy-snapshots` | 4 | 4 | `69f1e2d3e9299863938757ebdb3c2ced2b08e2d7bb3939a6c6b6ce69fdac0011` |
| `decision.approvals` | 2 | 2 | `2c80b93855d9b396666ccc30b41e47c3c669ab0ec0daa2fc98e5432f0449a023` |
| `decision.audit` | 6 | 6 | `7e85556948c8510dae9459f7add79f66fa1cd7fb45e8922b054d0559d1d314a6` |
| `decision.rollbacks` | 1 | 1 | `90fd12d209e5397ca539595aa26670c90786e3c60ad1157e859540530d0a877d` |
| `decision.process-definitions` | 1 | 1 | `eece0afc03bb2cf0d4532943721f452dd3694df8d9c3804c7735021c3bccf5c2` |
| `entities` | 18 | 18 | `4ba75eb26bb8060a8bacb6a746260c9c1950fad09ddbf5ef787c89fbb7190d64` |
| `content.seed.organization` | 1 | 1 | `84e7d562ed44e2802355aa4685d0a7f67aeadf5687fd76a913d3c4c38eb2fcee` |
| `content.seed.capabilities` | 10 | 10 | `5c17f9a6948f0d6fdf6ed9d1e446ba86e9eee02dfa4e693000200b1da03b0d0f` |
| `content.seed.policies` | 6 | 6 | `7e79274bb183d8aafbbfe03cfbe7366fb9c05ad15b1a8f09eafd7b386b5ec74f` |
| `content.seed.departments` | 6 | 6 | `273429efae1333c6a299fa1a94b1c3fca0ddca320e597795c7b6712cf300fdb7` |
| `content.seed.objectives` | 3 | 3 | `47fed1fd8caf0ca9fa7fe24bf8de241b5574a6effaba6f905688c014b4e6a869` |
| `content.seed.workflows` | 2 | 2 | `813756b46ccc1c1f149a47f19b6bf2a8955e6e0e4c45ccc85a6ad1c1721762d7` |
| `content.seed.evidence` | 6 | 6 | `64b4cc4898feb2f123283af74a2d97b16fbf19b810a6a351b021dafa770de454` |
| `content.records.contacts` | 1 | 1 | `3c52cef383f574fa0220e2ffe5d058602c262c71a9b5bb8f2996e275b159f2f6` |
| `content.records.commitments` | 1 | 1 | `98629d74bb0e00940cf2f550dabf5e4e75ed7341ad8d819f8a5fff985b9a100f` |
| `content.records.scheduled-items` | 1 | 1 | `c7acfeda512eacfe2d7543783bdcf0071d23f7aa501b6240838cf44233af840d` |
| `content.records.reviews` | 1 | 1 | `54f8fd0fd4082c1ba5088cc6369f6572b70c0ea88fc97e0520703a435d233aef` |
| `content.records.metrics` | 1 | 1 | `ee8319a531d725a83d9aa0909fd658630030a94a7e80b851e86b79910d9d14b6` |
| `content.records.content-reviews` | 1 | 1 | `6f1c842ea811cc2f1b665fed3df16d88e4a77fec528566ce717890985d9bd751` |
| `host.shadow` | 2 | 2 | `d37fb50e481ce60d948c8e38310d3d8362c0b12ed6136aa18b1a3d7aa3aadded` |
| **Total** | **77** | **77** | `42a3de36676e3dc3884aa3efee699d0508a444113faff5a948816553f7afae7f` |

The first import on the fresh root made 64 writes and reported 0 drifted
records. A second run over the same store made 0 writes and reported 64
already matched, with the same counts and digests. Drift, malformed input,
missing export, legacy-selector and verify-wrapper tests in
`scripts/native-legacy-migration-rehearsal.test.mjs` passed as part of
`npm run parity:test` and `npm run verify`.

## Boundaries and residuals

- This proves parity for the checked-in legacy fixture shape, not for a real
  production Sanity export. A real export has not been supplied or rehearsed
  yet. `npm run native:rehearsal:legacy -- --source <export.jsonl>` accepts one
  and fails closed when the path is missing. No Sanity credential was configured
  or needed.
- The rehearsal is wired into `npm run verify` as a stage that requires both
  exit 0 and the `LEGACY SANITY REHEARSAL OK` line.
- `npm run native:gate` still reports `email.live-delivery` as the one open core
  row, because it needs a real mailbox.
- `npm run check:clean-install` starts `next dev`, which modified
  `apps/web/next-env.d.ts` and created the untracked `apps/web/AGENTS.md` in the
  clone. The gate does not read that file as input.
