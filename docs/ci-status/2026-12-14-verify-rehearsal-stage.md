# Verify runs the native migration rehearsal (2026-12-14)

Branch `freebuff/bee4c929c418d3f27a51f911`, base `main` `7826e74`.

The corpus rehearsal audits 19 stores and 61 records against the seed source,
but it used to run only by hand. A lost record or a changed field could pass
`npm run verify`. The rehearsal is now a verify stage:

- `scripts/native-rehearsal-verify.mjs` makes a fresh temporary root, runs the
  real rehearsal, prints its count and digest lines, and removes the root.
- `scripts/verify.mjs` fails the stage unless it exits 0 **and** prints
  `NATIVE CORPUS REHEARSAL OK`. Exit 0 alone is not enough: an empty or silent
  run also exits 0.
- `scripts/verify-outcome.test.mjs` proves a silent rehearsal stage cannot
  produce `VERIFY PASSED`, and that the chain still invokes it.

## Local gate

`npm run gate:local -- --no-install`, verbatim. Node 22.24.0, npm 11.19.1,
Go 1.22.12. The workspace had an ignored `.env.local`; it was moved aside for
the clean-install leg and put back afterwards.

```text

> quicksilver@0.8.0 gate:local
> node scripts/local-gate.mjs --no-install

local gate: tree 7826e74
runtime   : node 22.24.0 npm 11.19.1 go version go1.22.12 linux/amd64
checks    : verify, web-build, clean-install, dependency-audit, parity, native-c1, native-c2, go-vet, go-test, go-build, python-sdk

>>> verify


=== local gate summary ===
PASS  verify             114.7s
PASS  web-build          3.4s
PASS  clean-install      11.6s
PASS  dependency-audit   11.1s
PASS  parity             10.0s
PASS  native-c1          1.6s
PASS  native-c2          0.5s
PASS  go-vet             0.1s
PASS  go-test            0.1s
PASS  go-build           0.1s
PASS  python-sdk         0.7s

GATE PASSED
Not covered by any of this: the windows-latest verify leg, the Vercel preview build, and review.
```

## Rehearsal stage inside verify

Excerpt of `npm run verify` at the new stage. The full log is 475 KB, so it is
not committed; this is the stage output verbatim.

```text
==> Native migration rehearsal (counts and digests) (npm run native:rehearsal:verify)

> quicksilver@0.8.0 native:rehearsal:verify
> node scripts/native-rehearsal-verify.mjs

NATIVE CORPUS REHEARSAL
root: /tmp/qs-native-rehearsal-FwddN3
tenant: tenant-rehearsal
corpus: 61 source records in 19 domains
first import: 60 writes, 0 already matched, 0 drifted
domain organization: source 1, rehearsal 1, digest sha256:84e7d562ed44e2802355aa4685d0a7f67aeadf5687fd76a913d3c4c38eb2fcee = source sha256:84e7d562ed44e2802355aa4685d0a7f67aeadf5687fd76a913d3c4c38eb2fcee
domain capabilities: source 10, rehearsal 10, digest sha256:5c17f9a6948f0d6fdf6ed9d1e446ba86e9eee02dfa4e693000200b1da03b0d0f = source sha256:5c17f9a6948f0d6fdf6ed9d1e446ba86e9eee02dfa4e693000200b1da03b0d0f
domain policies: source 6, rehearsal 6, digest sha256:7e79274bb183d8aafbbfe03cfbe7366fb9c05ad15b1a8f09eafd7b386b5ec74f = source sha256:7e79274bb183d8aafbbfe03cfbe7366fb9c05ad15b1a8f09eafd7b386b5ec74f
domain entities: source 18, rehearsal 18, digest sha256:4ba75eb26bb8060a8bacb6a746260c9c1950fad09ddbf5ef787c89fbb7190d64 = source sha256:4ba75eb26bb8060a8bacb6a746260c9c1950fad09ddbf5ef787c89fbb7190d64
domain departments: source 6, rehearsal 6, digest sha256:273429efae1333c6a299fa1a94b1c3fca0ddca320e597795c7b6712cf300fdb7 = source sha256:273429efae1333c6a299fa1a94b1c3fca0ddca320e597795c7b6712cf300fdb7
domain objectives: source 3, rehearsal 3, digest sha256:47fed1fd8caf0ca9fa7fe24bf8de241b5574a6effaba6f905688c014b4e6a869 = source sha256:47fed1fd8caf0ca9fa7fe24bf8de241b5574a6effaba6f905688c014b4e6a869
domain workflows: source 2, rehearsal 2, digest sha256:813756b46ccc1c1f149a47f19b6bf2a8955e6e0e4c45ccc85a6ad1c1721762d7 = source sha256:813756b46ccc1c1f149a47f19b6bf2a8955e6e0e4c45ccc85a6ad1c1721762d7
domain evidence: source 6, rehearsal 6, digest sha256:64b4cc4898feb2f123283af74a2d97b16fbf19b810a6a351b021dafa770de454 = source sha256:64b4cc4898feb2f123283af74a2d97b16fbf19b810a6a351b021dafa770de454
domain decisions: source 1, rehearsal 1, digest sha256:ed40d6925e111ee06f20158cd1e17ee36e57c72dca294336e7b82a89dbb8f73f = source sha256:ed40d6925e111ee06f20158cd1e17ee36e57c72dca294336e7b82a89dbb8f73f
domain decision.policy-snapshots: source 2, rehearsal 2, digest sha256:5ca65250af0541894ed25c966703e00091fe8cdc159141f12abdafdf7a9f40a4 = source sha256:5ca65250af0541894ed25c966703e00091fe8cdc159141f12abdafdf7a9f40a4
domain decision.approvals: source 0, rehearsal 0, digest sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945 = source sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945
domain decision.audit: source 0, rehearsal 0, digest sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945 = source sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945
domain decision.rollbacks: source 0, rehearsal 0, digest sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945 = source sha256:4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945
domain operator.commitments: source 1, rehearsal 1, digest sha256:5e7758c48a46eac21b69a1bff13ce17059f4363c8c552f2a513b1ba7630077e3 = source sha256:5e7758c48a46eac21b69a1bff13ce17059f4363c8c552f2a513b1ba7630077e3
domain operator.scheduled-items: source 1, rehearsal 1, digest sha256:ed0b5d677805ae7b6bcaf38ada7acdcab645b839812bb6b32b086ebe4551d909 = source sha256:ed0b5d677805ae7b6bcaf38ada7acdcab645b839812bb6b32b086ebe4551d909
domain operator.reviews: source 1, rehearsal 1, digest sha256:d434629b6741639c82f78554b01e48368ed566fe3b5bd8a5af8ad7cab1e0e1e6 = source sha256:d434629b6741639c82f78554b01e48368ed566fe3b5bd8a5af8ad7cab1e0e1e6
domain operator.metrics: source 1, rehearsal 1, digest sha256:9ec2966a2386652d4afb7802e363d6bc3c22d44aa6c0daab5f41a05e3524a21a = source sha256:9ec2966a2386652d4afb7802e363d6bc3c22d44aa6c0daab5f41a05e3524a21a
domain operator.experiments: source 1, rehearsal 1, digest sha256:a9c1c0ec3eec42899245d78fc71b2c8b1780e2f6019688bf067be7a50bf99d70 = source sha256:a9c1c0ec3eec42899245d78fc71b2c8b1780e2f6019688bf067be7a50bf99d70
domain host.shadow: source 1, rehearsal 1, digest sha256:ff937e59bc8581dd97dfa8d97ef7b52518be890dfc5d90fafc52ffb3fd8a0340 = source sha256:ff937e59bc8581dd97dfa8d97ef7b52518be890dfc5d90fafc52ffb3fd8a0340
total: 61 records, digest sha256:031fbcd0aff2f201453a3b2ce86128ddca33e699ab02e0567bd4f25fb39e72e2
absent fields: none across 19 domains
second run: identical counts and digests (idempotent, no duplicates); 0 writes, 60 already matched, 0 drifted
tenant isolation: second tenant matches under namespaced ids, primary unchanged; third tenant empty
sanity: no Sanity client, GROQ or write token in the rehearsal or seed path

NATIVE CORPUS REHEARSAL OK: 19 domains, 61 records, digest sha256:031fbcd0aff2f201453a3b2ce86128ddca33e699ab02e0567bd4f25fb39e72e2, absent fields: 0.

```

`npm run verify` then printed `VERIFY PASSED: 1926/1926 tests passed; type
checks passed.` (1920 before this change; the 6 new tests are 5 in
`scripts/native-rehearsal-verify.test.mjs` and 1 in `verify-outcome.test.mjs`).

The gate log is also at `artifacts/verify-chain-gate.log` in the working
directory. It is not committed because `.gitignore` excludes `*.log`.

## Not covered

GitHub Actions does not start jobs for this repository (billing lock), so no
Actions run exists for this branch. The Windows verify leg and the Vercel
preview build did not run locally.
