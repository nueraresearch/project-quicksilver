# Gate 1 acceptance

## Decision

Gate 1 is **ACCEPTED** for the synthetic, local, single-host scope, dated
2027-01-01.

The decision was made by the assistant under owner delegation. Jeremy gave the
following authorizations:

- "you have a greenlight on those 4 calls when you can handle them"
- "if it looks good to you it looks good to me"

This is a harness-quality acceptance. It is not a research claim and not a
safety claim.

## Scope accepted

The acceptance covers the five Gate 1 steps:

1. Audit read-only support and hardened integrity-failure persistence.
2. Recovery integration in `GovernorStorage.open()`.
3. Non-destructive migration and startup classification.
4. Lifecycle and charter integration through the narrow operation port.
5. Host startup wiring and shutdown.

It also covers the Gate 1 core integrity items: charter, identity, governance
eligibility, authorization separation, approval binding, audit integrity, and
lifecycle.

## Evidence relied on

All evidence is local only. GitHub Actions is billing-locked, so this is not
hosted CI evidence.

- `npm run verify` -> `VERIFY PASSED: 2123/2123 tests passed; type checks passed.`, exit 0.
- `npx tsc -p quicksilver --noEmit` -> exit 0.
- `npm run cms:test` -> 218/218 passed, exit 0.
- Focused Step 5 suite -> 10/10 passed.
- Focused governor and host suites from Step 4 -> 117/117 passed.
- Focused storage, migration and audit suites from Step 3 -> 73/73 passed.
- `npm run build --workspace=@quicksilver/web` -> exit 0.

## Limits accepted as documented

- Preconditions are declared-only.
- Laundering detection uses the fixed synonym table only.
- Audit is tamper-evident only.
- The lock is advisory for cooperating `GovernorStorage` processes and
  Linux-only.
- Host-process trust boundary.
- Recovery is not ownership-checked per operation.
- There is no in-process retry of the failure-record write.
- Crash behavior is simulated, not a real process kill.
- Migration source quiescence is operator-backed.
- Migration does not take the target lock.
- Partial target data and empty staging directories are not cleaned.
- Shutdown has no timeout and waits for in-flight work.
- A `fresh` state is refused and startup never auto-migrates.
- No execution or verifier capability exists yet.

## Not accepted / out of scope

- Gate 2.
- Gate 3.
- Any execution or verification capability.
- Production deployment.
- Network exposure.
- Real-world execution.
- Any claim of general safety or autonomous governance.
- Any merge to `main`.

## Review basis and its limit

This acceptance rests on the executed test evidence, the Steps 2-3 and Step 4
review packages, and the recorded limitations. A line-by-line independent
source audit was not performed. Gate 2 is the adversarial gate that must test
these limits.

## Repository state

- Branch: `governor/storage-foundation`.
- Head at acceptance: `96797fd86426065166e5235fa5062007dacf6803`.
- Pull request: PR #214, draft.
- Nothing is merged.
- `main` is at `4029d0cab72535d2141cc700d97d1aebc9274120`.
