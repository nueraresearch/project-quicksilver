# Governor authentication boundary (Gate 1 implementation note)

This note records the narrow authentication-boundary implementation built on top
of Phase 2 Gate 1 (`a110643`). It does not accept Gate 1, does not start Gate 2,
and does not change the approved Phase 1 specification
(`docs/governor/PHASE-1-GOVERNANCE-SPEC.md`, revision 3, `0e81a31`).

## Scope

Implemented:

- Trusted server-side governor role mapping (`quicksilver/governor/roles.ts`).
- Protected governor gateway (`quicksilver/governor/gateway.ts`) exposed through
  the native host at `POST /api/governor/actions`.
- OIDC-only human authority console route
  (`apps/web/app/api/governor/authority/route.ts`,
  `apps/web/lib/governor-authority.ts`).
- Removal of raw lifecycle and charter authority methods from the governor
  barrel (`quicksilver/governor/index.ts`).
- Config refusals for static authority tokens, bootstrap roles, lifecycle
  tokens, and mismatched service roles (`quicksilver/host/config.ts`).
- Local negative authentication and security tests.

Not implemented:

- No static bootstrap token and no bootstrap credential path.
- No online recovery credential; emergency recovery remains an offline
  OS-owner procedure with its own documentation.
- No verification execution actions (Gate 3 is not started).

## Human authentication chain

1. The browser signs in through the existing OIDC flow in
   `apps/web/lib/oidc-browser-auth.ts`. The OIDC ID token is verified
   (signature, issuer, audience, expiry, nonce) and mapped through the
   owner-managed OIDC allowlist (`apps/web/lib/oidc-identities.ts`,
   `QUICKSILVER_OIDC_USERS`). A session cookie is stored server-side.
2. `readOidcBrowserSession()` reads only that OIDC session. It refuses when OIDC
   is not configured and never falls back to local sign-in.
3. `POST /api/governor/authority` requires:
   - no `Authorization` header (pasted per-person tokens, the shared supervisor
     token, and unknown tokens are refused);
   - a configured OIDC client (`oidcConfigProblems(env)` is empty);
   - a valid OIDC browser session mapped to principal `jeremy-bebe`.
   It refuses when OIDC is not configured, including for charter bootstrap.
4. The route rejects body fields that name a principal, role, credential, or
   human flag. It accepts only authority actions: `bootstrap-charter`,
   `amend-charter`, `approve`, `accept`, `reject`, `resolve-quarantine`.
5. The route mints a short-lived host assertion for tenant `governor`, principal
   `jeremy-bebe`, `human: true`, bound to `POST /api/governor/actions`, and
   sends the action to the native host. No static token is used.
6. The native host authenticates the assertion with the existing host path
   (`quicksilver/host/auth.ts`) and passes the authenticated caller plus the
   credential kind to the gateway. The gateway maps the principal through the
   trusted role table and constructs the `VerifiedPrincipal` itself.

Local sign-in is never accepted as governor authority. A local session cookie
alone produces no OIDC session, and the route has no local fallback.

## Trusted role mapping

The mapping is server-side configuration only:

```json
{
  "governor": {
    "roleAssignments": [
      { "principalId": "jeremy-bebe", "role": "authority" },
      { "principalId": "governor-executor", "role": "executor" },
      { "principalId": "governor-verifier", "role": "verifier" }
    ]
  }
}
```

`parseGovernorRoleMapping()` fails closed and refuses:

- a missing, empty, or malformed mapping;
- an unknown role;
- a duplicate principal or duplicate/conflicting role assignment;
- a role assigned to a principal that does not match the configured governor
  identity (authority, executor, verifier);
- an assignment for the internal `governor-lifecycle` principal;
- a missing role;
- an inconsistent identity (roles not distinct, or sole operator not equal to
  the authority).

The gateway additionally refuses:

- any principal not in the role mapping (a generic `human: true` flag grants
  nothing by itself);
- an action whose required role does not match the mapped role;
- a caller from a tenant other than `governor`;
- authority actions presented with a static token instead of an assertion;
- authority assertions without the verified human flag;
- service-role callers that are marked human;
- static service tokens whose token `governorRole` does not match the mapped
  service role;
- body fields `principal`, `principalId`, `verifiedPrincipal`, `caller`,
  `role`, `governorRole`, `credential`, or `human`, and any field not accepted
  by the action.

Static token configuration (`quicksilver/host/config.ts`) refuses:

- any static token mapped to principal `jeremy-bebe` (human authority);
- any static token with `governorRole: "authority"` or any role other than
  `executor` or `verifier`;
- any static token mapped to `governor-lifecycle`;
- a service role token whose principal does not match its distinct service
  role (`governor-executor` for `executor`, `governor-verifier` for `verifier`);
- a service token marked `human: true`;
- a static token assigned to a governor service role without carrying that
  role.

The lifecycle principal has no external credential and no role assignment.

## Protected host surface

- `POST /api/governor/actions` is the only governor route. Unauthenticated
  requests are refused with 401.
- When the governor gateway is configured, any other host route requested in
  tenant `governor` is refused with 403 `governor-gateway-required`, so generic
  repository routes cannot bypass the gateway.
- The governor barrel no longer exports `GovernorLifecycle`, `charter.ts`
  authority functions, or any raw authority methods. Callers use the gateway.

## Refusal evidence

Implemented tests (all in `cms:test` / `seed:test`):

- `quicksilver/governor/gateway.test.ts`: role mapping validation, gateway
  role/credential/tenant refusals, forged body fields, static authority refusal,
  `human: true` alone, lifecycle refusal, barrel export check.
- `quicksilver/host/governor-gateway.test.ts`: unauthenticated access, generic
  governor-tenant route block, OIDC assertion bootstrap/amendment, static and
  wrong-role refusals, forged body refusal, static config refusals for
  authority/bootstrap/lifecycle tokens and conflicting mappings.
- `apps/web/lib/governor-authority.test.ts`: OIDC required (including
  bootstrap), pasted/shared/local refusal, OIDC mapping to `jeremy-bebe` only,
  assertion sent to host, forged body refusal, host failure handling.

## Remaining limitations

- Same-process trust: the host trusts the console assertion signer and the
  configured role map. A same-process attacker or holder of the assertion key is
  inside the trust boundary for this prototype. OS process/user isolation is
  deferred.
- The gateway is API encapsulation only: it protects the public route and the
  governor barrel; in-process code with direct repository or lifecycle access
  is not isolated.
- Assertions are short-lived (at most 120 seconds) and bound to method and path.
  There is no live revocation list; a captured assertion is valid until expiry.
- Emergency recovery is not implemented. There is no online recovery
  credential.
- The earlier Gate 1 limitations, the four test gaps, and the three disclosed
  deviations remain open and are not resolved by this work.
