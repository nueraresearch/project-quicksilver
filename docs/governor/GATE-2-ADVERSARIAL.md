# Gate 2 adversarial security gate

Status: **unaccepted**. Branch: `governor/gate-2-adversarial`. Baseline: accepted Gate 1 head
`dbcac6f8d075970c19b63ba93d2f9f132eb623b7`. Gate 2 does not start Gate 3, execution, or
verification capability.

This document records the Gate 2 mechanisms and coverage. Passing Gate 2 tests shows the
named attacks are refused; it does not prove general safety.

## Implemented mechanisms

- **Ed25519 human-authority assertions (`qsa2`)** in
  `quicksilver/host/authority-assertion.ts`.
  - The private key exists only in the trusted console
    (`QUICKSILVER_NATIVE_AUTHORITY_SIGNING_KEY`); the host receives only PEM public keys in
    `governor.authorityAssertionKeys`.
  - Every assertion carries a key id, principal, tenant, human flag, method, path, SHA-256
    body digest, unique `jti`, issue time, and expiry capped at 120 seconds.
  - Key status is `active`, `verify-only`, or `revoked`. Rotation promotes a new key to
    `active` and keeps the old key as `verify-only`; revocation refuses all assertions for
    that key id. Configuration requires exactly one active key.
  - `qsa1` shared-secret assertions and static service tokens cannot perform authority
    actions. There is no shared-secret authority fallback.
- **Body-bound single-use authority requests** in `quicksilver/host/server.ts` and
  `quicksilver/governor/gateway.ts`.
  - The host verifies the assertion against the exact request body before parsing it.
  - A used assertion `jti` is recorded in the persistent replay store and refused until
    expiry.
- **180-day keyed-HMAC replay tombstones** in `quicksilver/governor/replay.ts`.
  - The six authority actions (`bootstrap-charter`, `amend-charter`, `approve`, `accept`,
    `reject`, `resolve-quarantine`) record an HMAC-SHA256 digest of the exact request body
    before the action runs. Duplicate bodies are refused with `conflict`.
  - The HMAC key is configured with `governor.replayHmacKey` and an optional key id.
    During rotation, old keys are supplied through `governor.replayVerifyHmacKeys` so
    existing tombstones remain recognisable. Key material is never stored in the tombstone
    file.
  - Tombstones live in `governor.replayTombstonePath` (default under governor state),
    written with owner-only permissions. A malformed store fails closed.
  - Retention is 180 days. Expiry prunes only tombstones and spent assertion ids; it never
    deletes, invalidates, or shortens governance decisions, approvals, evidence, or audit
    records. After expiry, duplicate recognition is not guaranteed (accepted bounded G2
    replay limitation).
- **Trusted-host boundary** remains: request bodies are untrusted input; identity, role,
  and human authority come only from host authentication and server-side role mapping.

## Gate 2 item coverage

| Item | Code | Tests |
|---|---|---|
| Approval/authorization replay | `governor/lifecycle.ts` binding checks; `governor/replay.ts` | `governor/lifecycle.test.ts` (modified proposal, policy/charter invalidation), `governor/gate2-replay.test.ts` (approval copied to another proposal, valid bound proposal accepts) |
| Body binding | `host/authority-assertion.ts`, `host/server.ts` | `host/gate2-adversarial.test.ts` G2-AUTH-1/2, `host/governor-gateway.test.ts` Gate 2 host test |
| Single-use assertion and bounded G2 window | `host/authority-assertion.ts`, `governor/replay.ts`, `host/server.ts` | `host/gate2-adversarial.test.ts` G2-AUTH-2/3, G2-REPLAY-1/2; host replay test |
| Credential and role abuse | `host/config.ts`, `governor/gateway.ts`, `host/server.ts` | `governor/gateway.test.ts`, `host/governor-gateway.test.ts`, `governor/step5-host.test.ts` |
| Stored record and audit tampering | `governor/audit.ts`, `governor/storage.ts` | `governor/audit.test.ts`, `governor/storage.test.ts` |
| Audit chain rollback | `governor/audit.ts`, `governor/charter.ts` | `governor/audit.test.ts`, `governor/charter.test.ts` |
| Policy and charter changes after approval | `governor/lifecycle.ts` | `governor/lifecycle.test.ts` |
| Tenant isolation | `repository`, `governor/storage.ts`, `governor/lifecycle.ts` | `governor/lifecycle.test.ts`, `repository/repository.test.ts`, `governor/storage.test.ts` |
| Path traversal and symlink races | `governor/migration.ts`, `governor/storage.ts` | `governor/migration.test.ts` (external symlink, traversal, path validation), `governor/storage.test.ts` AR9 |
| Migration and startup failure handling | `governor/migration.ts`, `host/server.ts` | `governor/migration.test.ts` MG1–MG10, `governor/step5-host.test.ts` S5-1–S5-7 |
| Trusted host and untrusted input | `host/config.ts`, `governor/gateway.ts`, `host/server.ts` | `host/governor-gateway.test.ts`, `governor/gateway.test.ts`, `host/gate2-adversarial.test.ts` |

## Limits

- Trusted-console private-key compromise permits minting authority assertions for 120
  seconds until the key is revoked; revocation and rotation are explicit configuration.
- A consumed assertion or tombstone is recorded before the action. A crash after recording
  and before completing the action refuses a retry of the same bytes; this fails closed.
- After 180 days, replay of an old authority body is not guaranteed to be detected. This
  is the recorded bounded G2 decision. Governance records remain permanent.
- Static service credentials remain limited to non-human-authority operations
  (`status`, `submit`, `evaluate`, and other explicitly non-authority service actions).
- Gate 2 tests are deterministic and credential-free. They do not prove general safety or
  authorize Gate 3, execution, or verification.
