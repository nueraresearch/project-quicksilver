# Governor storage foundation

Baseline for this stage: `8eadecbc8be47a24d44a34131721f990e499c05b` (`8eadecb`).
Branch: `governor/storage-foundation`.
Scope: storage foundation only. Later stages are not implemented.

## Explicit decisions from Jeremy's consolidated design acceptance review

These are Jeremy's decisions, recorded here as requested. They are not agent
recommendations and are not implemented in this stage except where the storage
design requires an interface.

1. Assertion signing: Ed25519, with the private key only in the trusted console
   and the public verification key only in the Quicksilver host. Use a key
   identifier, explicit rotation and revocation. Reject expired, malformed,
   wrong-signature, and revoked-key assertions. No shared-secret signing
   fallback. Ordinary callers cannot manufacture trusted identities, roles, or
   authority assertions. Document trusted-console/private-key compromise.
   **Not implemented in this stage.**
2. Preconditions: declared-only for Gate 1. Distinguish proposer declarations,
   supporting evidence, assessed evidence, and independently verified
   conditions. A declaration must never be shown as independently verified. No
   numeric proof or confidence score in Gate 1. Future evidence profiles and
   scoring are out of scope. **Not implemented in this stage.**
3. Operation idempotency: Option B tombstones retained for 180 days for the six
   authority actions. Key them by an HMAC body digest. Document HMAC key
   storage, rotation, and verification, and the bounded replay guarantee. After
   expiry, duplicate requests are not guaranteed to be recognized. Clients must
   use unique request ids and must not reuse expired ids. Expiry must never
   delete, invalidate, or shorten governance decisions, approvals, evidence, or
   audit records. **Not implemented in this stage beyond any storage
   interfaces the approved design requires.**
4. Static service credentials: Treatment A restricted service credentials:
   status/read, submit proposals/requests, supply evidence, and explicitly
   authorized non-human-authority operations. No approve, reject, charter
   amendment, quarantine resolution, or other human-authority actions. This
   does not authorize machine-delegated human authority. **Not implemented in
   this stage.**
5. Bounded G2: accept the 180-day replay limitation with permanent records
   preserved independently. **Not implemented as replay protection in this
   stage.**

## Implemented storage primitives

- Native durable-write protocol in `FileStore`:
  unique random temporary file in the same directory; open, write the complete
  record JSON, fsync the file, close; rename over the final file; fsync the
  containing directory; fsync parent chain for newly created directories.
  Success is returned only after every step succeeds. Any failure refuses with
  `store-failure`. Best-effort cleanup removes only the temporary file and never
  removes or changes the old final record.
- Startup probe: `probeDurableFilesystemSync` checks runtime support and real
  fsync and rename calls on the configured filesystem. Failure refuses with
  `store-failure` and no fallback. The probe does not prove hardware power-loss
  durability.
- Directory-fsync failure handling: a failure after rename throws
  `DurableWriteError` with `durabilityUncertain: true`. The live storage object
  fails closed with a recovery-required refusal. No receipt, business commit,
  or completion is written. The attempted durable marker is an
  `operation-unresolved` classification with `durabilityUncertain: true`.
- Per-write recovery tokens: `appliedWrite: { attemptId, index, fieldsDigest }`
  is stored at the top level of a governed record file, outside `fields` and
  outside `recordRev`, in the same atomic write. `get` and `list` strip the
  token. `readForRecovery` is the separate internal reader. Governor-tenant
  governed writes require a token; ordinary routes cannot overwrite a governor
  record that carries a token. Caller fields named `appliedWrite` or
  `recordRev` are refused. Non-governor tenants keep the existing API and write
  no token.
- Revisions: optional `expectedRev` conditional writes refuse a stale revision
  with `conflict`. Every native write increments `recordRev`.
- Single-host locking and serialization: a kernel `flock` (`LOCK_EX|LOCK_NB`
  via the helper described under Deviations) covers the whole governor state
  directory before startup probe, recovery, and serving. Lock files are never
  unlinked or replaced. Unsupported platforms and filesystems fail closed with
  no PID or socket fallback. An in-process FIFO `serialize` point orders all
  storage operations.
- Durable protocol and recovery: the attempt event, per-record tokenized
  writes, `operation-writes-applied` receipt, business commit event, and ledger
  completion are stored in a hash-chained recovery log plus the business audit
  log. The receipt is neither a commit nor a classification. Classifications
  are stored in the recovery log and never in the business audit log.
- Recovery reads recovered durable records through `readForRecovery`, never
  earlier in-memory state. It reconciles committed operations from durable
  commit evidence (`operation-commit` or a business audit event tagged with
  the attempt id) without comparing mutable current records, and appends
  `operation-commit-reconciled` plus `operation-committed-recovered`.
- Classifications: `operation-abandoned`, `operation-partial`,
  `operation-committed-recovered`, `operation-inconsistent`,
  `storage-recovery-integrity-failure`, and `operation-unresolved`.
- Recovery log audit behavior: torn final tail is ignored and repaired;
  valid log-ahead checkpoint is adopted; checkpoint ahead of log,
  missing/corrupt checkpoint, tampered entries, and tampered business audit
  fail closed. A classification append failure during recovery keeps the
  attempt blocked and the process fail-closed.
- Blocked attempts are rebuilt from the verified recovery log. While any
  attempt is blocked or the process is fail-closed, operations refuse with a
  recovery-required `store-failure` until explicit offline resolution.

## Deviations and scope notes

1. **Kernel lock helper:** Node in this repository has no native `flock`
   binding. The storage layer uses the util-linux `flock` helper process
   (`flock -n -x -E 42 <lockfile> /bin/cat`) held for the parent process
   lifetime through a pipe. Unsupported platforms or a missing helper fail
   closed. This is a helper deviation from a direct in-process native binding.
2. **No lifecycle integration in this stage:** the storage primitives and the
   governed repository path are implemented and tested. The existing Gate 1
   lifecycle still uses the plain repository path, because this stage is
   bounded to the storage foundation and must not change lifecycle behavior.
   Integration is a later authorized stage.
3. **Directory fsync for the existing business audit log:** `audit.ts` now
   fsyncs the log and checkpoint directories after append/rename, because the
   storage foundation requires that durable-write step. Behavior, format, and
   existing audit tests are unchanged.
4. **No offline resolution command:** blocked attempts are recorded and
   fail-closed, but there is no automatic resolution, restore, retry, or
   overwrite path. Explicit offline resolution is intentionally out of scope.
5. **Hardware durability:** successful fsync and rename calls are verified on
   the test filesystem only. Actual filesystem/hardware power-loss durability
   remains an assumption.

## Test coverage in this stage

Executed tests are in `quicksilver/governor/storage.test.ts` and the existing
repository regression tests. The storage test names carry the design IDs that
were exercised: NS1, NW1-NW7, AT1-AT5, DI1-DI5, RC1-RC7, RO1-RO8, CW1-CW3,
LK1-LK3.

Proposed design tests not executed in this stage: the remaining NS2-NS16,
DI6-DI12, CW4-CW13, NW8-NW10, RC8-RC12, RO9-RO13, AT6-AT8, LK4-LK8, and
platform-specific unsupported-filesystem/OS matrix tests. They are listed in
the stage report.
