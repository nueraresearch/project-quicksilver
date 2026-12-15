# Authorization decision audit

Quicksilver records allow and deny decisions made by the web API and the host's kernel `AccessController`.

## Web API

The web API appends an `authorizationDecisionAudit` record to the native local audit sink (JSONL) before it uses the authorization result. Records contain the tenant, route, required permissions, actor ID when authenticated, outcome, HTTP status, decision code, and timestamp. They do not contain bearer tokens, token digests, or request bodies. A failed write returns `503` and blocks the protected operation. The Sanity audit sink is retired: a legacy Sanity source or missing sink refuses instead of writing a Sanity document.

No Sanity project id or Sanity content token is needed. Set `QUICKSILVER_AUTHORIZATION_AUDIT_PATH` to a durable path when the default beside the vault or run store is not suitable. Production deployments must place the audit file and its `.head` checkpoint on durable storage.

## Host and CLI

The host appends each kernel access decision to a JSONL file and synchronously flushes it before returning the decision. The file records the full RBAC decision, including permission, actor, tenant, resource identifiers, decision time, and refusal reasons. An allowed decision becomes a denial if the audit append fails.

The host derives the audit filename beside the configured vault file, or beside a file-backed run store. For memory-backed stores without a vault, set `QUICKSILVER_AUTHORIZATION_AUDIT_PATH`. Production deployments must place the audit file and its `.head` checkpoint on durable storage. Run only one host writer against a given path. Host startup verifies the sequence, hash chain, and head checkpoint; detected edits or truncation stop startup.

## Verification and limits

`FileAuthorizationAuditStore` tests exercise restart replay, tampering, truncation, and failed-sink denial. Web audit tests exercise injected appends, native local allow/deny persistence, and fail-closed behavior when the retired Sanity sink is selected. These controls provide an application audit trail; they do not establish regulatory compliance, protect against a privileged operator replacing both the JSONL file and checkpoint, or encrypt host audit records at rest.
