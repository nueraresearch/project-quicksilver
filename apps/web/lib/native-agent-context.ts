/**
 * Native agent context.
 *
 * The query agent used to take its grounding from Sanity Context MCP. It now
 * gets a read-only tool over the caller's native tenant context: the same
 * deterministic builder the native host serves at `GET /api/context`, over the
 * same tenant repository the decisions and entities live in.
 *
 * The builder is bounded and ordered, states whether it truncated, and lists
 * the exact records it included, so the model cannot claim to have read a
 * record that was not in the context. The tool is read-only, registered, and
 * validated before every call; it cannot write, approve or widen the tenant.
 */
import { ToolRegistry, type EvaluatorToolCall } from '@quicksilver/kernel'
import {
  CONTEXT_ORDER,
  DEFAULT_CONTEXT_LIMITS,
  buildContextForTenant,
  type ContextType,
  type TenantContext,
} from '@quicksilver/strapi-plugin-quicksilver/context/contextBuilder.ts'
import { refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

import type { NativeCaller } from './native-host.ts'
import { openNativeDecisionDomain } from './native-decision-store.ts'

type Env = Readonly<Record<string, string | undefined>>

/** The tool name the Sanity Context MCP endpoints also used, so prompts and call logs stay stable. */
export const NATIVE_CONTEXT_TOOL = 'initial_context'

/** The largest per-type limit one call may ask for. */
export const MAX_CONTEXT_TOOL_LIMIT = 100

export function isContextType(value: string): value is ContextType {
  return (CONTEXT_ORDER as readonly string[]).includes(value)
}

export interface ContextToolArgs {
  /** One section to read. Omitted means every section, each at its default limit. */
  type?: ContextType
  /** Per-type limit for this call. Defaults to the builder's limit for the type. */
  limit?: number
}

/** Read the arguments of one context call, refusing anything the builder cannot bound. */
export function parseContextToolArgs(value: unknown): ContextToolArgs {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) {
    refuse('invalid-input', 'Context arguments must be an object with an optional type and limit.')
  }
  const args = value as Record<string, unknown>
  const unknown = Object.keys(args).filter((key) => key !== 'type' && key !== 'limit')
  if (unknown.length > 0) refuse('invalid-input', `Context arguments do not accept ${unknown.join(', ')}.`)
  const parsed: ContextToolArgs = {}
  if (args.type !== undefined) {
    if (typeof args.type !== 'string' || !isContextType(args.type)) {
      refuse('invalid-input', `A context type must be one of ${CONTEXT_ORDER.join(', ')}.`)
    }
    parsed.type = args.type
  }
  if (args.limit !== undefined) {
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 0 || args.limit > MAX_CONTEXT_TOOL_LIMIT) {
      refuse('invalid-input', `A context limit must be an integer from 0 to ${MAX_CONTEXT_TOOL_LIMIT}.`)
    }
    parsed.limit = args.limit
  }
  return parsed
}

/** The caller's tenant context, bounded by the requested type and limit. */
export async function nativeTenantContext(
  caller: NativeCaller,
  args: ContextToolArgs = {},
  env: Env = process.env,
): Promise<TenantContext> {
  const domain = openNativeDecisionDomain(caller, env)
  const limits: Partial<Record<ContextType, number>> = {}
  if (args.type !== undefined) limits[args.type] = args.limit ?? DEFAULT_CONTEXT_LIMITS[args.type]
  if (args.type === undefined && args.limit !== undefined) {
    for (const type of CONTEXT_ORDER) limits[type] = args.limit
  }
  return buildContextForTenant(domain.repository, domain.scope, { limits })
}

/** A short, plain description of what a call asked for; shown to the person, never persisted. */
function describe(args: ContextToolArgs): string {
  const limit = args.limit === undefined ? '' : ` limit ${args.limit}`
  return `${args.type ?? 'all sections'}${limit}`.slice(0, 240)
}

/**
 * The read-only context tool for one run. A refusal is returned to the model as
 * a failed tool call, and the call log records the failure without provider text.
 */
export function createNativeContextTools(
  caller: NativeCaller,
  callLog: EvaluatorToolCall[] = [],
  env: Env = process.env,
): Record<string, unknown> {
  const registry = new ToolRegistry()
  registry.register({
    id: NATIVE_CONTEXT_TOOL,
    contractVersion: 1,
    provider: 'native-context',
    description: 'Read the tenant context: organization, departments, objectives, capabilities, policies, workflows, metrics, evidence and decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: [...CONTEXT_ORDER] },
        limit: { type: 'integer', minimum: 0, maximum: MAX_CONTEXT_TOOL_LIMIT },
      },
      additionalProperties: false,
    },
    access: 'read-only',
    requiresApproval: false,
  })

  return {
    [NATIVE_CONTEXT_TOOL]: {
      description: 'Read the tenant context. Returns the included records, their total and whether the result was truncated.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: [...CONTEXT_ORDER] },
          limit: { type: 'integer', minimum: 0, maximum: MAX_CONTEXT_TOOL_LIMIT },
        },
        additionalProperties: false,
      },
      execute: async (value: unknown) => {
        const startedAt = Date.now()
        const validation = registry.validate({ name: NATIVE_CONTEXT_TOOL, arguments: value }, undefined, [])
        if (!validation.allowed) {
          callLog.push({ name: NATIVE_CONTEXT_TOOL, succeeded: false, durationMs: Math.max(0, Date.now() - startedAt) })
          refuse('unauthorized', `The kernel refused the context tool: ${validation.reasons.join(' ')}`)
        }
        try {
          const args = parseContextToolArgs(value)
          const context = await nativeTenantContext(caller, args, env)
          callLog.push({
            name: NATIVE_CONTEXT_TOOL,
            succeeded: true,
            durationMs: Math.max(0, Date.now() - startedAt),
            detail: describe(args),
          })
          return context
        } catch (error) {
          callLog.push({ name: NATIVE_CONTEXT_TOOL, succeeded: false, durationMs: Math.max(0, Date.now() - startedAt) })
          throw error
        }
      },
    },
  }
}
