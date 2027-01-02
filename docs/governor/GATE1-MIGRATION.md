# Gate 1 migration (step 3)

Status: implemented on `governor/storage-foundation` on top of commit
`4575de65757247f553d0a6ae9f62e1bc1186c4a1` and the uncommitted steps 2 through
5. Host startup classification, storage opening, process locking, and shutdown
are wired in `quicksilver/host/server.ts`. Gate 1 remains unaccepted.

## Paths

Accepted paths:

- `stateDir = <operatorDataDir ?? dataDir>/governor-state`
- target records: `<stateDir>/records/governor/<type>/<id>.json`
- target audit: `<stateDir>/governor-audit.jsonl`, `.head`,
  `.integrity-failures`
- receipt: `<stateDir>/gate1-migration.receipt.json`
- declaration: `<stateDir>/gate1-migration.input.json`
- staging: `<stateDir>/.migration-staging/<runId>/`

Source paths:

- records: `<dataDir>/governor/<type>/<id>.json`
- default audit: `<operatorDataDir ?? dataDir>/governor-audit.jsonl` (plus
  `.head` and `.integrity-failures`)
- external audit: the absolute path named in the declaration (its derived
  `.head` and `.integrity-failures` paths cannot be overridden)

## Non-destructive rules

Originals are never moved, deleted, overwritten, or discarded. Migration only
reads source files and writes new files under `stateDir`. On failure, refusal,
interruption, or rerun, originals stay intact.

Publish only renames staged files into absent final paths. If any target path
already exists, migration refuses. Partial target data and staging are left in
place and are never cleaned automatically. A complete valid receipt plus
validated target returns `already-migrated` and writes nothing.

## Declaration

The operator creates `<stateDir>/gate1-migration.input.json`. Migration reads
it before any source read or target write. Missing, malformed, unknown-field,
or invalid declarations are refused.

```json
{
  "schema": "gate1-migration-input-v1",
  "sourceAudit": { "kind": "default", "path": null },
  "quiescence": {
    "mode": "stopped-writer",
    "stoppedAt": "2027-01-01T12:00:00.000Z"
  }
}
```

External source:

```json
{
  "schema": "gate1-migration-input-v1",
  "sourceAudit": {
    "kind": "external",
    "path": "/absolute/path/to/governor-audit.jsonl"
  },
  "quiescence": {
    "mode": "exclusive-snapshot",
    "snapshotId": "snapshot-id"
  }
}
```

- `sourceAudit.kind`: `default` or `external`.
- `sourceAudit.path`: `null` or absent for `default`; an absolute path for
  `external`. The external path must exist, be a regular file, must not end in
  a symlink, and must not equal or lie inside `stateDir` or any target path.
- `quiescence.mode`: `stopped-writer` with `stoppedAt`, or
  `exclusive-snapshot` with `snapshotId`. Missing quiescence is refused.
- Unknown fields are refused. Target paths never come from this file.

The effective configured audit path must resolve to
`<stateDir>/governor-audit.jsonl`. A configured path anywhere else is refused
before copy. If no audit path is configured, the accepted target default
applies.

## Flow

1. Read and validate the declaration.
2. Refuse a configured audit path that differs from the target.
3. Check an existing receipt: valid complete receipt plus validated target
   returns `already-migrated`; anything else refuses. Target or staging data
   without a complete receipt refuses.
4. Read-only source pre-check: record tree validation (JSON, path binding,
   tenant `governor`, fields, timestamps, revision, token shape), audit chain
   and head verification with `verifyAuditReadOnly`, no source writes, no
   `.integrity-failures` append. Default source audit is absent only when log,
   head, and failure file are all absent.
5. Record source manifest 1: every entry under the source record root plus
   audit, head, and failure files (relative path, kind, size, mtime, SHA-256)
   and the read-only audit chain result.
6. Copy bytes only into staging.
7. Record source manifest 2 and compare with manifest 1.
8. Verify staging: byte length, SHA-256, parsed record tuple (`tenantId`, `type`,
   `id`, fields digest, `recordRev`, `createdAt`, `updatedAt`), staged audit
   bytes, chain, entry count, head sequence, head hash.
9. Record source manifest 3, compare with manifest 1, and run the final
   read-only source audit check before publish.
10. Publish by renaming into absent target paths and fsync `stateDir`.
11. Verify target bytes and chain.
12. Write the receipt durably: temp file in `stateDir`, fsync, rename, fsync
    `stateDir`. The receipt is the commit point.

Migration copies every valid record under `<dataDir>/governor/` for all
ontology types and refuses unknown type directories, unexpected files,
symlinks, malformed records, wrong tenant, or path-binding mismatches.

## Receipt

`gate1-migration.receipt.json` records: `markerVersion`, `status: "complete"`,
`runId`, `startedAt`, `completedAt`, `baselineCommit`, `sourcePaths`,
`targetPaths`, `counts` per record type, `records` (`{type,id,sha256}`),
`migrationInput` (`path`, `sha256`, `schema`), `sourceQuiescence`,
`sourceManifestSha256`, `auditConfig` (`configuredPathAtMigration`,
`acceptedTargetPath`, `sourceKind`, `declaredSourcePath`, `resolvedSourcePath`),
`sourceAudit` (`state`, paths, hashes, `entryCount`, `headSequence`,
`headHash`), `targetAudit` (paths, hashes), and `readOnlyVerification`
(`source` and `staged`). Source and target paths are separate fields and the
receipt has no secrets.

## Startup classification

`inspectGovernorMigrationState` reads only the receipt and target; it writes
nothing.

- `migrated`: complete receipt and target validates.
- `unmigrated`: source data exists, no receipt, no target data.
- `fresh`: no source data, no receipt, no target data.
- `ambiguous`: staging, invalid or incomplete receipt, target data without a
  complete receipt, or complete receipt with a mismatched target.

Target validation after migration accepts a later governed write: a changed
record must carry a valid fields-matching `appliedWrite` token, and an appended
audit log must still verify with the receipt head entry present in its chain.
Missing baseline records, unrelated target files, and mismatches without a
governed token refuse.

## Command

```text
QUICKSILVER_NATIVE_CONFIG=/path/to/host.json npm run governor:migrate
```

Exit 0 on `migrated` or `already-migrated`; exit 1 on refusal or failure.

## Limits and deviations

- Source quiescence is operator-backed. No legacy writer lock or barrier
  exists. Manifest comparison detects overlapping changes during the migration
  window only.
- The declaration quiescence object shape (`stopped-writer` + `stoppedAt`, or
  `exclusive-snapshot` + `snapshotId`) is an implementation choice; the
  accepted proposal required a recorded mode but did not fix its field names.
- `verifyAuditReadOnly` was added in `audit.ts` for migration and has no
  constructor or failure-file side effects.
- Migration does not acquire the target `governor.lock`; Step 5 host startup
  performs refusal, opens storage under that lock, and shutdown releases it.
- Empty staging directories are left after a successful run; no cleanup is
  performed. Rerun and startup classify the state by the complete receipt
  first.
- A later integrity-failure append to the target failure file is not accepted
  by receipt validation; audit failure states fail closed and need offline
  resolution.
- Linux-only behavior of the underlying storage lock and hardened failure-file
  writer still applies. Migration itself is not platform-gated.
