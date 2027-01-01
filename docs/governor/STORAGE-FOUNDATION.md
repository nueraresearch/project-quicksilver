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
- Single-host locking and serialization: a kernel `flock` (`LOCK_EX|LOCK_NB`)
  on the governor state directory lock file covers the whole directory before
  startup probe, recovery, and serving. The lock is attached to a descriptor
  owned by the Governor host process itself (see "Process lock correction"
  below). Lock files are never unlinked or replaced by the storage code.
  External replacement or deletion of the lock file path is detected at every
  ownership check and fails closed. Locking is accepted only on Linux;
  unsupported platforms and filesystems fail closed with no PID or socket
  fallback. An in-process FIFO `serialize` point orders all storage operations.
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
   binding. The storage layer opens the lock file in the Governor host process,
   keeps that descriptor open, and passes it to the util-linux `flock` helper as
   child fd 3 (`flock -n -x -E 42 3`). The helper applies the lock to the
   parent's open file description and exits immediately. Lock readiness is the
   helper exit status, not a timer. The lock does not depend on the helper
   staying alive. Unsupported platforms or a missing helper fail closed. This is
   a helper deviation from a direct in-process native binding.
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

## Process lock correction (owner-authorized narrow correction)

Feasibility was checked on Node v24.22.1 and util-linux flock 2.39.3. Node has
no native `flock` binding (`fs.flockSync` is undefined). Passing an open file
descriptor from the parent to a child process keeps the same open file
description, and `flock <fd>` applies the lock to that shared description. A
non-blocking probe from another process sees the lock as busy after the helper
exits, and sees it free after the parent closes the descriptor or the parent
process is killed. This is the chosen mechanism.

- **Platform gate:** only `process.platform === 'linux'` is accepted. Any
  other platform (including macOS/Darwin) refuses with `store-failure` before
  the lock file is created. There is no fallback locking implementation.
- **Ownership:** the Governor host process opens `governor.lock` and keeps the
  descriptor open. The helper only applies `flock` to that descriptor and
  exits. The kernel releases the lock when the parent closes its last
  descriptor to the open file description or the parent process exits or
  crashes. Helper death after acquisition cannot release the lock.
- **Readiness:** `spawnSync` waits for the short-lived helper. Exit status `0`
  means the lock was acquired; `42` means conflict; any signal or other status
  fails closed and closes the parent descriptor. No timer is used. After
  status `0`, acquisition also checks that the lock file path still resolves
  to the locked descriptor's device and inode; a mismatch or stat failure
  closes the descriptor and refuses with `store-failure`.
- **Per-operation ownership check:** `GovernorStorage.ensureReady()` runs
  before every protected public operation (reads and writes). It calls
  `lock.isHeld()`, which checks two things: (1) the parent descriptor is still
  open and still refers to the device and inode saved at acquisition, and
  (2) `statSync(lockPath)` still resolves to that same device and inode. A
  failed check (including `ENOENT` or any stat failure) sets permanent
  fail-closed state with reason `governor process lock ownership was lost` and
  refuses the operation. Loss is never retried or recovered from in-process.
- **Loss-to-shutdown transition:** normal `close()` marks storage closed before
  releasing the descriptor. The lock release path marks the lock not held and
  closes the parent descriptor only if it still refers to the lock file. If
  the lock path no longer refers to the locked file, release still closes the
  descriptor but refuses with `store-failure`, so `close()` never reports
  success after path loss. After ownership is lost, the original storage
  object refuses all operations while another process can acquire a lock on a
  replaced lock file; it cannot keep writing.

### Lock-file replacement and deletion boundary

Replacement or deletion of the lock file path is **enforced by detection**,
not by a documented permission exclusion.

- **Why no permission exclusion is claimed:** the state directory is created
  with mode `0700` and the lock file with mode `0600`, but the repository has
  no deployment unit or dedicated service account that guarantees a separate
  identity owns the state directory, and the threat model treats the host as
  running under a user account that can rewrite its own files. A process with
  the same user identity (or root, or any writer with directory write access)
  can unlink or replace `governor.lock`. File permissions cannot reliably
  exclude that, and the storage code does not enforce ownership or mount
  checks on the state directory. The boundary is therefore detection.
- **What is detected:** on acquisition, on every `isHeld()` check (and so on
  every `GovernorStorage` protected operation through `ensureReady()`), and on
  release, the code compares the device and inode of `statSync(lockPath)` with
  the device and inode of the open locked descriptor. A missing path, a
  replaced file with a new inode, a failed stat, or a descriptor mismatch
  fails closed. Operations become permanently refused with `store-failure`
  (reason `governor process lock ownership was lost`); acquisition and
  `close()` refuse instead of returning success.
- **What is not detected:** the check is point-in-time, not a kernel-enforced
  or atomic path guarantee. A replacement or deletion that happens after an
  ownership check and before the following filesystem write is not noticed
  until the next check; there is no per-write path recheck inside the native
  repository writes and no polling timer. The existing parent-owned descriptor
  design is unchanged. A process that already had access to the state
  directory and writes records directly is outside the advisory lock boundary
  in all cases (see below).
- **No polling timer:** checks happen at each protected operation,
  acquisition, and close instead of a timer. That matches the existing
  per-operation fail-closed model and avoids background work and timing
  windows larger than the operation boundary. The residual time-of-check to
  time-of-use window listed above remains.

### Advisory-lock boundary

The kernel `flock` is advisory. It protects only processes that use this lock
protocol on the same lock file path:

- Protected: Governor host processes on Linux that use
  `openGovernorStorage` (or `acquireGovernorProcessLock`) on the same
  `stateDir`, and therefore the same `governor.lock` and state files. In this
  repository the only supported Governor host entry point is this module.
  `GovernorStorage` public methods check descriptor ownership and lock path
  identity before every read and write.
- Not protected: any process or tool that writes `records/`,
  `governor-audit.jsonl`, `recovery-log.jsonl`, or their checkpoints directly
  without taking the same `flock`. This includes manual edits, scripts, backup
  restore, and unsupported direct-write paths. Advisory locking does not
  prevent those writers and must not be described as if it does.
- Not yet protected: the existing Gate 1 lifecycle (`quicksilver/governor/lifecycle.ts`
  and `charter.ts`) still uses the plain repository path. This correction does
  not wire the storage foundation into Gate 1. Gate 1 writes are not protected
  by this lock and must not be represented as protected.
- Direct access to exposed fields `GovernorStorage.repository`, `.audit`, and
  `.recoveryLog` bypasses the `GovernorStorage` operation wrapper. Supported
  callers must use the `GovernorStorage` methods; direct field access is an
  internal/test path, not a protected host operation.

## Gate 1 step 1: audit read-only support, integrity-failure persistence, operation scopes

Step 1 only is implemented on top of `4f3a327`. Recovery integration (step 2),
migration (step 3), lifecycle and charter integration (step 4), and host wiring
and shutdown (step 5) are not implemented.

- **Gated audit and time methods:** `GovernorStorage` and the narrow
  `GovernorOperationScope` expose `now()`, `appendAuditEvidence(input)`,
  `verifyAudit()`, and `auditEntries()`. `now()` reads the same injected clock
  as the repository and does not check lock ownership because it has no durable
  access. The audit methods run through the serialization point and
  `ensureReady()` where they touch durable state. `appendAuditEvidence` refuses
  `attemptId` in `details` so recovery cannot mistake evidence for a business
  commit. Business commit audit entries from `recordBusinessCommit` may include
  `attemptId` in `details`; historical audit entries are not rewritten.
- **Operation scope:** `withOperationScope(task)` runs one lifecycle operation
  inside one serialized task. It passes a frozen `GovernorOperationScope` with
  only the gated methods (reads, attempts, writes, audit methods, audit-only
  journal methods, and `now`). It does not expose `repository`, `audit`,
  `recoveryLog`, `serialize`, or paths. Audit evidence access and governed
  writes inside the task stay in one serialized operation.
- **Operation-scope lifetime:** freezing the object is not the lifetime
  boundary. The scope ends when the task callback settles, whether it resolves
  or throws. In its `finally` block, `withOperationScope` marks the scope
  inactive, then waits until every async operation already started through that
  scope has settled before it releases the serialization slot. A retained scope
  refuses every method call after the task settles (including `now()`) with
  `conflict` and the message `The governor operation scope has ended; scope
  operations are refused after the enclosing task settles.` No retained scope
  can start new durable work after its enclosing call completes.
- **In-flight async scope operations:** an async scope call that was started
  before the task settled is not cancelled. It finishes inside the same
  serialized scope slot: `withOperationScope` does not return and the next
  queued FIFO task does not start until that operation settles. A caller does
  not have to await it before returning from the callback, but the queue stays
  held until it settles.
  - **Limits:** the mechanism does not interrupt an operation that is already
    running, and it does not impose a timeout. If a fire-and-forget scope
    operation never settles, `withOperationScope` and the FIFO queue wait
    indefinitely. A scope object cannot be reactivated. The lifetime check
    protects only calls made through `GovernorOperationScope`; direct
    `GovernorStorage` method calls remain separately serialized by the FIFO
    queue, and direct access to the exposed `repository`, `audit`, and
    `recoveryLog` fields remains outside this boundary (see the advisory-lock
    boundary above). It also does not prevent a callback from copying data it
    legitimately read during the scope.
- **Integrity-failure persistence:** `GovernorAuditLog.inspect()` verifies
  without writing. Evidence-only audit calls first pass `ensureReady()`, then
  the storage-internal `withAuditIntegrityFailure()` (which does not call
  `ensureReady()`). On an invalid audit set it sets permanent fail-closed state
  with reason `audit-integrity-invalid` before writing the failure record
  through `AuditIntegrityScope`. `AuditIntegrityScope` exposes only
  `recordIntegrityFailure(errors)`, which appends one JSON line `{at, errors}`
  to the fixed `<stateDir>/governor-audit.jsonl.integrity-failures` file with
  append plus fsync. A failure-record write error does not hide the fail-closed
  state. The standalone `GovernorAuditLog.verify()` still records its own
  failure file for existing audit callers. The failure-file path is hardened on
  Linux only, with no fallback (same platform gate as the process lock): a
  non-Linux platform refuses with `store-failure` before any file is created.
  The final path component is opened with `O_NOFOLLOW`, so a symlink refuses
  with `store-failure` and its target is not written. The target must be a
  regular file: a directory, FIFO, socket, or device refuses before writing.
  A new file is created with `O_CREAT|O_EXCL` and mode `0600` and is then fixed
  to `0600` with `fchmod`. An existing file must be owned by the effective user
  and have mode `0600` (special bits are included in the check). Unexpected
  permissions or ownership refuse with `store-failure` instead of writing
  through the existing file. All checks are made on the opened descriptor
  (`fstat`) before any write. If the failure-path write refuses (for example a
  symlink, non-regular file, loose permissions, foreign ownership, or a
  non-Linux platform), the fail-closed `audit-integrity-invalid` state stays
  set, no failure record is appended, and the write error is recorded in
  `recoveryReport().integrityFailures`.
  - **Limits:** the hardening covers the final path component through the
    opened descriptor. It does not check or lock parent directories of the
    state directory, so replacement of an ancestor directory is outside this
    boundary. A hard link to another file that is owned by the same effective
    user and has mode `0600` is indistinguishable from a normal failure file
    and would be appended to. Ownership is checked against the effective user
    identity of the process, so a process running as another user (for example
    root) refuses a failure file owned by a different user. The standalone
    `GovernorAuditLog.verify()` still treats failure-record persistence as best
    effort: it catches the refusal, returns the invalid verification result,
    and its `verifyOrThrow()` caller refuses; it does not write through the
    refused path.
- **Audit-only attempt journaling:** `beginAuditOnlyAttempt` appends a recovery
  log entry with `kind: "audit-only"`, `purpose`, actor and `plannedWrites: []`.
  `completeAuditOnlyAttempt` appends an `operation-completed` entry with
  `outcome: "completed" | "failed"`, `sideEffect`, `businessWrites: 0`, and
  `completedAt`. No receipt or business commit entry is written. An open entry
  with no completion recovers as F0 `operation-abandoned` and is not blocked.
  A completion entry closes the attempt. Duplicate completion entries, malformed
  audit-only completions, completion without an open entry, and write or commit
  entries on an audit-only attempt fail closed as recovery protocol errors.

## Test coverage in this stage

Executed tests are in `quicksilver/governor/storage.test.ts` and the existing
repository regression tests. The storage test names carry the design IDs that
were exercised: NS1, NW1-NW7, AT1-AT5, DI1-DI5, RC1-RC7, RO1-RO8, CW1-CW3,
LK1-LK9. The lock correction adds LK4 (per-operation ownership check and lock
loss), LK5 (helper death after acquisition and live helper exit), LK6 (second
process conflict and normal-close release), and LK7 (crash release). The
follow-up corrections add LK8 (lock file path replacement or deletion is
detected and storage stays fail closed) and LK9 (non-Linux platform is refused
with no fallback).

Gate 1 step 1 adds AR1-AR11 and AO1-AO3: `now()` clock identity, evidence
append and `attemptId` refusal, fail-closed `audit-integrity-invalid` with the
fixed-path durable failure record, operation-scope serialization and narrow
surface, `ensureReady()` on evidence-only calls after lock loss, retained-scope
refusal after its task settles (AR6), in-flight async scope operations settling
inside the serialized scope before the queue advances (AR7), integrity-failure
record normal create and append path with mode `0600` (AR8), refusal of
symlinks, directories, and FIFOs without writing through them (AR9), refusal of
loose existing permissions and foreign ownership (AR10), refusal of non-Linux
platforms with no fallback (AR11), audit-only open and completion entries,
abandoned audit-only recovery, and duplicate or conflicting completion refusal.

Proposed design tests not executed in this stage: the remaining NS2-NS16,
DI6-DI12, CW4-CW13, NW8-NW10, RC8-RC12, RO9-RO13, AT6-AT8, and
platform-specific unsupported-filesystem matrix tests. Running on a real
non-Linux platform is not tested; LK9 injects a non-Linux `process.platform`
value. The earlier review package
`docs/governor/STORAGE-FOUNDATION-LOCK-CORRECTION-REVIEW-86b79fe.md` is the
unchanged snapshot for commit `86b79fe`; this document records the current
state after the follow-up corrections and step 1.
