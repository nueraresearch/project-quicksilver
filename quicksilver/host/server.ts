/**
 * The local native host.
 *
 * It registers the plugin's content types, then serves the tenant-scoped
 * repository over HTTP with bearer authentication. The tenant and principal
 * come from the matched token, never from the request, so a caller cannot act
 * in another tenant by asking.
 *
 * Approval is refused unless the host is given a kernel authorization adapter.
 * That adapter is the only thing that can permit an approval; the host never
 * authorizes by itself.
 *
 * This is not a Strapi server and does not claim to be one. It is the first
 * self-hosted surface over the native module, bound to loopback by default.
 */

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'

import { isPlainObject, QuicksilverRefusal, refuse, type RefusalCode } from '../utils/refusal.ts'
import type { OntologyRecord, OntologyType, TenantScope } from '../utils/types.ts'
import { FileStore, TenantRepository, type OntologyRepository } from '../repository/index.ts'
import { DecisionLifecycle, decisionActionFingerprint, recordedDeviation, type AuthorizeFn } from '../engine/decisionLifecycle.ts'
import { assertNativeEntitySelection, createEntity, updateEntity } from '../engine/entityDirectory.ts'
import { CONTEXT_ORDER, buildContextForTenant, type ContextType } from '../context/contextBuilder.ts'
import { contentSections, EXCLUDED_CONTENT_STORES } from '../cms/catalog-sections.ts'
import {
  createHostOperatorStore,
  HOST_OPERATOR_COLLECTIONS,
  type HostOperatorCollection,
  type HostOperatorStore,
} from './operator-store.ts'
import { createHostContentStore, type HostContentStore } from './content-store.ts'
import { createHostShadowStore, type HostShadowStore } from './shadow-store.ts'
import {
  findContradictions,
  getCapabilityGraph,
  getDecisionHistory,
  getEvidenceForMetric,
  getObjectiveTree,
  getWorkflowDAG,
} from '../query/ontology.ts'
import {
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_NATIVE_HOST,
  DEFAULT_NATIVE_PORT,
  parseNativeHostConfig,
  type NativeHostConfig,
} from './config.ts'
import { authenticate, type AuthenticatedPrincipal } from './auth.ts'
import { registerPluginContentTypes, type RegisteredContentType } from './plugin.ts'
import { GovernorLifecycle } from '../governor/lifecycle.ts'
import { createGovernorGateway } from '../governor/gateway.ts'
import { GovernorReplayGuard, AUTHORITY_ACTIONS, type AuthorityAction } from '../governor/replay.ts'
import { verifyAuthorityAssertion } from './authority-assertion.ts'
import { inspectGovernorMigrationState, resolveGovernorStoragePaths } from '../governor/migration.ts'
import { createGovernorOperationPort, openGovernorStorage, type GovernorStorage } from '../governor/storage.ts'
import { GOVERNOR_TENANT_ID } from '../governor/types.ts'

export interface NativeHostOptions {
  config: unknown
  /** Defaults to a file store under `config.dataDir`. */
  repository?: OntologyRepository
  /** The kernel port. Without it, approval routes answer 501. */
  authorize?: AuthorizeFn
  /** Defaults to a C1 store under `config.operatorDataDir ?? config.dataDir`. */
  operatorStore?: HostOperatorStore
  /** Defaults to the same C1 root as the operator store. */
  contentStore?: HostContentStore
  /** Defaults to the same C1 root as the operator store. */
  shadowStore?: HostShadowStore
  /** Overrides where the default C1 operator store is opened. */
  operatorDataDir?: string
}

export interface NativeHost {
  server: Server
  contentTypes: RegisteredContentType[]
  listen(port?: number, host?: string): Promise<{ port: number; url: string }>
  close(): Promise<void>
}

const STATUS_BY_CODE: Record<RefusalCode, number> = {
  'invalid-input': 400,
  'invalid-graph': 400,
  'invalid-workflow': 400,
  'payload-too-large': 413,
  'tenant-mismatch': 403,
  unauthorized: 403,
  'separation-of-duties': 403,
  'unknown-record': 404,
  conflict: 409,
  'store-failure': 503,
}

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  response.end(payload)
}

function fail(response: ServerResponse, status: number, code: string, message: string, headers: Record<string, string> = {}): void {
  send(response, status, { error: message, code }, headers)
}

function methodNotAllowed(response: ServerResponse, allow: string[]): void {
  fail(response, 405, 'method-not-allowed', `Allowed methods: ${allow.join(', ')}.`, { allow: allow.join(', ') })
}

function tenantScope(principal: AuthenticatedPrincipal): TenantScope {
  return { tenantId: principal.tenantId, principalId: principal.principalId }
}

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name)
  return value === null || value === '' ? undefined : value
}

/** The statuses the console groups decisions by; counts always report all of them. */
const PENDING_DECISION_STATUSES = ['awaiting-approval', 'proposed', 'rollback-proposed'] as const

/** The JSON key each operator collection is served under. */
const OPERATOR_RESPONSE_KEY: Record<HostOperatorCollection, string> = {
  commitments: 'commitments',
  'scheduled-items': 'items',
  reviews: 'reviews',
  metrics: 'metrics',
  experiments: 'experiments',
}

const DECISION_LIST_STATUSES = [
  'proposed',
  'awaiting-approval',
  'approved',
  'executed',
  'failed',
  'rejected',
  'rollback-proposed',
  'rolled-back',
] as const

type DecisionListStatus = (typeof DECISION_LIST_STATUSES)[number]

function decisionStatusOf(record: OntologyRecord): string {
  const value = record.fields.status
  return typeof value === 'string' && value !== '' ? value : 'proposed'
}

/**
 * A record revision is the digest of its id, type and fields. It is derived, not
 * stored, so every writer agrees on it without a counter to coordinate.
 */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
    return `{${entries.join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

function recordRev(record: OntologyRecord): string {
  return createHash('sha256').update(stableJson({ id: record.id, type: record.type, fields: record.fields }), 'utf8').digest('hex')
}

function headerValue(request: IncomingMessage, name: string): string | undefined {
  const raw = request.headers[name]
  return Array.isArray(raw) ? raw[0] : raw
}

function bearerValue(request: IncomingMessage): string | undefined {
  const authorization = headerValue(request, 'authorization')
  if (authorization === undefined) return undefined
  const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
  const presented = match?.[1]?.trim()
  return presented === undefined || presented === '' ? undefined : presented
}

/** An idempotency key is scoped to one decision and kept with it. */
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/
const IDEMPOTENCY_KEYS_KEPT = 20

async function readBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    size += buffer.length
    if (size > maxBytes) refuse('payload-too-large', `The request body exceeds ${maxBytes} bytes.`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function readJson(request: IncomingMessage, maxBytes: number, allowEmpty = false): Promise<unknown> {
  const text = await readBody(request, maxBytes)
  if (text.trim() === '') {
    if (allowEmpty) return {}
    refuse('invalid-input', 'A JSON body is required.')
  }
  try {
    return JSON.parse(text)
  } catch {
    refuse('invalid-input', 'The request body is not valid JSON.')
  }
}

export function createNativeHost(options: NativeHostOptions): NativeHost {
  assertNativeEntitySelection(process.env)
  const config: NativeHostConfig = parseNativeHostConfig(options.config)
  const repository: OntologyRepository = options.repository ?? new TenantRepository(new FileStore(config.dataDir))
  const operatorStore: HostOperatorStore =
    options.operatorStore ?? createHostOperatorStore(options.operatorDataDir ?? config.operatorDataDir ?? config.dataDir)
  const contentStore: HostContentStore =
    options.contentStore ?? createHostContentStore(options.operatorDataDir ?? config.operatorDataDir ?? config.dataDir)
  const shadowStore: HostShadowStore =
    options.shadowStore ?? createHostShadowStore(options.operatorDataDir ?? config.operatorDataDir ?? config.dataDir)
  const contentTypes = registerPluginContentTypes()
  const sections = contentSections()
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const allowedTenants = [...new Set([
    ...config.tokens.map((token) => token.tenantId),
    ...(config.governor === undefined ? [] : [GOVERNOR_TENANT_ID]),
  ])]
  const soleOperatorId = config.soleOperatorId
  let governorGateway: ReturnType<typeof createGovernorGateway> | undefined
  let governorReplay: GovernorReplayGuard | undefined
  let governorStorage: GovernorStorage | undefined
  let startupPromise: Promise<void> | undefined
  let closePromise: Promise<void> | undefined
  let shuttingDown = false
  let closed = false
  const inFlight = new Set<Promise<void>>()

  async function releaseGovernorStorage(): Promise<void> {
    const storage = governorStorage
    governorStorage = undefined
    governorGateway = undefined
    governorReplay = undefined
    if (storage === undefined) return
    await storage.close()
  }

  async function openGovernorGateway(): Promise<void> {
    if (config.governor === undefined) return
    const paths = resolveGovernorStoragePaths(config)
    if (config.governor.auditPath !== undefined) {
      const configuredAuditPath = resolve(config.governor.auditPath)
      if (configuredAuditPath !== paths.auditPath) {
        refuse(
          'conflict',
          `Governor host startup refused: the configured audit path resolves to ${configuredAuditPath}; the accepted target is ${paths.auditPath}.`,
        )
      }
    }
    const report = inspectGovernorMigrationState({ config })
    if (report.state !== 'migrated') {
      const detail = report.reasons.length === 0 ? '' : ` ${report.reasons.join(' ')}`
      refuse(
        'conflict',
        `Governor host startup refused: migration state is ${report.state}.${detail} Startup requires a migrated governor state and does not auto-migrate.`,
      )
    }
    const storage = await openGovernorStorage({ stateDir: paths.stateDir, auditPath: paths.auditPath })
    if (storage.isFailClosed()) {
      const reason = storage.failClosedError()?.message ?? 'governor storage is fail-closed.'
      let closeFailure = ''
      try {
        await storage.close()
      } catch (error) {
        closeFailure = ` Also failed to release the governor storage lock: ${error instanceof Error ? error.message : String(error)}`
      }
      refuse(
        'store-failure',
        `Governor host startup refused: governor storage did not pass recovery and audit validation: ${reason}${closeFailure}`,
      )
    }
    const replay = new GovernorReplayGuard({
      path: config.governor.replayTombstonePath ?? join(paths.stateDir, 'authority-replay-tombstones.json'),
      keys: [
        { keyId: config.governor.replayKeyId ?? 'active', key: config.governor.replayHmacKey, active: true },
        ...(config.governor.replayVerifyHmacKeys ?? []).map((key) => ({ ...key, active: false })),
      ],
    })
    await replay.ready()
    governorStorage = storage
    governorReplay = replay
    governorGateway = createGovernorGateway({
      lifecycle: new GovernorLifecycle({
        port: createGovernorOperationPort(storage),
      }),
      roleAssignments: config.governor.roleAssignments,
    })
  }
  const lifecycle = new DecisionLifecycle({
    repository,
    authorize:
      options.authorize ?? (() => refuse('unauthorized', 'No kernel authorization adapter is configured.')),
  })

  /**
   * Run one decision transition with the two protections every writer needs:
   * an optional `If-Match` revision check against lost updates, and an optional
   * `Idempotency-Key` so a retry after a dropped response does not repeat it.
   * The key is recorded on the decision itself; a replay returns the current
   * record without calling the lifecycle again.
   */
  async function runTransition(
    request: IncomingMessage,
    response: ServerResponse,
    scope: TenantScope,
    decisionId: string,
    run: () => Promise<OntologyRecord>,
  ): Promise<void> {
    const key = headerValue(request, 'idempotency-key')
    if (key !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(key)) {
      refuse('invalid-input', 'Idempotency-Key must be 8-128 characters of letters, digits, ".", "_", ":" or "-".')
    }

    const existing = await repository.get(scope, 'decision', decisionId)
    if (existing !== undefined) {
      if (key !== undefined) {
        const recorded = isPlainObject(existing.fields.idempotency) ? existing.fields.idempotency : {}
        if (Object.prototype.hasOwnProperty.call(recorded, key)) {
          request.resume()
          return send(response, 200, { decision: existing, rev: recordRev(existing), replay: true })
        }
      }
      const ifMatch = headerValue(request, 'if-match')
      if (ifMatch !== undefined && ifMatch.trim() !== '*') {
        const expected = ifMatch.replace(/^W\//, '').replaceAll('"', '').trim()
        if (expected !== recordRev(existing)) {
          request.resume()
          return fail(response, 412, 'precondition-failed', 'The decision changed since it was read; re-read it and retry.')
        }
      }
    }

    const decision = await run()
    if (key === undefined) return send(response, 200, { decision, rev: recordRev(decision) })

    const recorded = isPlainObject(decision.fields.idempotency) ? { ...decision.fields.idempotency } : {}
    recorded[key] = { at: repository.now().toISOString(), status: decisionStatusOf(decision) }
    const kept = Object.fromEntries(Object.entries(recorded).slice(-IDEMPOTENCY_KEYS_KEPT))
    const stored = await repository.put(scope, {
      id: decision.id,
      type: 'decision',
      fields: { ...decision.fields, idempotency: kept },
    })
    return send(response, 200, { decision: stored, rev: recordRev(stored) })
  }

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'native.local'}`)
    const segments = url.pathname.split('/').filter((segment) => segment !== '')

    if (shuttingDown || closed) {
      request.resume()
      return fail(response, 503, 'shutting-down', 'The native host is shutting down and does not accept new work.')
    }

    if (url.pathname === '/healthz') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      return send(response, 200, { status: 'ok' })
    }
    if (url.pathname === '/readyz') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      return send(response, 200, { status: 'ready', contentTypes: contentTypes.length })
    }

    if (segments[0] !== 'api') return fail(response, 404, 'not-found', 'Unknown route.')

    // Gate 2: human-authority actions require an Ed25519 assertion bound to the
    // exact body, a single-use assertion id, and a replay tombstone for the
    // request body. qsa1 HMAC assertions have no authority path here.
    const isGovernorActions = segments[1] === 'governor' && segments.length === 3 && segments[2] === 'actions'
    const presentedAuthority = bearerValue(request)
    if (isGovernorActions && request.method === 'POST' && presentedAuthority?.startsWith('qsa2.')) {
      if (governorGateway === undefined || governorReplay === undefined || config.governor === undefined) {
        return fail(response, 503, 'governor-not-configured', 'The governor gateway is not configured on this host.')
      }
      const rawBody = await readBody(request, maxBodyBytes)
      const verified = verifyAuthorityAssertion(presentedAuthority, {
        keys: config.governor.authorityAssertionKeys,
        method: request.method,
        path: url.pathname,
        body: rawBody,
        allowedTenants,
      })
      if (!verified.ok) {
        return fail(response, 401, 'unauthenticated', `The authority assertion was refused: ${verified.reason}.`)
      }
      await governorReplay.consumeAssertion(verified.claims.jti, verified.claims.expiresAtMs)
      let body: unknown
      try {
        body = JSON.parse(rawBody)
      } catch {
        return fail(response, 400, 'invalid-input', 'The request body is not valid JSON.')
      }
      if (isPlainObject(body) && typeof body.action === 'string' && (AUTHORITY_ACTIONS as readonly string[]).includes(body.action)) {
        await governorReplay.consumeAuthorityRequest(rawBody, body.action as AuthorityAction)
      }
      const result = await governorGateway.dispatch(
        { principal: verified.principal, credential: 'authority-assertion' },
        body,
      )
      return send(response, 200, { result })
    }

    const assertionContext =
      config.assertionKey === undefined
        ? undefined
        : {
          assertionKey: config.assertionKey,
          method: request.method ?? 'GET',
          path: url.pathname,
          allowedTenants,
        }
    const auth = authenticate(request.headers.authorization, config.tokens, assertionContext)
    if (!auth.ok) {
      return fail(
        response,
        401,
        'unauthenticated',
        auth.reason === 'missing' ? 'A bearer token is required.' : 'The bearer token is not recognised.',
      )
    }
    const principal = auth.principal
    const scope = tenantScope(principal)

    // The protected governor gateway. Identity and role come from host
    // authentication and the trusted server-side role mapping; the body is
    // untrusted input only. Every other governor-tenant route is refused so
    // no generic repository call can bypass the gateway.
    if (segments[1] === 'governor') {
      if (segments.length !== 3 || segments[2] !== 'actions') {
        return fail(response, 404, 'not-found', 'Unknown governor route.')
      }
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (governorGateway === undefined) {
        return fail(response, 503, 'governor-not-configured', 'The governor gateway is not configured on this host.')
      }
      const body = await readJson(request, maxBodyBytes)
      const result = await governorGateway.dispatch(
        {
          principal: auth.principal,
          credential: auth.credential,
          ...(auth.governorRole === undefined ? {} : { staticRole: auth.governorRole }),
        },
        body,
      )
      return send(response, 200, { result })
    }

    if (governorGateway !== undefined && principal.tenantId === GOVERNOR_TENANT_ID) {
      return fail(response, 403, 'governor-gateway-required', 'Governor tenant records are available only through the protected governor gateway.')
    }

    if (segments.length === 2 && segments[1] === 'content-types') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      return send(response, 200, { plugin: 'quicksilver', contentTypes, sections, excludedStores: EXCLUDED_CONTENT_STORES })
    }

    // The native host shadow store: tenant-scoped source records with a
    // human-owned overlay. Source fields are read-only; the overlay is
    // revision-checked. Only a verified human may use it.
    if (segments[1] === 'shadow') {
      if (!principal.human) {
        return fail(response, 403, 'unauthorized', 'Only a verified human principal may use the host shadow store.')
      }
      if (segments.length === 2) {
        if (request.method === 'GET') {
          return send(response, 200, { records: await shadowStore.list(scope.tenantId), source: 'native' })
        }
        if (request.method === 'POST') {
          const body = await readJson(request, maxBodyBytes)
          if (!isPlainObject(body) || !isPlainObject(body.fields)) {
            refuse('invalid-input', 'A shadow create body is required: { fields, id? }.')
          }
          if (body.id !== undefined && typeof body.id !== 'string') refuse('invalid-input', 'id must be a string when given.')
          return send(response, 201, {
            record: await shadowStore.create(
              scope.tenantId,
              body.fields,
              principal.principalId,
              typeof body.id === 'string' ? body.id : undefined,
            ),
          })
        }
        return methodNotAllowed(response, ['GET', 'POST'])
      }
      if (segments.length === 3) {
        const id = segments[2] ?? ''
        if (request.method === 'GET') {
          return send(response, 200, { record: await shadowStore.get(scope.tenantId, id) })
        }
        if (request.method === 'POST') {
          const body = await readJson(request, maxBodyBytes)
          if (!isPlainObject(body)) refuse('invalid-input', 'A shadow overlay body must be an object.')
          return send(response, 200, {
            record: await shadowStore.updateOverlay(scope.tenantId, id, body, principal.principalId),
          })
        }
        return methodNotAllowed(response, ['GET', 'POST'])
      }
      return fail(response, 404, 'not-found', 'Unknown shadow route.')
    }

    // The native content administration surface: list, read, create, edit,
    // publish, archive, soft delete, restore and revision history. Only a
    // verified human may use it, and the tenant is the credential's.
    if (segments[1] === 'content') {
      if (!principal.human) {
        return fail(response, 403, 'unauthorized', 'Only a verified human principal may administer content.')
      }
      if (segments.length === 2) {
        if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
        return send(response, 200, {
          sections,
          stores: contentStore.stores(),
          excludedStores: EXCLUDED_CONTENT_STORES,
        })
      }
      const store = segments[2] ?? ''
      if (segments.length === 3) {
        if (request.method === 'GET') {
          const includeDeleted = queryParam(url, 'includeDeleted') === '1'
          const rawLimit = queryParam(url, 'limit')
          const limit = rawLimit === undefined ? 50 : Number(rawLimit)
          if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
            refuse('invalid-input', 'limit must be a whole number from 1 to 100.')
          }
          return send(response, 200, await contentStore.list(scope.tenantId, store, {
            includeDeleted,
            limit,
            ...(queryParam(url, 'cursor') === undefined ? {} : { cursor: queryParam(url, 'cursor') }),
          }))
        }
        if (request.method === 'POST') {
          const body = await readJson(request, maxBodyBytes)
          if (!isPlainObject(body) || !isPlainObject(body.fields)) {
            refuse('invalid-input', 'A create body is required: { fields, id? }.')
          }
          if (body.id !== undefined && typeof body.id !== 'string') refuse('invalid-input', 'id must be a string when given.')
          return send(response, 201, {
            record: await contentStore.create(
              scope.tenantId,
              store,
              body.fields,
              principal.principalId,
              typeof body.id === 'string' ? body.id : undefined,
            ),
          })
        }
        return methodNotAllowed(response, ['GET', 'POST'])
      }
      const id = segments[3] ?? ''
      if (segments.length === 4) {
        if (request.method === 'GET') return send(response, 200, { record: await contentStore.get(scope.tenantId, store, id) })
        if (request.method === 'POST') {
          const body = await readJson(request, maxBodyBytes)
          if (!isPlainObject(body) || !isPlainObject(body.fields)) {
            refuse('invalid-input', 'An update body is required: { fields, expectedRevision }.')
          }
          return send(response, 200, {
            record: await contentStore.update(
              scope.tenantId,
              store,
              id,
              body.fields,
              body.expectedRevision as number,
              principal.principalId,
            ),
          })
        }
        return methodNotAllowed(response, ['GET', 'POST'])
      }
      if (segments.length === 5) {
        const action = segments[4]
        if (request.method === 'GET' && action === 'revisions') {
          return send(response, 200, { revisions: await contentStore.revisions(scope.tenantId, store, id) })
        }
        if (request.method !== 'POST') return methodNotAllowed(response, ['GET', 'POST'])
        const body = await readJson(request, maxBodyBytes, true)
        if (!isPlainObject(body)) refuse('invalid-input', 'The action body must be an object.')
        if (action === 'publish') {
          return send(response, 200, {
            record: await contentStore.publish(
              scope.tenantId,
              store,
              id,
              body.revision as number,
              body.expectedRevision as number,
              principal.principalId,
            ),
          })
        }
        if (action === 'archive') {
          return send(response, 200, {
            record: await contentStore.archive(scope.tenantId, store, id, body.expectedRevision as number, principal.principalId),
          })
        }
        if (action === 'delete') {
          return send(response, 200, {
            record: await contentStore.softDelete(scope.tenantId, store, id, body.expectedRevision as number, principal.principalId),
          })
        }
        if (action === 'restore') {
          return send(response, 200, {
            record: await contentStore.restore(scope.tenantId, store, id, body.expectedRevision as number, principal.principalId),
          })
        }
        return fail(response, 404, 'not-found', `Unknown content action ${action}.`)
      }
      return fail(response, 404, 'not-found', 'Unknown content route.')
    }

    if (segments.length === 2 && segments[1] === 'context') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      const limits: Partial<Record<ContextType, number>> = {}
      for (const type of CONTEXT_ORDER) {
        const raw = queryParam(url, type)
        if (raw === undefined) continue
        const value = Number(raw)
        if (!Number.isInteger(value) || value < 0) refuse('invalid-input', `The ${type} limit must be a non-negative integer.`)
        limits[type] = value
      }
      return send(response, 200, await buildContextForTenant(repository, scope, { limits }))
    }

    // The inbox's decision inputs: the exact fingerprint the approve route
    // accepts, and whether the policy snapshot moved since planning.
    if (segments.length === 3 && segments[1] === 'decisions' && segments[2] === 'attention') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      const records = (await repository.list(scope, 'decision'))
        .filter((record) => (PENDING_DECISION_STATUSES as readonly string[]).includes(decisionStatusOf(record)))
        .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id))
        .slice(0, 60)
      const fingerprints: Record<string, string> = {}
      const decisions: Array<Record<string, unknown>> = []
      for (const record of records) {
        const fields = record.fields
        const status = decisionStatusOf(record)
        const selectedAction =
          typeof fields.selectedAction === 'string' && fields.selectedAction.trim() !== ''
            ? fields.selectedAction
            : typeof fields.description === 'string' && fields.description.trim() !== ''
              ? fields.description
              : null
        const policySnapshotVersion = typeof fields.policySnapshotVersion === 'string' ? fields.policySnapshotVersion : null
        const riskLevel = typeof fields.riskLevel === 'number' && Number.isFinite(fields.riskLevel) ? fields.riskLevel : null
        const requiredApproval = fields.requiredApproval === true
        let stale = policySnapshotVersion === null
        if (!stale) {
          const snapshot = isPlainObject(fields.policySnapshot) ? fields.policySnapshot : undefined
          const revisions = snapshot !== undefined && Array.isArray(snapshot.revisions) ? snapshot.revisions : undefined
          if (revisions === undefined) {
            stale = true
          } else {
            for (const entry of revisions) {
              if (!isPlainObject(entry) || typeof entry.id !== 'string' || typeof entry.revision !== 'string') {
                stale = true
                break
              }
              const policy = await repository.get(scope, 'policy', entry.id)
              if (policy === undefined || policy.updatedAt !== entry.revision) {
                stale = true
                break
              }
            }
          }
        }
        if (selectedAction !== null && policySnapshotVersion !== null) {
          fingerprints[record.id] = decisionActionFingerprint({
            decisionId: record.id,
            selectedAction,
            policySnapshotVersion,
            riskLevel: riskLevel ?? 0,
            requiredApproval,
          })
        }
        decisions.push({
          id: record.id,
          title:
            typeof fields.title === 'string' && fields.title.trim() !== ''
              ? fields.title
              : typeof fields.description === 'string'
                ? fields.description
                : 'Untitled decision',
          action: selectedAction,
          status,
          riskLevel,
          requiredApproval,
          requestedBy: typeof fields.proposedBy === 'string' ? fields.proposedBy : null,
          proposedBy: typeof fields.proposedBy === 'string' ? fields.proposedBy : null,
          actorId:
            isPlainObject(fields.proposal) && typeof fields.proposal.actorId === 'string'
              ? fields.proposal.actorId
              : typeof fields.actorId === 'string'
                ? fields.actorId
                : null,
          createdAt: record.createdAt,
          policySnapshotVersion,
          stale,
          why: null,
        })
      }
      return send(response, 200, { observedAt: repository.now().toISOString(), decisions, fingerprints })
    }

    if (segments.length === 2 && segments[1] === 'decisions') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      const records = await getDecisionHistory(repository, scope, {
        ...(queryParam(url, 'status') === undefined ? {} : { status: queryParam(url, 'status') as string }),
        ...(queryParam(url, 'kind') === undefined ? {} : { kind: queryParam(url, 'kind') as string }),
        ...(queryParam(url, 'objectiveId') === undefined ? {} : { objectiveId: queryParam(url, 'objectiveId') as string }),
      })
      return send(response, 200, { decisions: records })
    }

    if (segments.length === 4 && segments[1] === 'decisions' && segments[3] === 'approve') {
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (options.authorize === undefined) {
        return fail(response, 501, 'not-configured', 'No kernel authorization adapter is configured, so no approval can be granted.')
      }
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may approve.')
      const decisionId = segments[2] ?? ''
      await runTransition(request, response, scope, decisionId, async () => {
        const body = await readJson(request, maxBodyBytes, true)
        if (!isPlainObject(body)) refuse('invalid-input', 'The approval body must be an object.')
        const justification = typeof body.justification === 'string' ? body.justification : undefined
        return lifecycle.approve(scope, decisionId, {
          approvedBy: principal.principalId,
          human: true,
          soleOperator: soleOperatorId !== undefined && soleOperatorId === principal.principalId,
          ...(justification === undefined ? {} : { justification }),
        })
      })
      return
    }

    if (segments.length === 4 && segments[1] === 'decisions' && segments[3] === 'reject') {
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may reject a decision.')
      const decisionId = segments[2] ?? ''
      await runTransition(request, response, scope, decisionId, async () => {
        const body = await readJson(request, maxBodyBytes)
        if (!isPlainObject(body) || typeof body.reason !== 'string') {
          refuse('invalid-input', 'A rejection body is required: { reason }.')
        }
        return lifecycle.reject(scope, decisionId, {
          rejectedBy: principal.principalId,
          human: true,
          reason: body.reason,
        })
      })
      return
    }

    if (segments.length === 4 && segments[1] === 'decisions' && segments[3] === 'execute') {
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may record an execution.')
      const decisionId = segments[2] ?? ''
      await runTransition(request, response, scope, decisionId, async () => {
        await readJson(request, maxBodyBytes, true)
        return lifecycle.execute(scope, decisionId, { executedBy: principal.principalId, human: true })
      })
      return
    }

    if (segments.length === 4 && segments[1] === 'decisions' && segments[3] === 'observe') {
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may record an observation.')
      const decisionId = segments[2] ?? ''
      await runTransition(request, response, scope, decisionId, async () => {
        const body = await readJson(request, maxBodyBytes)
        if (!isPlainObject(body) || typeof body.note !== 'string') {
          refuse('invalid-input', 'An observation body is required: { note, deviation? }.')
        }
        if (body.deviation !== undefined && typeof body.deviation !== 'boolean') {
          refuse('invalid-input', 'deviation must be a boolean when given.')
        }
        return lifecycle.observe(scope, decisionId, {
          observedBy: principal.principalId,
          human: true,
          note: body.note,
          ...(body.deviation === undefined ? {} : { deviation: body.deviation }),
        })
      })
      return
    }

    if (segments.length === 4 && segments[1] === 'decisions' && segments[3] === 'resume') {
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may resume a decision.')
      const decisionId = segments[2] ?? ''
      await runTransition(request, response, scope, decisionId, async () => {
        await readJson(request, maxBodyBytes, true)
        return lifecycle.resume(scope, decisionId, { resumedBy: principal.principalId, human: true })
      })
      return
    }

    if (segments.length === 4 && segments[1] === 'decisions' && segments[3] === 'rollback') {
      if (request.method !== 'POST') return methodNotAllowed(response, ['POST'])
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may request a rollback.')
      const body = await readJson(request, maxBodyBytes)
      if (!isPlainObject(body)) refuse('invalid-input', 'A rollback body is required: { reason, evidenceId? }.')
      if (typeof body.reason !== 'string' || body.reason.trim() === '') refuse('invalid-input', 'A rollback reason is required.')
      if (body.evidenceId !== undefined && typeof body.evidenceId !== 'string') refuse('invalid-input', 'evidenceId must be a string when given.')
      const decisionId = segments[2] ?? ''
      const existing = await repository.get(scope, 'decision', decisionId)
      if (existing === undefined) refuse('unknown-record', `Decision ${decisionId} is not in tenant ${scope.tenantId}.`)
      // A rollback is only allowed after the outcome was observed moving the
      // wrong way. The route never asserts the deviation itself.
      const observed = recordedDeviation(existing)
      if (observed === undefined) {
        refuse('conflict', `Decision ${decisionId} has no observed deviation. Record one with /observe before proposing a rollback.`)
      }
      const evidenceId = typeof body.evidenceId === 'string' ? body.evidenceId : observed.evidenceId
      const decision = await lifecycle.rollback(scope, decisionId, {
        requestedBy: principal.principalId,
        human: true,
        reason: body.reason,
        deviation: { detected: true, ...(evidenceId === undefined ? {} : { evidenceId }) },
      })
      return send(response, 200, { decision })
    }

    // The console's decision list: newest first, paged, with per-status counts.
    // It reads the same repository as every other route; the store is never
    // handed to a client.
    if (segments.length === 3 && segments[1] === 'decisions' && segments[2] === 'recent') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      const rawStatuses = queryParam(url, 'status')
      const statuses = rawStatuses === undefined ? [] : rawStatuses.split(',').map((value) => value.trim()).filter(Boolean)
      if (statuses.length > 4) refuse('invalid-input', 'status may name at most four statuses.')
      for (const status of statuses) {
        if (!(DECISION_LIST_STATUSES as readonly string[]).includes(status)) {
          refuse('invalid-input', `Unknown decision status ${status}.`)
        }
      }
      const rawLimit = queryParam(url, 'limit')
      const limit = rawLimit === undefined ? 25 : Number(rawLimit)
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
        refuse('invalid-input', 'limit must be a whole number from 1 to 50.')
      }
      const before = queryParam(url, 'before')
      if (before !== undefined && (before.length > 40 || Number.isNaN(Date.parse(before)))) {
        refuse('invalid-input', 'before must be a date and time.')
      }

      const records = await repository.list(scope, 'decision')
      const counts = Object.fromEntries(DECISION_LIST_STATUSES.map((status) => [status, 0])) as Record<DecisionListStatus, number>
      const decisionCounts = { total: records.length, awaitingApproval: 0, approved: 0, executed: 0, blocked: 0, failed: 0 }
      for (const record of records) {
        const status = decisionStatusOf(record)
        if (status in counts) counts[status as DecisionListStatus] += 1
        if (status === 'awaiting-approval' || status === 'proposed' || status === 'rollback-proposed') decisionCounts.awaitingApproval += 1
        if (status === 'approved') decisionCounts.approved += 1
        if (status === 'executed' || status === 'rolled-back') decisionCounts.executed += 1
        const authorization = isPlainObject(record.fields.authorization) ? record.fields.authorization : undefined
        const safetyDecision = authorization !== undefined && typeof authorization.recommendation === 'string' ? authorization.recommendation.trim() : null
        if (status === 'rejected' || safetyDecision === 'BLOCK') decisionCounts.blocked += 1
        if (status === 'failed') decisionCounts.failed += 1
      }
      const matching = statuses.length === 0 ? records : records.filter((record) => statuses.includes(decisionStatusOf(record)))
      const ordered = [...matching].sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id))
      const window = before === undefined ? ordered : ordered.filter((record) => record.createdAt < before)
      return send(response, 200, {
        observedAt: repository.now().toISOString(),
        hasMore: window.length > limit,
        counts,
        decisionCounts,
        decisions: window.slice(0, limit),
      })
    }

    if (segments.length === 3 && segments[1] === 'decisions') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      const record = await repository.get(scope, 'decision', segments[2] ?? '')
      if (record === undefined) return fail(response, 404, 'not-found', `No decision ${segments[2] ?? ''} in this tenant.`)
      const rev = recordRev(record)
      return send(
        response,
        200,
        {
          record,
          rev,
          viewer: { id: principal.principalId, soleOperator: soleOperatorId !== undefined && soleOperatorId === principal.principalId },
        },
        { etag: `"${rev}"` },
      )
    }

    if (segments.length >= 2 && segments[1] === 'queries') {
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      if (segments.length === 3 && segments[2] === 'capability-graph') {
        return send(response, 200, await getCapabilityGraph(repository, scope))
      }
      if (segments.length === 3 && segments[2] === 'objective-tree') {
        return send(response, 200, { objectives: await getObjectiveTree(repository, scope, queryParam(url, 'objectiveId')) })
      }
      if (segments.length === 3 && segments[2] === 'contradictions') {
        return send(response, 200, { conflicts: await findContradictions(repository, scope) })
      }
      if (segments.length === 5 && segments[2] === 'workflows' && segments[4] === 'dag') {
        return send(response, 200, await getWorkflowDAG(repository, scope, segments[3] ?? ''))
      }
      if (segments.length === 5 && segments[2] === 'metrics' && segments[4] === 'evidence') {
        return send(response, 200, { evidence: await getEvidenceForMetric(repository, scope, segments[3] ?? '') })
      }
      return fail(response, 404, 'not-found', 'Unknown query.')
    }

    // The operator shadow store: C1 catalog collections the console's queue,
    // calendar, reviews and dashboard read. Tenant comes from the credential.
    if (segments.length === 3 && segments[1] === 'operator') {
      const name = segments[2] ?? ''
      if (!(HOST_OPERATOR_COLLECTIONS as readonly string[]).includes(name)) {
        return fail(response, 404, 'not-found', `Unknown operator collection ${name}.`)
      }
      const collection = name as HostOperatorCollection
      const key = OPERATOR_RESPONSE_KEY[collection]
      if (request.method === 'GET') {
        return send(response, 200, { [key]: await operatorStore.list(scope.tenantId, collection) })
      }
      if (request.method === 'POST') {
        if (collection !== 'scheduled-items' && collection !== 'reviews') return methodNotAllowed(response, ['GET'])
        if (!principal.human) {
          return fail(response, 403, 'unauthorized', 'Only a verified human principal may record operator items.')
        }
        const body = await readJson(request, maxBodyBytes)
        if (!isPlainObject(body)) refuse('invalid-input', 'An operator record body must be an object.')
        const { id, ...input } = body
        if (id !== undefined && typeof id !== 'string') refuse('invalid-input', 'id must be a string when given.')
        const row = await operatorStore.create(
          scope.tenantId,
          collection,
          input,
          principal.principalId,
          typeof id === 'string' ? id : undefined,
        )
        return send(response, 201, { [key]: [row] })
      }
      return methodNotAllowed(response, ['GET', 'POST'])
    }

    // An entity write is validated here, not by the generic record route: a
    // malformed kind, an unknown field or a dangling relation is refused.
    if (segments.length === 2 && segments[1] === 'entity' && request.method === 'POST') {
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may write an entity.')
      const body = await readJson(request, maxBodyBytes)
      if (!isPlainObject(body) || !isPlainObject(body.fields)) {
        refuse('invalid-input', 'An entity create body is required: { fields, id? }.')
      }
      if (body.id !== undefined && typeof body.id !== 'string') refuse('invalid-input', 'id must be a string when given.')
      const record = await createEntity(
        repository,
        scope,
        body.fields,
        typeof body.id === 'string' ? body.id : undefined,
      )
      return send(response, 201, { record })
    }

    if (segments.length === 3 && segments[1] === 'entity' && request.method === 'PUT') {
      if (!principal.human) return fail(response, 403, 'unauthorized', 'Only a verified human principal may write an entity.')
      const body = await readJson(request, maxBodyBytes)
      if (!isPlainObject(body) || !isPlainObject(body.fields)) {
        refuse('invalid-input', 'An entity update body is required: { fields }.')
      }
      const record = await updateEntity(repository, scope, segments[2] ?? '', body.fields)
      return send(response, 200, { record })
    }

    if (segments.length === 2) {
      const type = segments[1] ?? ''
      if (request.method !== 'GET') return methodNotAllowed(response, ['GET'])
      const records = await repository.list(scope, type as OntologyType)
      if (type === 'entity') {
        records.sort((left, right) => {
          const leftName = typeof left.fields.name === 'string' && left.fields.name.trim() !== '' ? left.fields.name : left.id
          const rightName = typeof right.fields.name === 'string' && right.fields.name.trim() !== '' ? right.fields.name : right.id
          return leftName.localeCompare(rightName) || left.id.localeCompare(right.id)
        })
      }
      return send(response, 200, { type, records })
    }

    if (segments.length === 3) {
      const type = segments[1] ?? ''
      const id = segments[2] ?? ''
      if (request.method === 'GET') {
        const record = await repository.get(scope, type as OntologyType, id)
        if (record === undefined) return fail(response, 404, 'not-found', `No ${type} ${id} in this tenant.`)
        return send(response, 200, { record })
      }
      if (request.method === 'PUT') {
        const body = await readJson(request, maxBodyBytes)
        if (!isPlainObject(body) || !isPlainObject(body.fields)) refuse('invalid-input', 'A record body must be { fields: { ... } }.')
        const record = await repository.put(scope, { id, type: type as OntologyType, fields: body.fields })
        return send(response, 200, { record })
      }
      return methodNotAllowed(response, ['GET', 'PUT'])
    }

    return fail(response, 404, 'not-found', 'Unknown route.')
  }

  const server = createServer((request, response) => {
    if (shuttingDown || closed) {
      request.resume()
      fail(response, 503, 'shutting-down', 'The native host is shutting down and does not accept new work.')
      return
    }
    const task = handle(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.end()
        return
      }
      if (error instanceof QuicksilverRefusal) {
        return fail(response, STATUS_BY_CODE[error.code] ?? 500, error.code, error.message)
      }
      console.error('[quicksilver-native] request failed', error instanceof Error ? error.message : 'UnknownError')
      return fail(response, 500, 'internal-error', 'The request could not be completed.')
    })
    inFlight.add(task)
    void task.finally(() => {
      inFlight.delete(task)
    })
  })

  return {
    server,
    contentTypes,
    async listen(port, host) {
      if (shuttingDown || closed) {
        refuse('conflict', 'The native host is shutting down or closed and does not accept new work.')
      }
      if (startupPromise === undefined) startupPromise = openGovernorGateway()
      await startupPromise
      if (shuttingDown || closed) {
        await releaseGovernorStorage()
        refuse('conflict', 'The native host is shutting down or closed and does not accept new work.')
      }
      const bindPort = port ?? config.port ?? DEFAULT_NATIVE_PORT
      const bindHost = host ?? config.host ?? DEFAULT_NATIVE_HOST
      return new Promise((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('error', onError)
          void releaseGovernorStorage().then(
            () => {
              startupPromise = undefined
              reject(error)
            },
            (closeError: unknown) => reject(closeError),
          )
        }
        server.once('error', onError)
        server.listen(bindPort, bindHost, () => {
          server.off('error', onError)
          const address = server.address()
          const actualPort = typeof address === 'object' && address !== null ? address.port : bindPort
          resolve({ port: actualPort, url: `http://${bindHost}:${actualPort}` })
        })
      })
    },
    close() {
      if (closePromise !== undefined) return closePromise
      closePromise = (async () => {
        shuttingDown = true
        let firstError: unknown
        const serverClosed = server.listening
          ? new Promise<void>((resolveClose, rejectClose) => {
            server.close((error) => (error === undefined ? resolveClose() : rejectClose(error)))
          })
          : Promise.resolve()
        if (startupPromise !== undefined) {
          try {
            await startupPromise
          } catch {
            // Startup refusal leaves no open governor storage; the listen caller receives that refusal.
          }
        }
        while (inFlight.size > 0) {
          await Promise.allSettled([...inFlight])
        }
        try {
          await serverClosed
        } catch (error) {
          firstError = error
        }
        try {
          await releaseGovernorStorage()
        } catch (error) {
          firstError ??= error
        }
        governorGateway = undefined
        closed = true
        if (firstError !== undefined) throw firstError
      })()
      return closePromise
    },
  }
}
