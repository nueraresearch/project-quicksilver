/**
 * Planner — the only Quicksilver agent.
 *
 * Connects to Sanity Context MCP, exposes the structured content as tools to
 * the planner model, and returns a structured plan for the kernel to authorize.
 *
 * Day 6: connectivity verified end-to-end.
 * Day 7: returns candidate actions in ProposedAction shape.
 * Day 9: candidate actions become a full decision artifact via the kernel.
 */

import { generateText, stepCountIs } from 'ai'
import { z } from 'zod'

import { PLANNER_SYSTEM_PROMPT } from './prompts.ts'
import { getMode, isLlmConfigured, modelForRole, resolveId } from './models.ts'
import { readStructuredOutput, structuredOutputOption } from './structured-output.ts'
import { planObjectiveStaged } from './planner-staged.ts'
import {
  closeAll,
  createSanityContextClients,
  mergeClientTools,
  readEnvMcpConfigs,
} from './mcp.ts'
import type { EvaluatorToolCall, ProposedAction } from '@quicksilver/kernel'
import { assertAgentDispatch } from './governance.ts'
import type { NueraQuicksilverAgent } from './contracts.ts'
import { withMeasuredProviderFallback } from './provider-fallback.ts'
import { normalizeModelTokenUsage } from './usage.ts'
import { formatAgentContext } from './profile-context.ts'

export interface PlannerInput {
  objective: string
  /** Optional pre-loaded context to skip MCP round-trips (used for tests). */
  context?: Record<string, unknown>
  /** Resolved profile and governed recall context; always treated as advisory data. */
  agentContext?: readonly string[]
}

export interface PlannerOutput extends z.infer<typeof PlanOutputSchema> {
  /** Runtime metadata, not model-generated structured output. */
  toolCalls: EvaluatorToolCall[]
  modelId: string
  usage: import('./contracts.ts').ModelTokenUsage
}

export {
  ProposedActionSchema,
  DecompositionSchema,
  DecompositionStageSchema,
  ActionsStageSchema,
  PlanOutputSchema,
} from './planner-schemas.ts'
import { PlanOutputSchema } from './planner-schemas.ts'

/** Re-exported so callers can gate on it without importing models directly. */
export { isLlmConfigured }

/**
 * Max model steps (one step = one model call, plus any tool calls it makes).
 * `generateText` defaults to a single step, which ends the run right after the
 * first tool call — before the model can emit its structured plan.
 */
const PLANNER_MAX_STEPS = 15

export async function planObjective(input: PlannerInput): Promise<PlannerOutput> {
  assertAgentDispatch('nuera-quicksilver:planner', 'planning')
  if (!isLlmConfigured()) {
    throw new Error(
      'No LLM configured. Set AZURE_API_KEY + AZURE_RESOURCE_NAME (or OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY) in .env.',
    )
  }

  // The native plan path has no Sanity Context endpoint. Without one, the
  // planner runs with no retrieval tools; the kernel still authorizes from the
  // native records the route resolves.
  const mcpConfigs = process.env.SANITY_CONTEXT_MCP_URL || process.env.SANITY_CONTEXT_KB_MCP_URL ? readEnvMcpConfigs() : []
  const clients = await createSanityContextClients(mcpConfigs)

  try {
    const toolCalls: EvaluatorToolCall[] = []
    const tools = await mergeClientTools(clients, toolCalls)

    // Day 8: agentic loop with structured output. The model uses MCP tools
    // to discover entities/capabilities/policies/evidence, then emits a plan
    // matching the ProposedAction shape — which the kernel can authorize
    // directly without further transformation.
    let selectedModelId = resolveId('planner', getMode())

    // Local mode builds the plan in stages (see planner-staged.ts): a small local model
    // asked for the whole PlanOutputSchema in one response is a much harder ask than one
    // asked for its decomposition first. The result is still validated against the same
    // schema, so the kernel receives exactly what it always received. Cloud and azure
    // fall through to the single-shot path below, untouched.
    if (getMode() === 'local' && Object.keys(tools).length > 0) {
      const staged = await planObjectiveStaged(modelForRole('planner', 'local'), input, tools)
      return {
        ...staged.plan,
        toolCalls,
        modelId: selectedModelId,
        usage: normalizeModelTokenUsage(staged.usage),
      }
    }

    const result = await withMeasuredProviderFallback('planner', (model, modelId) => {
      selectedModelId = modelId
      return generateText({
      model,
      system: PLANNER_SYSTEM_PROMPT,
      prompt: `Decompose this company objective and propose candidate actions:

"""${input.objective}"""

Step 1: Use the available tools (groq_query, schema_explorer, knowledge_base_read) to discover:
  - Which entities have which capabilities
  - Which policies apply to the actions you're considering
  - Which evidence (reports, analyses, vendor bulletins) is relevant

  Before calling knowledge_base_read, call initial_context / kb_initial_context first —
  it requires { knowledgeBase, paths }, and both the knowledge base id and the valid
  entry paths are only listed in that outline.

Step 2: Emit a structured plan. The candidateActions array MUST contain at least one action. Each action must reference entities and capabilities by their Sanity document IDs (e.g., "entity-engineering-agent", "cap-process-param"). Do NOT invent IDs — only use IDs you actually retrieved.

  The kernel will compute risk and authorization from your candidate actions. Be specific about which policies apply.${formatAgentContext(input.agentContext)}`,
      tools: tools as unknown as Parameters<typeof generateText>[0]['tools'],
      ...structuredOutputOption(PlanOutputSchema),
      stopWhen: stepCountIs(PLANNER_MAX_STEPS),
      maxRetries: 2,
      } as Parameters<typeof generateText>[0])
    })

    const parsed = readStructuredOutput<PlannerOutput>(result)
    if (!parsed || parsed.candidateActions.length === 0) {
      throw new Error('Planner produced no candidate actions.')
    }
    return {
      ...parsed,
      toolCalls,
      modelId: selectedModelId,
      usage: normalizeModelTokenUsage(result.totalUsage),
    }
  } finally {
    await closeAll(clients)
  }
}

/**
 * The planner on the standard Nuera Quicksilver Agent contract. Run it through
 * `executeGovernedAgent` so its output is evaluated by the Quicksilver Engine
 * before any candidate action reaches the kernel.
 */
export const plannerQuicksilverAgent: NueraQuicksilverAgent<PlannerInput, PlannerOutput> = {
  id: 'nuera-quicksilver:planner',
  version: 1,
  tasks: ['planning'],
  async execute(request) {
    const plan = await planObjective({ ...request.input, agentContext: request.context })
    return {
      output: plan,
      modelId: plan.modelId,
      toolCalls: plan.toolCalls,
      // Grounding context: the retrieval tools that actually returned results.
      evaluationContext: plan.toolCalls.filter((c) => c.succeeded).map((c) => `tool:${c.name}`),
    }
  },
}
