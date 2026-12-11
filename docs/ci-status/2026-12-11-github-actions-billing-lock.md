# GitHub Actions is locked for billing (2026-12-11)

GitHub Actions did not run jobs for this work. The Actions annotation says,
verbatim:

> The job was not started because your account is locked due to a billing issue.

## Affected work

- Repository: `nueraresearch/project-quicksilver`
- Pull request: **#170** (native host shadow store), head commit `a6f98cf`
- Workflow run: `48863347816`
- Job: `150259932897`

The job was created and then failed before any step started. No test, build,
type check or deployment step ran in Actions for that commit. The same billing
lock applies to later runs, including this host-shadow removal change, until
the account billing issue is cleared.

Vercel also failed on the same commit. That failure is independent of this
billing lock and the same Vercel failure already existed on `main` at `8455b03`.

## What is green

**Only local verification is green.** Do not read this or the pull request as
CI-green evidence.

On the final host-shadow removal tree (2026-12-11), run locally:

| Check | Result |
|---|---|
| `npm run verify` | PASSED: 1772/1772 tests passed; type checks passed |
| `npm run build --workspace=@quicksilver/web` | PASSED (production Next.js build) |
| `npm run check:clean-install`, with `.env.local` moved aside | PASSED: zero external configuration |
| `npm run native:rehearsal -- --root /tmp/qs-rehearsal-shadow` | 58 records in 14 domains; digest `sha256:1064bb4b64b9d575c02a9b47dd74135cc03aec693ac724889ce065fa449ed9b6`; second run identical |
| `npm run native:gate` | BLOCKED: 17 of 24 core capabilities are not native (this change does not claim a pass) |

The host-shadow change removes the legacy host shadow API, file store and
Sanity adapter. `apps/web/lib/native-shadow.test.ts` proves a Sanity-selected
shadow request is refused with 503 `sanity-shadow-not-native` and writes
nothing, so it cannot fall back to a legacy store.

Re-run the local commands above to reproduce the results. GitHub Actions
cannot start them while the account is locked for billing.
