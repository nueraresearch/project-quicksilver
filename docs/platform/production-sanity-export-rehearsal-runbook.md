# Production Sanity export rehearsal runbook

Rehearse a real production Sanity export against the native stores in a
disposable directory. Do not import into production, do not write to Sanity, and
do not commit export content, asset IDs, tenant IDs, URLs or tokens. This
runbook does not run against real data yet.

Use Node 22 and run commands from the repository root. Set a private directory
outside the worktree and a read-only Viewer token:

```sh
: "${QS_REHEARSAL_DIR:?set QS_REHEARSAL_DIR to a private directory outside the repo}"
: "${SANITY_PROJECT_ID:?set SANITY_PROJECT_ID}"
: "${SANITY_DATASET:?set SANITY_DATASET}"
: "${SANITY_API_VERSION:?set SANITY_API_VERSION, for example 2024-01-01}"
: "${SANITY_READ_TOKEN:?set SANITY_READ_TOKEN to a Viewer token}"
: "${QS_TENANT:?set QS_TENANT to the approved test tenant}"
export QS_REHEARSAL_DIR SANITY_PROJECT_ID SANITY_DATASET SANITY_API_VERSION QS_TENANT
install -d -m 700 "$QS_REHEARSAL_DIR/content/raw" "$QS_REHEARSAL_DIR/assets/binaries" \
  "$QS_REHEARSAL_DIR/tombstones" "$QS_REHEARSAL_DIR/native-store"
git rev-parse HEAD origin/main | tee "$QS_REHEARSAL_DIR/commit-sha.txt"
node --version | tee "$QS_REHEARSAL_DIR/node-version.txt"
```

Freeze Sanity writes for the export window. Discard the run if any write occurs
during the window.

## 1. Export and snapshot the source

Use the Viewer token only. Unset any write token so a command cannot write:

```sh
env -u SANITY_WRITE_TOKEN -u SANITY_AUTH_TOKEN \
  SANITY_AUTH_TOKEN="$SANITY_READ_TOKEN" \
  npx sanity datasets export "$SANITY_DATASET" "$QS_REHEARSAL_DIR/content/source-raw.tar.gz" \
  --project-id "$SANITY_PROJECT_ID" --raw --overwrite

tar -tzf "$QS_REHEARSAL_DIR/content/source-raw.tar.gz" | head -40
tar -xzf "$QS_REHEARSAL_DIR/content/source-raw.tar.gz" -C "$QS_REHEARSAL_DIR/content/raw"

DOCS=$(find "$QS_REHEARSAL_DIR/content/raw" -type f \
  \( -name 'data.jsonl' -o -name 'documents.jsonl' \) -print -quit)
test -n "$DOCS"
cp "$DOCS" "$QS_REHEARSAL_DIR/content/source-raw.jsonl"

sha256sum "$QS_REHEARSAL_DIR/content/source-raw.tar.gz" \
  "$QS_REHEARSAL_DIR/content/source-raw.jsonl" | tee "$QS_REHEARSAL_DIR/content/sha256.txt"
wc -l "$QS_REHEARSAL_DIR/content/source-raw.jsonl" | tee "$QS_REHEARSAL_DIR/content/line-count.txt"
```

Keep `source-raw.jsonl` unchanged. For the native-store rehearsal, make a copy
that contains only the content types the legacy harness maps. Keep asset and
system documents in `source-raw.jsonl` for the asset check:

```sh
node -e '
const fs = require("node:fs")
const keep = new Set([
  "organization", "capability", "policy", "entity", "department", "objective",
  "evidence", "decision", "workflow", "shadowRecommendation", "contact",
  "commitment", "scheduledItem", "review", "metric", "contentReview",
])
const docs = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse)
const kept = docs.filter((doc) => keep.has(doc._type))
fs.writeFileSync(process.argv[2], kept.map((doc) => JSON.stringify(doc)).join("\n") + "\n")
const byType = {}
for (const doc of docs) byType[doc._type] = (byType[doc._type] ?? 0) + 1
console.log(JSON.stringify({ total: docs.length, kept: kept.length, byType }, null, 2))
' "$QS_REHEARSAL_DIR/content/source-raw.jsonl" \
  "$QS_REHEARSAL_DIR/content/content-supported.jsonl" \
  | tee "$QS_REHEARSAL_DIR/content/counts-by-type.json"
```

## 2. Rehearse the native stores

Run against a fresh disposable root. The harness writes only to `--root` and
reads no Sanity client or token:

```sh
set -o pipefail
npm run native:rehearsal:legacy -- \
  --root "$QS_REHEARSAL_DIR/native-store" \
  --source "$QS_REHEARSAL_DIR/content/content-supported.jsonl" \
  --tenant "$QS_TENANT" \
  2>&1 | tee "$QS_REHEARSAL_DIR/rehearsal-run1.log"
echo "run1_exit=${PIPESTATUS[0]}"
```

Run the same command again with the same `--root` into
`rehearsal-run2.log`. Run 2 must print `0 writes`, all records already matched,
the same domain counts and digests, and the same total digest.

Capture from each log:

- source document count and domain count;
- `import: <n> writes, <n> already matched, <n> drifted`;
- each `domain ...: legacy N, native M, digest ... = legacy ...` line;
- `total: ... records, digest sha256:...`;
- `absent fields: none across ... domains`;
- `LEGACY SANITY REHEARSAL OK: ...` and exit code 0.

Exit 0 alone is not a pass. Require the `LEGACY SANITY REHEARSAL OK` line, zero
drift, zero absent fields, and matching equality on every domain. Exit 1 means a
count or digest mismatch, stored drift, or a store failure. Exit 2 means invalid
input or an unsupported document; stop and fix the export mapping, not the
source export.

## 3. Check assets

Query every asset document, including orphans, with the Viewer token:

```sh
env -u SANITY_WRITE_TOKEN -u SANITY_AUTH_TOKEN \
  SANITY_AUTH_TOKEN="$SANITY_READ_TOKEN" \
  npx sanity documents query \
  '*[_type in ["sanity.imageAsset","sanity.fileAsset"]]' \
  --project-id "$SANITY_PROJECT_ID" --dataset "$SANITY_DATASET" \
  --api-version "$SANITY_API_VERSION" \
  > "$QS_REHEARSAL_DIR/assets/asset-documents.json"
```

Export with assets enabled and extract binaries without transcoding or editing.
Place each binary in `$QS_REHEARSAL_DIR/assets/binaries/` with the exact source
asset `_id` as the flat filename. Export with:

```sh
env -u SANITY_WRITE_TOKEN -u SANITY_AUTH_TOKEN \
  SANITY_AUTH_TOKEN="$SANITY_READ_TOKEN" \
  npx sanity datasets export "$SANITY_DATASET" "$QS_REHEARSAL_DIR/content/export-with-assets.tar.gz" \
  --project-id "$SANITY_PROJECT_ID" --overwrite
```

Build and verify the manifest:

```sh
node scripts/native-cms-asset-manifest.mjs build \
  --assets "$QS_REHEARSAL_DIR/assets/asset-documents.json" \
  --content "$QS_REHEARSAL_DIR/content/source-raw.jsonl" \
  --binaries "$QS_REHEARSAL_DIR/assets/binaries" \
  --out "$QS_REHEARSAL_DIR/assets/assets-manifest.json" \
  2>&1 | tee "$QS_REHEARSAL_DIR/assets/build.log"
echo "build_exit=${PIPESTATUS[0]}"

node scripts/native-cms-asset-manifest.mjs verify \
  --manifest "$QS_REHEARSAL_DIR/assets/assets-manifest.json" \
  --binaries "$QS_REHEARSAL_DIR/assets/binaries" \
  --content "$QS_REHEARSAL_DIR/content/source-raw.jsonl" \
  2>&1 | tee "$QS_REHEARSAL_DIR/assets/verify.log"
echo "verify_exit=${PIPESTATUS[0]}"
```

Require exit 0 and both lines:

```text
ASSET MANIFEST OK: ... digest sha256:...
ASSET MANIFEST VERIFY OK: ... digest sha256:...
```

Capture from `assets-manifest.json`: `assetCount`, `totalBytes`, `byType`,
`byStatus`, `referenceCounts.active`, `referenceCounts.tombstoned`,
`unresolvedTenantCount`, `duplicateCount`, `unresolvedCount`,
`hashMismatchCount`, `missingBinaryCount`, `extraBinaryCount`, `byTenant` (in
private notes only), and `assetsManifestDigest`.

Stop on any mismatch. A missing binary is a failure unless the asset is `purged`
with metadata and a declared SHA-256 and byte size; an active record that points
to a non-active asset fails; an unresolved reference, extra binary, duplicate
asset ID or hash mismatch fails. Non-zero `unresolvedTenantCount` needs an owner
decision before cutover. Do not fetch binaries from CDN URLs as a substitute for
the export.

## 4. Check tombstones

Reconcile only local files. Absence from an export is not deletion evidence.
Build `baseline.jsonl` and `current.jsonl` from the frozen baseline and current
exports with explicit approved `tenantId` on each record. Use immutable deletion
evidence from `sanity-history`, `operator-confirmed` or `retention-policy`;
`export-diff` is rejected. Use native tombstone events for `--tombstones`
(`state`, `tombstoneId`, `tenantId`, `documentId`, `documentType`, digests and
evidence fields are defined in `scripts/native-cms-tombstone-reconcile.mjs`).
Add `creations.jsonl`, `audit-events.jsonl` and paired `scope.json` files when
those events exist.

```sh
node scripts/native-cms-tombstone-reconcile.mjs reconcile \
  --baseline "$QS_REHEARSAL_DIR/tombstones/baseline.jsonl" \
  --current "$QS_REHEARSAL_DIR/tombstones/current.jsonl" \
  --deletions "$QS_REHEARSAL_DIR/tombstones/deletions.jsonl" \
  --tombstones "$QS_REHEARSAL_DIR/tombstones/native-tombstones.jsonl" \
  --creations "$QS_REHEARSAL_DIR/tombstones/creations.jsonl" \
  --audit "$QS_REHEARSAL_DIR/tombstones/audit.jsonl" \
  --scope "$QS_REHEARSAL_DIR/tombstones/baseline-scope.json" \
  --current-scope "$QS_REHEARSAL_DIR/tombstones/current-scope.json" \
  --json > "$QS_REHEARSAL_DIR/tombstones/reconcile.json"
echo "reconcile_exit=$?"
```

Require exit 0 and `"ok": true`, `"blockerTotal": 0`. Capture baseline and
current counts, deletion totals and eligible/pre-baseline counts, creation count,
tombstone event and group counts, latest deleted/restored counts, all
classification counts, every blocker count, and the exit code. Any blocker stops
the run: unexplained missing, unexpected deletion, restored missing, restore
audit mismatch, resurrected, tombstone mismatch, changed record, unexplained
extra, creation gap, duplicate tombstone, scope excluded or cross-tenant.

## 5. Record the evidence

Keep the private export, manifests and logs outside the repository. Write only
redacted counts, type/MIME summaries, digests, exit codes and pass/fail lines in
the repository evidence page. Do not include document, asset, tenant, user or
actor IDs, URLs, storage keys, filenames, payloads or tokens. Stop on any
nonzero exit, drift, digest mismatch, missing asset, ambiguity or open blocker.
