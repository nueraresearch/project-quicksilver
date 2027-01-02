# Governor Storage Foundation Lock Correction Review Package (86b79fe)

*As of 2026-12-22 · Freebuff*

Read-only review package for the lock correction commit on the local branch `governor/storage-foundation`.

- Commit: `86b79fe36c89cc2dfb4e5c56423c22a39e2fa42f` (`86b79fe`)
- Parent commit: `d058591b269d11b622b98f43b77e526c0f298baf` (`d058591`)
- Baseline: `8eadecbc8be47a24d44a34131721f990e499c05b` (`8eadecb`)
- Branch state at inspection: `governor/storage-foundation`, working tree clean, not pushed, no PR.
- Scope: review packaging only. No code was changed and no commit was made for this document.

## 1. Complete exact diff of 86b79fe against d058591

Diff stat from `git diff --stat d058591..86b79fe`:

```text
 docs/governor/STORAGE-FOUNDATION.md  |  83 ++++++++++++--
 quicksilver/governor/storage.test.ts | 212 ++++++++++++++++++++++++++++++++++-
 quicksilver/governor/storage.ts      | 181 ++++++++++++++++++------------
 3 files changed, 394 insertions(+), 82 deletions(-)
```

Changed files:

- `docs/governor/STORAGE-FOUNDATION.md`
- `quicksilver/governor/storage.test.ts`
- `quicksilver/governor/storage.ts`

The full diff is 604 lines and is included inline below in one code block. No diff content is omitted.

```diff
diff --git a/docs/governor/STORAGE-FOUNDATION.md b/docs/governor/STORAGE-FOUNDATION.md
index 96a7cb1..27f91f0 100644
--- a/docs/governor/STORAGE-FOUNDATION.md
+++ b/docs/governor/STORAGE-FOUNDATION.md
@@ -68,12 +68,13 @@ design requires an interface.
   no token.
 - Revisions: optional `expectedRev` conditional writes refuse a stale revision
   with `conflict`. Every native write increments `recordRev`.
-- Single-host locking and serialization: a kernel `flock` (`LOCK_EX|LOCK_NB`
-  via the helper described under Deviations) covers the whole governor state
-  directory before startup probe, recovery, and serving. Lock files are never
-  unlinked or replaced. Unsupported platforms and filesystems fail closed with
-  no PID or socket fallback. An in-process FIFO `serialize` point orders all
-  storage operations.
+- Single-host locking and serialization: a kernel `flock` (`LOCK_EX|LOCK_NB`)
+  on the governor state directory lock file covers the whole directory before
+  startup probe, recovery, and serving. The lock is attached to a descriptor
+  owned by the Governor host process itself (see "Process lock correction"
+  below). Lock files are never unlinked or replaced. Unsupported platforms and
+  filesystems fail closed with no PID or socket fallback. An in-process FIFO
+  `serialize` point orders all storage operations.
 - Durable protocol and recovery: the attempt event, per-record tokenized
   writes, `operation-writes-applied` receipt, business commit event, and ledger
   completion are stored in a hash-chained recovery log plus the business audit
@@ -99,10 +100,13 @@ design requires an interface.
 ## Deviations and scope notes
 
 1. **Kernel lock helper:** Node in this repository has no native `flock`
-   binding. The storage layer uses the util-linux `flock` helper process
-   (`flock -n -x -E 42 <lockfile> /bin/cat`) held for the parent process
-   lifetime through a pipe. Unsupported platforms or a missing helper fail
-   closed. This is a helper deviation from a direct in-process native binding.
+   binding. The storage layer opens the lock file in the Governor host process,
+   keeps that descriptor open, and passes it to the util-linux `flock` helper as
+   child fd 3 (`flock -n -x -E 42 3`). The helper applies the lock to the
+   parent's open file description and exits immediately. Lock readiness is the
+   helper exit status, not a timer. The lock does not depend on the helper
+   staying alive. Unsupported platforms or a missing helper fail closed. This is
+   a helper deviation from a direct in-process native binding.
 2. **No lifecycle integration in this stage:** the storage primitives and the
    governed repository path are implemented and tested. The existing Gate 1
    lifecycle still uses the plain repository path, because this stage is
@@ -119,12 +123,69 @@ design requires an interface.
    the test filesystem only. Actual filesystem/hardware power-loss durability
    remains an assumption.
 
+## Process lock correction (owner-authorized narrow correction)
+
+Feasibility was checked on Node v24.22.1 and util-linux flock 2.39.3. Node has
+no native `flock` binding (`fs.flockSync` is undefined). Passing an open file
+descriptor from the parent to a child process keeps the same open file
+description, and `flock <fd>` applies the lock to that shared description. A
+non-blocking probe from another process sees the lock as busy after the helper
+exits, and sees it free after the parent closes the descriptor or the parent
+process is killed. This is the chosen mechanism.
+
+- **Ownership:** the Governor host process opens `governor.lock` and keeps the
+  descriptor open. The helper only applies `flock` to that descriptor and
+  exits. The kernel releases the lock when the parent closes its last
+  descriptor to the open file description or the parent process exits or
+  crashes. Helper death after acquisition cannot release the lock.
+- **Readiness:** `spawnSync` waits for the short-lived helper. Exit status `0`
+  means the lock was acquired; `42` means conflict; any signal or other status
+  fails closed and closes the parent descriptor. No timer is used.
+- **Per-operation ownership check:** `GovernorStorage.ensureReady()` runs
+  before every protected public operation (reads and writes). It calls
+  `lock.isHeld()`, which checks that the parent descriptor is still open and
+  still refers to the same device and inode as the lock file. A failed check
+  sets permanent fail-closed state with reason `governor process lock ownership
+  was lost` and refuses the operation. Loss is never retried or recovered from
+  in-process.
+- **Loss-to-shutdown transition:** normal `close()` marks storage closed before
+  releasing the descriptor. The only lock release path marks the lock not held
+  and closes the parent descriptor only if it still refers to the lock file.
+  After ownership is lost, the original storage object refuses all operations
+  while another process can acquire the lock; it cannot keep writing.
+
+### Advisory-lock boundary
+
+The kernel `flock` is advisory. It protects only processes that use this lock
+protocol on the same lock file path:
+
+- Protected: Governor host processes that use `openGovernorStorage` (or
+  `acquireGovernorProcessLock`) on the same `stateDir`, and therefore the same
+  `governor.lock` and state files. In this repository the only supported
+  Governor host entry point is this module. `GovernorStorage` public methods
+  check ownership before every read and write.
+- Not protected: any process or tool that writes `records/`,
+  `governor-audit.jsonl`, `recovery-log.jsonl`, or their checkpoints directly
+  without taking the same `flock`. This includes manual edits, scripts, backup
+  restore, and unsupported direct-write paths. Advisory locking does not
+  prevent those writers and must not be described as if it does.
+- Not yet protected: the existing Gate 1 lifecycle (`quicksilver/governor/lifecycle.ts`
+  and `charter.ts`) still uses the plain repository path. This correction does
+  not wire the storage foundation into Gate 1. Gate 1 writes are not protected
+  by this lock and must not be represented as protected.
+- Direct access to exposed fields `GovernorStorage.repository`, `.audit`, and
+  `.recoveryLog` bypasses the `GovernorStorage` operation wrapper. Supported
+  callers must use the `GovernorStorage` methods; direct field access is an
+  internal/test path, not a protected host operation.
+
 ## Test coverage in this stage
 
 Executed tests are in `quicksilver/governor/storage.test.ts` and the existing
 repository regression tests. The storage test names carry the design IDs that
 were exercised: NS1, NW1-NW7, AT1-AT5, DI1-DI5, RC1-RC7, RO1-RO8, CW1-CW3,
-LK1-LK3.
+LK1-LK7. The lock correction adds LK4 (per-operation ownership check and lock
+loss), LK5 (helper death after acquisition and live helper exit), LK6 (second
+process conflict and normal-close release), and LK7 (crash release).
 
 Proposed design tests not executed in this stage: the remaining NS2-NS16,
 DI6-DI12, CW4-CW13, NW8-NW10, RC8-RC12, RO9-RO13, AT6-AT8, LK4-LK8, and
diff --git a/quicksilver/governor/storage.test.ts b/quicksilver/governor/storage.test.ts
index 24b6c21..0085d68 100644
--- a/quicksilver/governor/storage.test.ts
+++ b/quicksilver/governor/storage.test.ts
@@ -7,9 +7,12 @@
  */
 import { test } from 'node:test'
 import assert from 'node:assert/strict'
+import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
+import { closeSync, existsSync, openSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
 import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from 'node:fs/promises'
 import { tmpdir } from 'node:os'
-import { join } from 'node:path'
+import { join, resolve } from 'node:path'
+import { pathToFileURL } from 'node:url'
 
 import {
   DurableWriteError,
@@ -1115,6 +1118,213 @@ test('LK3: a direct process lock refuses a second holder and releases cleanly',
   }
 })
 
+function probeFlock(lockPath: string): number | null {
+  const result = spawnSync('flock', ['-n', '-x', '-E', '42', lockPath, '/bin/true'], { encoding: 'utf8' })
+  return result.status
+}
+
+const STORAGE_MODULE_URL = pathToFileURL(resolve(process.cwd(), 'quicksilver/governor/storage.ts')).href
+
+function startStorageChild(stateDir: string): { child: ChildProcess; ready: Promise<void> } {
+  const code = [
+    `import { openGovernorStorage } from ${JSON.stringify(STORAGE_MODULE_URL)};`,
+    'const storage = await openGovernorStorage({ stateDir: process.env.GOVERNOR_TEST_STATE_DIR });',
+    `process.stdout.write('READY\\n');`,
+    `process.stdin.setEncoding('utf8');`,
+    `process.stdin.on('data', async (chunk) => {`,
+    `  if (chunk.includes('close')) {`,
+    '    await storage.close();',
+    `    process.stdout.write('CLOSED\\n');`,
+    '    process.exit(0);',
+    '  }',
+    '});',
+  ].join('\n')
+  const child = spawn(
+    process.execPath,
+    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', code],
+    {
+      env: { ...process.env, GOVERNOR_TEST_STATE_DIR: stateDir },
+      stdio: ['pipe', 'pipe', 'pipe'],
+    },
+  )
+  let stderr = ''
+  child.stderr?.on('data', (chunk: Buffer) => {
+    stderr += chunk.toString('utf8')
+  })
+  const ready = new Promise<void>((resolveReady, rejectReady) => {
+    let stdout = ''
+    const timer = setTimeout(() => {
+      rejectReady(new Error(`storage child did not become ready: ${stderr}`))
+    }, 15000)
+    child.stdout?.on('data', (chunk: Buffer) => {
+      stdout += chunk.toString('utf8')
+      if (stdout.includes('READY')) {
+        clearTimeout(timer)
+        resolveReady()
+      }
+    })
+    child.once('exit', (exitCode, signal) => {
+      clearTimeout(timer)
+      if (!stdout.includes('READY')) {
+        rejectReady(new Error(`storage child exited early (code=${String(exitCode)}, signal=${String(signal)}): ${stderr}`))
+      }
+    })
+  })
+  return { child, ready }
+}
+
+function waitForExit(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
+  if (child.exitCode !== null || child.signalCode !== null) {
+    return Promise.resolve({ code: child.exitCode, signal: child.signalCode })
+  }
+  return new Promise((resolveExit) => {
+    child.once('exit', (code, signal) => resolveExit({ code, signal }))
+  })
+}
+
+function findOpenFdForPath(target: string): number {
+  const resolvedTarget = realpathSync(target)
+  const matches = readdirSync('/proc/self/fd').filter((name) => {
+    try {
+      return readlinkSync(`/proc/self/fd/${name}`) === resolvedTarget
+    } catch {
+      return false
+    }
+  })
+  assert.equal(matches.length, 1, `expected exactly one open descriptor for ${resolvedTarget}`)
+  return Number(matches[0])
+}
+
+test('LK4: ownership is confirmed before each protected operation; lock loss makes storage fail closed', { skip: process.platform !== 'linux' }, async () => {
+  const dir = await tempDir('governor-lk4-')
+  const storage = await openGovernorStorage({ stateDir: dir, clock })
+  try {
+    await storage.performOperation({
+      attemptId: 'attempt-before-loss',
+      actor: 'tester',
+      writes: [{ type: 'governor-proposal', id: 'proposal-before-loss', fields: { value: 'ok' } }],
+      businessEvent: { event: 'proposal-submitted' },
+    })
+    const lockFd = findOpenFdForPath(storage.lockPath)
+    // Failure injection: close the parent-owned lock descriptor behind the
+    // storage object. This releases the kernel lock, like an unexpected loss.
+    closeSync(lockFd)
+    assert.equal(probeFlock(storage.lockPath), 0, 'the kernel lock is released when the parent descriptor closes')
+    await assert.rejects(
+      storage.get('governor-proposal', 'proposal-before-loss'),
+      (error: unknown) =>
+        error instanceof QuicksilverRefusal &&
+        error.code === 'store-failure' &&
+        error.message.includes('lock ownership was lost'),
+    )
+    assert.equal(storage.isFailClosed(), true)
+    await assert.rejects(
+      storage.performOperation({
+        attemptId: 'attempt-after-loss',
+        actor: 'tester',
+        writes: [{ type: 'governor-proposal', id: 'proposal-after-loss', fields: { value: 'must-not-write' } }],
+        businessEvent: { event: 'proposal-submitted' },
+      }),
+      refusesCode('store-failure'),
+    )
+    assert.equal(
+      existsSync(join(dir, 'records', 'governor', 'governor-proposal', 'proposal-after-loss.json')),
+      false,
+      'no record is written after lock loss',
+    )
+    await assert.rejects(storage.list('governor-proposal'), refusesCode('store-failure'))
+    await assert.rejects(storage.readRecordForRecovery('governor-proposal', 'proposal-before-loss'), refusesCode('store-failure'))
+  } finally {
+    await storage.close()
+    await rm(dir, { recursive: true, force: true })
+  }
+})
+
+test('LK5: helper death after acquisition cannot release the parent-owned kernel lock', async () => {
+  const dir = await tempDir('governor-lk5-')
+  const lockPath = join(dir, 'helper-death.lock')
+  const fd = openSync(lockPath, 'a', 0o600)
+  try {
+    // Failure injection: a helper locks the inherited parent descriptor and
+    // is then killed with SIGKILL before it can exit normally.
+    const killed = spawnSync('/bin/sh', ['-c', 'flock -n -x -E 42 3 || exit 42; kill -KILL $$'], {
+      stdio: ['ignore', 'ignore', 'ignore', fd],
+    })
+    assert.equal(killed.signal, 'SIGKILL', 'the helper was terminated after applying the lock')
+    assert.equal(probeFlock(lockPath), 42, 'the lock remains held after helper death because the parent descriptor owns it')
+  } finally {
+    closeSync(fd)
+  }
+  assert.equal(probeFlock(lockPath), 0, 'closing the parent descriptor releases the lock')
+
+  const lock = await acquireGovernorProcessLock(join(dir, 'product.lock'))
+  try {
+    assert.ok(lock.helperPid !== undefined)
+    assert.throws(
+      () => process.kill(lock.helperPid!, 0),
+      (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
+      'the flock helper has already exited while the parent still owns the lock',
+    )
+    assert.equal(lock.isHeld(), true)
+    assert.equal(probeFlock(lock.path), 42, 'a second process cannot acquire the lock after the helper exits')
+  } finally {
+    await lock.release()
+  }
+  assert.equal(probeFlock(lock.path), 0)
+  await rm(dir, { recursive: true, force: true })
+})
+
+test('LK6: a second process cannot enter the protected storage operation while the owner is active, and normal close releases the lock', async () => {
+  const dir = await tempDir('governor-lk6-')
+  const lockPath = join(dir, 'governor.lock')
+  const owner = startStorageChild(dir)
+  try {
+    await owner.ready
+    assert.equal(probeFlock(lockPath), 42)
+    await assert.rejects(openGovernorStorage({ stateDir: dir, clock }), refusesCode('conflict'))
+    owner.child.stdin?.write('close')
+    const exit = await waitForExit(owner.child)
+    assert.equal(exit.code, 0, 'the owner closed normally')
+    const reopened = await openGovernorStorage({ stateDir: dir, clock })
+    try {
+      await reopened.performOperation({
+        attemptId: 'attempt-after-normal-close',
+        actor: 'tester',
+        writes: [{ type: 'governor-proposal', id: 'proposal-after-close', fields: { value: 'ok' } }],
+        businessEvent: { event: 'proposal-submitted' },
+      })
+    } finally {
+      await reopened.close()
+    }
+  } finally {
+    if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL')
+    await rm(dir, { recursive: true, force: true })
+  }
+})
+
+test('LK7: a crashed owner process releases the lock so no second owner can overlap with a live one', async () => {
+  const dir = await tempDir('governor-lk7-')
+  const lockPath = join(dir, 'governor.lock')
+  const owner = startStorageChild(dir)
+  try {
+    await owner.ready
+    assert.equal(probeFlock(lockPath), 42)
+    owner.child.kill('SIGKILL')
+    const exit = await waitForExit(owner.child)
+    assert.equal(exit.signal, 'SIGKILL')
+    assert.equal(probeFlock(lockPath), 0, 'the kernel releases the parent descriptor lock on process crash')
+    const next = await openGovernorStorage({ stateDir: dir, clock })
+    try {
+      await next.get('governor-proposal', 'any')
+    } finally {
+      await next.close()
+    }
+  } finally {
+    if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL')
+    await rm(dir, { recursive: true, force: true })
+  }
+})
+
 test('CW3: failed writes leave no temp files and retry-safe new attempt ids do not reuse an attempt', async () => {
   const dir = await tempDir('governor-cw3-')
   try {
diff --git a/quicksilver/governor/storage.ts b/quicksilver/governor/storage.ts
index f4ed57b..5ab7993 100644
--- a/quicksilver/governor/storage.ts
+++ b/quicksilver/governor/storage.ts
@@ -17,12 +17,13 @@
  * power-loss durability.
  */
 
-import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
+import { spawnSync } from 'node:child_process'
 import { randomUUID } from 'node:crypto'
 import {
   closeSync,
   existsSync,
   fsyncSync,
+  fstatSync,
   mkdirSync,
   openSync,
   readFileSync,
@@ -52,13 +53,15 @@ export const GOVERNOR_STATE_SCOPE: TenantScope = {
 }
 
 // ---------------------------------------------------------------------------
-// Process lock (flock helper)
+// Process lock (parent-owned descriptor, flock applied by a helper)
 // ---------------------------------------------------------------------------
 
 export interface GovernorProcessLock {
   readonly path: string
+  /** PID of the short-lived util-linux `flock` helper that applied the lock. */
   readonly helperPid: number | undefined
   release(): Promise<void>
+  /** True only while the parent still owns the open descriptor carrying the lock. */
   isHeld(): boolean
 }
 
@@ -74,10 +77,15 @@ function fsyncDirectorySync(path: string): void {
 
 /**
  * Acquire a non-blocking exclusive kernel `flock` over the governor state
- * directory. Node in this repository has no native `flock` binding, so this
- * uses the small util-linux `flock` helper process. The lock file is created
- * once and never unlinked or replaced. Unsupported platforms fail closed;
- * there is no PID/socket fallback.
+ * directory. Node has no native `flock` binding, so the parent opens the lock
+ * file and keeps that descriptor open. The short-lived util-linux `flock`
+ * helper receives the descriptor as child fd 3 and locks that inherited open
+ * file description (`flock -n -x -E 42 3`), then exits. The lock therefore
+ * belongs to the parent's descriptor, not to the helper process: helper exit
+ * or death cannot release it. Ownership ends only when the parent closes the
+ * descriptor (normal release) or the parent process exits or crashes. The
+ * lock file is created once and never unlinked or replaced. Unsupported
+ * platforms fail closed; there is no PID/socket fallback.
  */
 export async function acquireGovernorProcessLock(lockPath: string): Promise<GovernorProcessLock> {
   if (typeof lockPath !== 'string' || lockPath.trim() === '') refuse('invalid-input', 'A governor lock path is required.')
@@ -89,84 +97,101 @@ export async function acquireGovernorProcessLock(lockPath: string): Promise<Gove
     refuse('store-failure', 'The kernel flock helper is unavailable; governor storage fails closed with no fallback.')
   }
   mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
-  // Create, but never unlink or replace, the lock file.
-  const fd = openSync(lockPath, 'a', 0o600)
-  closeSync(fd)
-
-  const child = spawn('flock', ['-n', '-x', '-E', '42', lockPath, '/bin/cat'], {
-    stdio: ['pipe', 'ignore', 'ignore'],
-  })
-  // Do not keep the caller alive if it abandons the storage object; closing
-  // the parent or its stdin releases the helper and the lock.
-  child.unref()
-  ;(child.stdin as unknown as { unref?: () => void }).unref?.()
-  let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined
-  child.once('exit', (code, signal) => {
-    exited = { code, signal }
+  // Create, but never unlink or replace, the lock file. Keep this descriptor
+  // open for the whole lock lifetime: the flock is attached to its open file
+  // description, which the parent owns.
+  const lockFd = openSync(lockPath, 'a', 0o600)
+  let lockDev: number
+  let lockIno: number
+  try {
+    const descriptor = fstatSync(lockFd)
+    lockDev = descriptor.dev
+    lockIno = descriptor.ino
+  } catch (error) {
+    try {
+      closeSync(lockFd)
+    } catch {
+      // The lock was never acquired.
+    }
+    refuse('store-failure', `The governor lock file descriptor could not be checked: ${errorMessage(error)}`)
+  }
+  // Pass the open descriptor as child fd 3. `flock 3` applies LOCK_EX|LOCK_NB to
+  // the same open file description the parent holds and exits. Readiness is
+  // the helper's exit status, never a timer. Do not treat a helper crash after
+  // it applied the lock as failure to own it: on failure we close the parent
+  // descriptor, which releases any lock held on that description.
+  const helper = spawnSync('flock', ['-n', '-x', '-E', '42', '3'], {
+    stdio: ['ignore', 'ignore', 'ignore', lockFd],
   })
-
-  await new Promise<void>((resolveReady, rejectReady) => {
-    let settled = false
-    const done = (error?: QuicksilverRefusal): void => {
-      if (settled) return
-      settled = true
-      clearTimeout(timer)
-      child.off('error', onError)
-      if (error) rejectReady(error)
-      else resolveReady()
+  if (helper.error !== undefined) {
+    try {
+      closeSync(lockFd)
+    } catch {
+      // Best effort on the failure path.
     }
-    const onError = (error: Error): void => {
-      done(new QuicksilverRefusal('store-failure', `The governor lock helper could not start: ${error.message}`))
+    refuse('store-failure', `The governor lock helper could not start: ${helper.error.message}`)
+  }
+  if (helper.signal !== null) {
+    try {
+      closeSync(lockFd)
+    } catch {
+      // Best effort on the failure path.
     }
-    const timer = setTimeout(() => {
-      if (exited !== undefined) {
-        if (exited.code === 42) {
-          done(new QuicksilverRefusal('conflict', `The governor state directory is already locked by another process: ${lockPath}`))
-        } else {
-          done(new QuicksilverRefusal('store-failure', `The governor lock helper exited with status ${String(exited.code)}.`))
-        }
-      } else {
-        done()
-      }
-    }, 40)
-    child.once('error', onError)
-  }).catch((error: unknown) => {
+    refuse('store-failure', `The governor lock helper was terminated by signal ${helper.signal} before ownership was confirmed.`)
+  }
+  if (helper.status === 42) {
     try {
-      child.kill('SIGTERM')
+      closeSync(lockFd)
     } catch {
-      // Ignore cleanup errors on the failure path.
+      // Best effort on the failure path.
     }
-    throw error
-  })
+    refuse('conflict', `The governor state directory is already locked by another process: ${lockPath}`)
+  }
+  if (helper.status !== 0) {
+    try {
+      closeSync(lockFd)
+    } catch {
+      // Best effort on the failure path.
+    }
+    refuse('store-failure', `The governor lock helper exited with status ${String(helper.status)}.`)
+  }
 
   let held = true
+  const ownsDescriptor = (): boolean => {
+    if (!held) return false
+    try {
+      const descriptor = fstatSync(lockFd)
+      return descriptor.dev === lockDev && descriptor.ino === lockIno
+    } catch {
+      return false
+    }
+  }
   return {
     path: lockPath,
-    helperPid: child.pid,
-    isHeld: () => held && exited === undefined,
+    helperPid: helper.pid,
+    isHeld: ownsDescriptor,
     async release(): Promise<void> {
       if (!held) return
+      // Close the descriptor only if it still refers to the locked file. A
+      // descriptor closed or lost outside this lock object may have been
+      // reused by the runtime; never close an unrelated descriptor.
+      let ownsLockFile = false
+      try {
+        const descriptor = fstatSync(lockFd)
+        ownsLockFile = descriptor.dev === lockDev && descriptor.ino === lockIno
+      } catch {
+        ownsLockFile = false
+      }
+      // Mark not held before closing. Closing the parent's last descriptor to
+      // this open file description releases the kernel lock.
       held = false
-      await new Promise<void>((resolveRelease) => {
-        if (exited !== undefined) return resolveRelease()
-        const timer = setTimeout(() => {
-          try {
-            child.kill('SIGTERM')
-          } catch {
-            // The helper may already have exited.
-          }
-          resolveRelease()
-        }, 200)
-        child.once('exit', () => {
-          clearTimeout(timer)
-          resolveRelease()
-        })
+      if (ownsLockFile) {
         try {
-          child.stdin.end()
+          closeSync(lockFd)
         } catch {
-          // If stdin is already closed, the helper will exit on its own.
+          // The descriptor was already lost; the lock is not held.
         }
-      })
+      }
     },
   }
 }
@@ -769,7 +794,17 @@ export class GovernorStorage {
     )
   }
 
+  /**
+   * Confirm lock ownership before every protected storage operation. The lock
+   * belongs to the parent's open descriptor; `isHeld()` checks that the
+   * descriptor is still open and still refers to the locked file. Loss of
+   * ownership is permanent fail-closed, never a retry or fallback.
+   */
   ensureReady(): void {
+    if (!this.closed && !this.failClosed && !this.lock.isHeld()) {
+      this.failClosed = true
+      this.failClosedReason = 'governor process lock ownership was lost'
+    }
     const error = this.failClosedError()
     if (error !== undefined) throw error
   }
@@ -922,12 +957,18 @@ export class GovernorStorage {
   }
 
   async readRecordForRecovery(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
-    return this.repository.readForRecovery(this.scope, type, id)
+    return this.serialize(() => {
+      this.ensureReady()
+      return this.repository.readForRecovery(this.scope, type, id)
+    })
   }
 
   /** Internal-recovery read that always reads the actual recovered durable file. */
   async readRecovered(type: NewOntologyRecord['type'], id: string): Promise<OntologyRecord | undefined> {
-    return this.serialize(() => this.repository.readForRecovery(this.scope, type, id))
+    return this.serialize(() => {
+      this.ensureReady()
+      return this.repository.readForRecovery(this.scope, type, id)
+    })
   }
 
   // -------------------------------------------------------------------------
```

## 2. Relevant final source code at 86b79fe

All line numbers below refer to the files at commit `86b79fe`.

### 2.1 Helper command line and descriptor passing

The parent opens the lock file and keeps the descriptor open (`storage.ts:103`). The exact helper command is:

```text
flock -n -x -E 42 3
```

The parent descriptor is handed to the helper as the fourth stdio slot (`storage.ts:123-125`):

```ts
123  const helper = spawnSync('flock', ['-n', '-x', '-E', '42', '3'], {
124    stdio: ['ignore', 'ignore', 'ignore', lockFd],
125  })
```

`stdio` index 3 means child fd 3. Node duplicates the parent's open descriptor into the child; both refer to the same open file description. The helper applies `flock` to child fd 3 and exits. The lock stays attached to the parent's descriptor.

### 2.2 Acquisition and exit-status handling (`quicksilver/governor/storage.ts:90-157`)

```ts
 90  export async function acquireGovernorProcessLock(lockPath: string): Promise<GovernorProcessLock> {
 91    if (typeof lockPath !== 'string' || lockPath.trim() === '') refuse('invalid-input', 'A governor lock path is required.')
 92    if (process.platform !== 'linux' && process.platform !== 'darwin') {
 93      refuse('store-failure', `Single-host governor storage locking is unsupported on ${process.platform}; no fallback is used.`)
 94    }
 95    const check = spawnSync('flock', ['--version'], { encoding: 'utf8' })
 96    if (check.error !== undefined || check.status !== 0) {
 97      refuse('store-failure', 'The kernel flock helper is unavailable; governor storage fails closed with no fallback.')
 98    }
 99    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
100    // Create, but never unlink or replace, the lock file. Keep this descriptor
101    // open for the whole lock lifetime: the flock is attached to its open file
102    // description, which the parent owns.
103    const lockFd = openSync(lockPath, 'a', 0o600)
104    let lockDev: number
105    let lockIno: number
106    try {
107      const descriptor = fstatSync(lockFd)
108      lockDev = descriptor.dev
109      lockIno = descriptor.ino
110    } catch (error) {
111      try {
112        closeSync(lockFd)
113      } catch {
114        // The lock was never acquired.
115      }
116      refuse('store-failure', `The governor lock file descriptor could not be checked: ${errorMessage(error)}`)
117    }
118    // Pass the open descriptor as child fd 3. `flock 3` applies LOCK_EX|LOCK_NB to
119    // the same open file description the parent holds and exits. Readiness is
120    // the helper's exit status, never a timer. Do not treat a helper crash after
121    // it applied the lock as failure to own it: on failure we close the parent
122    // descriptor, which releases any lock held on that description.
123    const helper = spawnSync('flock', ['-n', '-x', '-E', '42', '3'], {
124      stdio: ['ignore', 'ignore', 'ignore', lockFd],
125    })
126    if (helper.error !== undefined) {
127      try {
128        closeSync(lockFd)
129      } catch {
130        // Best effort on the failure path.
131      }
132      refuse('store-failure', `The governor lock helper could not start: ${helper.error.message}`)
133    }
134    if (helper.signal !== null) {
135      try {
136        closeSync(lockFd)
137      } catch {
138        // Best effort on the failure path.
139      }
140      refuse('store-failure', `The governor lock helper was terminated by signal ${helper.signal} before ownership was confirmed.`)
141    }
142    if (helper.status === 42) {
143      try {
144        closeSync(lockFd)
145      } catch {
146        // Best effort on the failure path.
147      }
148      refuse('conflict', `The governor state directory is already locked by another process: ${lockPath}`)
149    }
150    if (helper.status !== 0) {
151      try {
152        closeSync(lockFd)
153      } catch {
154        // Best effort on the failure path.
155      }
156      refuse('store-failure', `The governor lock helper exited with status ${String(helper.status)}.`)
157    }
```

Status handling summary:

- `0`: lock acquired on the parent's open file description.
- `42`: another owner holds the lock; parent descriptor is closed and `conflict` is refused.
- Signal: parent descriptor is closed and `store-failure` is refused.
- Any other non-zero status: parent descriptor is closed and `store-failure` is refused.
- Spawn error: parent descriptor is closed and `store-failure` is refused.

### 2.3 Ownership check (`quicksilver/governor/storage.ts:159-168`)

```ts
159    let held = true
160    const ownsDescriptor = (): boolean => {
161      if (!held) return false
162      try {
163        const descriptor = fstatSync(lockFd)
164        return descriptor.dev === lockDev && descriptor.ino === lockIno
165      } catch {
166        return false
167      }
168    }
```

What `isHeld()` actually verifies:

- The internal `held` flag is true.
- The saved parent descriptor number is still open (`fstatSync(lockFd)` succeeds).
- That open descriptor still refers to the same device and inode as the lock file opened at acquisition.

What it does NOT verify:

- It does not `stat` the lock file path and compare the current path inode with the held descriptor inode. If another process unlinks or replaces `governor.lock` while the lock is held, `isHeld()` still returns true because the original descriptor is still open and still refers to the old inode. A second process that opens the new file at the same path can acquire a separate flock. This is listed in Section 5.
- It does not prove that no non-cooperating writer is touching storage files. The lock is advisory.

### 2.4 Enforcement point in GovernorStorage

`GovernorStorage.ensureReady()` (`quicksilver/governor/storage.ts:797-810`):

```ts
797    /**
798     * Confirm lock ownership before every protected storage operation. The lock
799     * belongs to the parent's open descriptor; `isHeld()` checks that the
800     * descriptor is still open and still refers to the locked file. Loss of
801     * ownership is permanent fail-closed, never a retry or fallback.
802     */
803    ensureReady(): void {
804      if (!this.closed && !this.failClosed && !this.lock.isHeld()) {
805        this.failClosed = true
806        this.failClosedReason = 'governor process lock ownership was lost'
807      }
808      const error = this.failClosedError()
809      if (error !== undefined) throw error
810    }
```

`ensureReady()` runs inside the FIFO `serialize` queue before the operation body. Public methods and their check paths:

| Public method | Lines | Ownership check path |
|---|---|---|
| `beginAttempt` | 847-854 | calls `beginAttemptInternal`, which calls `ensureReady()` at 1003 |
| `writeRecord` | 856-862 | calls `writeRecordInternal`, which calls `ensureReady()` at 1049 |
| `recordWritesApplied` | 864-866 | calls `recordWritesAppliedInternal`, which calls `ensureReady()` at 1142 |
| `recordBusinessCommit` | 868-873 | calls `recordBusinessCommitInternal`, which calls `ensureReady()` at 1165 |
| `completeAttempt` | 875-877 | calls `completeAttemptInternal`, which calls `ensureReady()` at 1221 |
| `performOperation` | 884-942 | calls `ensureReady()` at 892, and calls the internal methods that also check |
| `get` | 945-950 | calls `ensureReady()` at 947 |
| `list` | 952-957 | calls `ensureReady()` at 954 |
| `readRecordForRecovery` | 959-964 | calls `ensureReady()` at 961 (changed by this commit) |
| `readRecovered` | 967-972 | calls `ensureReady()` at 969 (changed by this commit) |

Public methods that do not call `ensureReady()`:

- `close()` (838-841): shutdown path; marks closed and releases.
- `isFailClosed()` (783-785), `failClosedError()` (787-795), `blockedAttempts()` (812-814), `recoveryReport()` (816-826): in-memory state getters, no storage reads or writes.
- `serialize()` (829-836): queue helper only.
- `openGovernorStorage` / `GovernorStorage.open()`: recovery runs after the lock is acquired and before the object is returned (lock at 726, recovery after construction).

Public property access (`storage.repository`, `storage.audit`, `storage.recoveryLog`) does not pass through `ensureReady()`. That remains a documented bypass.

### 2.5 Shutdown and release

Normal close (`quicksilver/governor/storage.ts:838-841`):

```ts
838    async close(): Promise<void> {
839      this.closed = true
840      await this.lock.release()
841    }
```

Release guard (`quicksilver/governor/storage.ts:173-195`):

```ts
173      async release(): Promise<void> {
174        if (!held) return
175        // Close the descriptor only if it still refers to the locked file. A
176        // descriptor closed or lost outside this lock object may have been
177        // reused by the runtime; never close an unrelated descriptor.
178        let ownsLockFile = false
179        try {
180          const descriptor = fstatSync(lockFd)
181          ownsLockFile = descriptor.dev === lockDev && descriptor.ino === lockIno
182        } catch {
183          ownsLockFile = false
184        }
185        // Mark not held before closing. Closing the parent's last descriptor to
186        // this open file description releases the kernel lock.
187        held = false
188        if (ownsLockFile) {
189          try {
190            closeSync(lockFd)
191          } catch {
192            // The descriptor was already lost; the lock is not held.
193          }
194        }
195      },
```

Crash behavior is provided by the kernel: when the parent process exits or is killed, the kernel closes its descriptors. Closing the last descriptor to the open file description releases the `flock`. No code path is needed in the host for crash release.

## 3. Failure-injection and multi-process tests

The test helpers are at `quicksilver/governor/storage.test.ts:1121-1196`: `probeFlock` (1121-1124) runs a separate `flock -n -x -E 42 <path> /bin/true` probe process; `startStorageChild` (1128-1174) starts a real separate Node process that calls `openGovernorStorage`; `waitForExit` (1176-1183); `findOpenFdForPath` (1185-1196) scans `/proc/self/fd` on Linux.

### LK4 (`quicksilver/governor/storage.test.ts:1198-1241`)

```ts
1198  test('LK4: ownership is confirmed before each protected operation; lock loss makes storage fail closed', { skip: process.platform !== 'linux' }, async () => {
1199    const dir = await tempDir('governor-lk4-')
1200    const storage = await openGovernorStorage({ stateDir: dir, clock })
1201    try {
1202      await storage.performOperation({
1203        attemptId: 'attempt-before-loss',
1204        actor: 'tester',
1205        writes: [{ type: 'governor-proposal', id: 'proposal-before-loss', fields: { value: 'ok' } }],
1206        businessEvent: { event: 'proposal-submitted' },
1207      })
1208      const lockFd = findOpenFdForPath(storage.lockPath)
1209      // Failure injection: close the parent-owned lock descriptor behind the
1210      // storage object. This releases the kernel lock, like an unexpected loss.
1211      closeSync(lockFd)
1212      assert.equal(probeFlock(storage.lockPath), 0, 'the kernel lock is released when the parent descriptor closes')
1213      await assert.rejects(
1214        storage.get('governor-proposal', 'proposal-before-loss'),
1215        (error: unknown) =>
1216          error instanceof QuicksilverRefusal &&
1217          error.code === 'store-failure' &&
1218          error.message.includes('lock ownership was lost'),
1219      )
1220      assert.equal(storage.isFailClosed(), true)
1221      await assert.rejects(
1222        storage.performOperation({
1223          attemptId: 'attempt-after-loss',
1224          actor: 'tester',
1225          writes: [{ type: 'governor-proposal', id: 'proposal-after-loss', fields: { value: 'must-not-write' } }],
1226          businessEvent: { event: 'proposal-submitted' },
1227        }),
1228        refusesCode('store-failure'),
1229      )
1230      assert.equal(
1231        existsSync(join(dir, 'records', 'governor', 'governor-proposal', 'proposal-after-loss.json')),
1232        false,
1233        'no record is written after lock loss',
1234      )
1235      await assert.rejects(storage.list('governor-proposal'), refusesCode('store-failure'))
1236      await assert.rejects(storage.readRecordForRecovery('governor-proposal', 'proposal-before-loss'), refusesCode('store-failure'))
1237    } finally {
1238      await storage.close()
1239      await rm(dir, { recursive: true, force: true })
1240    }
1241  })
```

- Establishes: on Linux, in the product storage object in the same process, closing the real lock descriptor makes the next `get` refuse with `lock ownership was lost`; storage becomes fail-closed; later `performOperation`, `list`, and `readRecordForRecovery` refuse; no record file is created for the refused write.
- Does not establish: a replaced or unlinked lock file path (only descriptor close is tested); behavior on non-Linux (test is skipped there); behavior when a different process takes the lock and the original process keeps running (the probe acquires and releases, and the original process refuses because its descriptor is closed, not because another owner is active).

### LK5 (`quicksilver/governor/storage.test.ts:1243-1275`)

```ts
1243  test('LK5: helper death after acquisition cannot release the parent-owned kernel lock', async () => {
1244    const dir = await tempDir('governor-lk5-')
1245    const lockPath = join(dir, 'helper-death.lock')
1246    const fd = openSync(lockPath, 'a', 0o600)
1247    try {
1248      // Failure injection: a helper locks the inherited parent descriptor and
1249      // is then killed with SIGKILL before it can exit normally.
1250      const killed = spawnSync('/bin/sh', ['-c', 'flock -n -x -E 42 3 || exit 42; kill -KILL $$'], {
1251        stdio: ['ignore', 'ignore', 'ignore', fd],
1252      })
1253      assert.equal(killed.signal, 'SIGKILL', 'the helper was terminated after applying the lock')
1254      assert.equal(probeFlock(lockPath), 42, 'the lock remains held after helper death because the parent descriptor owns it')
1255    } finally {
1256      closeSync(fd)
1257    }
1258    assert.equal(probeFlock(lockPath), 0, 'closing the parent descriptor releases the lock')
1259
1260    const lock = await acquireGovernorProcessLock(join(dir, 'product.lock'))
1261    try {
1262      assert.ok(lock.helperPid !== undefined)
1263      assert.throws(
1264        () => process.kill(lock.helperPid!, 0),
1265        (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH',
1266        'the flock helper has already exited while the parent still owns the lock',
1267      )
1268      assert.equal(lock.isHeld(), true)
1269      assert.equal(probeFlock(lock.path), 42, 'a second process cannot acquire the lock after the helper exits')
1270    } finally {
1271      await lock.release()
1272    }
1273    assert.equal(probeFlock(lock.path), 0)
1274    await rm(dir, { recursive: true, force: true })
1275  })
```

- Establishes: a helper that locks an inherited parent descriptor and is killed with SIGKILL does not release the lock (separate probe process still sees exit 42); closing the parent descriptor releases it (probe exit 0). With the product `acquireGovernorProcessLock`, the helper PID is already gone (`ESRCH`) while `isHeld()` is true and the probe still sees the lock held.
- Does not establish: killing a live helper inside the product `acquireGovernorProcessLock` path itself (the product helper exits before acquisition returns, so there is no live helper after return); an actual storage read or write after helper death (that uses the same `isHeld()` path exercised by LK1/LK3/open tests); non-Linux behavior.

### LK6 (`quicksilver/governor/storage.test.ts:1277-1303`) and helper lines 1128-1183

```ts
1277  test('LK6: a second process cannot enter the protected storage operation while the owner is active, and normal close releases the lock', async () => {
1278    const dir = await tempDir('governor-lk6-')
1279    const lockPath = join(dir, 'governor.lock')
1280    const owner = startStorageChild(dir)
1281    try {
1282      await owner.ready
1283      assert.equal(probeFlock(lockPath), 42)
1284      await assert.rejects(openGovernorStorage({ stateDir: dir, clock }), refusesCode('conflict'))
1285      owner.child.stdin?.write('close')
1286      const exit = await waitForExit(owner.child)
1287      assert.equal(exit.code, 0, 'the owner closed normally')
1288      const reopened = await openGovernorStorage({ stateDir: dir, clock })
1289      try {
1290        await reopened.performOperation({
1291          attemptId: 'attempt-after-normal-close',
1292          actor: 'tester',
1293          writes: [{ type: 'governor-proposal', id: 'proposal-after-close', fields: { value: 'ok' } }],
1294          businessEvent: { event: 'proposal-submitted' },
1295        })
1296      } finally {
1297        await reopened.close()
1298      }
1299    } finally {
1300      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL')
1301      await rm(dir, { recursive: true, force: true })
1302    }
1303  })
```

`startStorageChild` starts a real separate Node process (`spawn(process.execPath, [...])`) that imports and calls `openGovernorStorage` and prints `READY`. The parent then probes and tries the product open path.

- Establishes: with a real separate owner process holding the product lock, a direct flock probe gets 42 and a second `openGovernorStorage` in the test process refuses with `conflict`; after the owner receives `close`, its `storage.close()` exits normally and the test process can open and perform an operation.
- Does not establish: simultaneous writes by the child owner during the parent refusal attempt (the child only opens and then closes); a replaced lock file; non-Linux platforms.

### LK7 (`quicksilver/governor/storage.test.ts:1305-1326`)

```ts
1305  test('LK7: a crashed owner process releases the lock so no second owner can overlap with a live one', async () => {
1306    const dir = await tempDir('governor-lk7-')
1307    const lockPath = join(dir, 'governor.lock')
1308    const owner = startStorageChild(dir)
1309    try {
1310      await owner.ready
1311      assert.equal(probeFlock(lockPath), 42)
1312      owner.child.kill('SIGKILL')
1313      const exit = await waitForExit(owner.child)
1314      assert.equal(exit.signal, 'SIGKILL')
1315      assert.equal(probeFlock(lockPath), 0, 'the kernel releases the parent descriptor lock on process crash')
1316      const next = await openGovernorStorage({ stateDir: dir, clock })
1317      try {
1318        await next.get('governor-proposal', 'any')
1319      } finally {
1320        await next.close()
1321      }
1322    } finally {
1323      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill('SIGKILL')
1324      await rm(dir, { recursive: true, force: true })
1325    }
1326  })
```

- Establishes: a real separate owner process killed with SIGKILL releases the kernel lock (probe exit 0) and a new `openGovernorStorage` can open and read. The child did not close normally.
- Does not establish: that a crash during an in-flight write leaves durable state correct (recovery tests cover other paths); replaced lock file; non-Linux platforms.

### Earlier LK tests that still bear on lock behavior

- LK1 (`storage.test.ts:1054-1081`): same-process product `openGovernorStorage` refuses a second open with `conflict`, close releases, reopen succeeds, lock file inode does not change. Same process, not a second process.
- LK2 (`storage.test.ts:1083-1103`): locks are scoped per state directory and lock files stay present after release. Same process.
- LK3 (`storage.test.ts:1105-1119`): direct `acquireGovernorProcessLock` refuses a second acquire in the same process, `isHeld()` toggles, release allows next acquire. Same process.

### Lock-related cases not executed

- `LK8` from the original proposed test list was never implemented in `storage.test.ts` and was not executed.
- The original proposed platform/filesystem matrix tests (unsupported OS, unsupported or remote filesystem) remain unexecuted.
- No test exercises lock file replacement or deletion while the lock is held.

## 4. Exact test commands and results

Environment at the time of the runs:

- Node: `v24.22.1`
- flock: `flock from util-linux 2.39.3` (`/usr/bin/flock`)
- OS: `Linux 7.0.0-38-generic` (`x86_64`)
- Commit under test: `86b79fe36c89cc2dfb4e5c56423c22a39e2fa42f`

### Focused storage suite

Command:

```bash
node --experimental-strip-types --no-warnings --test quicksilver/governor/storage.test.ts
```

Result: **39 tests, 39 pass, 0 fail**, exit code `0` (duration 16385.865663 ms).

Tests in that run:

- Existing: NS1; NW1, NW2, NW3, NW4, NW5, NW6, NW7; AT1, AT2, AT3, AT4, AT5; DI1; DI2 / RC1; DI3 / RC2; DI4 / RC3; RC4; RC5; RC6 / RO1; RO2; RO3; RC7; RO4; RO5; RO6; RO7; RO8; DI5; CW1; CW2; CW3; LK1; LK2; LK3.
- New in 86b79fe: LK4, LK5, LK6, LK7.

### TypeScript check

Command:

```bash
npx tsc -p quicksilver --noEmit
```

Result: exit code `0`, no diagnostics.

### CMS suite

Command:

```bash
npm run cms:test
```

Result: **175 tests, 175 pass, 0 fail**, exit code `0` (duration 25496.568311 ms).

### What was NOT run

- A full single `npm run verify` after `86b79fe` was NOT run. Earlier stage runs are not evidence for this commit.
- No hosted CI was run. GitHub Actions is billing-locked and must not be called green hosted CI. No hosted CI result is claimed.
- No macOS run and no other-platform run. The lock tests ran on Linux only.
- No remote/NFS filesystem test.
- No test of lock file replacement, unlink, or recreation while held.
- `seed:test`, `parity:test`, native C1/C2, and rehearsal verifiers were not rerun for this correction; only the focused storage suite, type check, and `cms:test` were run after `86b79fe`.

## 5. Updated limitations

### Platform and validation

- The lock correction is validated on Linux only (Node v24.22.1, util-linux flock 2.39.3, Linux 7.0.0-38-generic).
- The platform gate at `storage.ts:92-94` still allows `darwin` as well as `linux`. macOS behavior is untested. On macOS the code first runs `flock --version` (`storage.ts:95-98`); if the util-linux `flock` command (including the fd-number form `flock -n -x -E 42 3`) is absent or incompatible, opening fails closed with `store-failure`. If a compatible `flock` exists, the behavior is unverified.
- Other platforms are refused by the gate. There is no fallback.

### Advisory-lock boundary

`flock` is advisory. It only coordinates processes that use the same protocol on the same lock file path.

- Protected: Governor host processes that call `openGovernorStorage` (or `acquireGovernorProcessLock`) with the same `stateDir`, and therefore the same `governor.lock`. Their public `GovernorStorage` read and write methods run `ensureReady()` before each operation.
- Not protected: any process, script, tool, backup restore, or unsupported direct-write path that writes `records/`, `governor-audit.jsonl`, `recovery-log.jsonl`, or the recovery checkpoint directly without taking the same `flock`. Advisory locking does not stop these writers and must not be represented as protecting against them.
- Gate 1 lifecycle is NOT protected: `quicksilver/governor/lifecycle.ts` and `charter.ts` still use the plain repository path. The storage foundation is not wired into Gate 1. This correction makes no Gate 1 protection claim.
- Direct field access bypass: `GovernorStorage.repository`, `.audit`, and `.recoveryLog` are public fields. Calling them directly bypasses `GovernorStorage.ensureReady()` and the serialization queue. Supported callers must use `GovernorStorage` methods.
- `GovernorRecoveryLog` and `GovernorAuditLog` can also be constructed directly, as tests do; those standalone instances are outside the lock wrapper.

### Remaining assumptions and failure cases

- **Lock file replaced or deleted while held:** `isHeld()` checks the open descriptor with `fstatSync(lockFd)` against the saved device and inode. It does NOT stat the lock file path. If another process unlinks or replaces `governor.lock` while the lock is held, `isHeld()` still returns true because the original descriptor is still open on the old inode. A second process that opens the new path can acquire a separate `flock` on the new inode. The code never unlinks or replaces the lock file itself, but it does not detect an external replacement. This case is not tested.
- **`flock` missing or wrong binary:** if `flock` is missing or `flock --version` fails, opening refuses with `store-failure` and no fallback. The code resolves `flock` through `PATH`; a different executable named `flock` that exits 0 without applying the lock would defeat acquisition. Trust in the executable is assumed and not tested.
- **Process killed:** SIGKILL or any parent exit lets the kernel close the parent descriptor and release the lock. LK7 covers owner SIGKILL. An in-flight write at that instant may be incomplete; the earlier durable-write/recovery design handles partial files and recovery classifications, which this correction does not change.
- **Descriptor closed or lost outside the lock object:** `isHeld()` returns false on `fstatSync` failure or device/inode mismatch. `ensureReady()` sets permanent fail-closed state with reason `governor process lock ownership was lost`. Release closes the descriptor only when it still refers to the lock file. LK4 injects a closed descriptor in-process.
- **Two hosts on remote or shared filesystems (NFS and similar):** the design is single-host. `flock` behavior on NFS or other remote filesystems can be local-only or emulated depending on mount and server support. The startup probe (`probeDurableFilesystemSync`) checks fsync and rename on the records directory, not distributed lock semantics. No remote filesystem test was run; this is not a multi-host lock.
- **Unsupported filesystems:** a filesystem that fails fsync/rename fails the startup probe. A filesystem that accepts those calls but has non-standard `flock` semantics is not detected.
- **Hardware power-loss durability:** unchanged non-guarantee. Successful fsync and rename calls verify runtime support on the test filesystem only. They do not prove hardware or power-loss durability.
- **Helper lifetime and readiness:** readiness is the synchronous exit status of `spawnSync`; no timer is used. The helper exits before acquisition returns. Helper death after applying the lock cannot release the parent descriptor's lock (LK5), while a helper spawn error, signal, or non-zero status closes the parent descriptor and fails closed.
- **Event loop:** `spawnSync` blocks the event loop while the short-lived helper runs. This is bounded to lock acquisition and is not a failure case, but it is a behavior note.
- **Lock file creation durability:** the lock file is created and opened for the advisory lock; it is not fsynced because its contents are not lock state. Crash release depends on kernel descriptor closure, not file contents.
- **Other failure cases found by inspection:** no other bypass was found in `GovernorStorage` public methods. The known bypasses are direct field access and direct writers listed above. `openGovernorStorage` recovery runs under the lock before the storage object is returned.

## Review status

Nothing in this document is marked accepted. Acceptance, execution, and verification remain separate states. Gate 1 remains unaccepted. Gate 2 remains unauthorized. The next decision belongs to the owner.
