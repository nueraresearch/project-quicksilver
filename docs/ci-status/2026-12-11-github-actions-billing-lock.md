# GitHub Actions is locked for billing (2026-12-11)

GitHub Actions did not start jobs for this work. The Actions annotation says,
verbatim:

> The job was not started because your account is locked due to a billing issue.

## Affected work

- Repository: `nueraresearch/project-quicksilver`
- Current `main` when this note was written: `7bbb071` (PR #172 merged)
- This change: PR **#173**
- Where the lock was observed most recently: PR **#172**, commit `d01ab0d`,
  workflow run `48866939922`
- Earlier observation: PR **#170**, commit `a6f98cf`, run `48863347816`,
  job `150259932897`

Run `48866939922` created seven jobs (`150272697547`, `150272697850`,
`150272697926`, `150272697981`, `150272697987`, `150272698014`,
`150272698126`). Each one completed as `failure` after about two seconds,
before any step started. Their annotations all say the quote above. No test,
build, type check or deployment step ran in Actions for that commit.

No Actions run was created for PR #173. The Actions runs API returned zero
runs for the first PR head `bc37f82`; only Vercel created a check. The billing
lock still applies until the account issue is cleared.

Vercel also failed on the #170 commit. That failure is independent of this
billing lock, and the same Vercel failure already existed on `main` at `8455b03`.

## What is green

**Only local verification is green.** Do not read this note or the pull request
as CI-green evidence.

On the final tree for this change, run locally:

| Check | Result |
|---|---|
| `npm run verify` | PASSED: 1773/1773 tests passed; type checks passed |
| `npm run build --workspace=@quicksilver/web` | PASSED (production Next.js build) |
| `npm run check:clean-install`, with `.env.local` moved aside | PASSED: zero external configuration |
| `npm run native:rehearsal -- --root /tmp/qs-rehearsal-shadow` | 58 records in 14 domains; digest `sha256:1064bb4b64b9d575c02a9b47dd74135cc03aec693ac724889ce065fa449ed9b6`; the second run is identical |
| `npm run native:gate` | BLOCKED: 17 of 24 core capabilities are not native (this change does not claim a pass) |

This change routes the Onboard CLI, Operate and What-if onto the native
tenant-scoped host shadow store. The legacy host shadow API, per-intent file
log, learner file and Sanity adapter are deleted. The repo-wide removal test
fails if a file or Sanity shadow writer reappears. `apps/web/lib/native-shadow.test.ts`
proves a Sanity-selected shadow request is refused with 503
`sanity-shadow-not-native` and writes nothing, so it cannot fall back to a
legacy store.

Re-run the local commands above to reproduce the results. GitHub Actions
cannot start them while the account is locked for billing.
