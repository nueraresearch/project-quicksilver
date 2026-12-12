/**
 * The model provider is the one capability the console cannot make local.
 *
 * On a clean install there is no provider key, and the planning, query and chat
 * routes must say so at the point of use: one typed refusal that names the
 * capability, not a 500 from somewhere inside the agent, and not an empty
 * answer. When a provider is configured this returns null and the route runs
 * unchanged.
 */
import { NextResponse } from 'next/server'
import { isLlmConfigured } from '@quicksilver/agent'

export const MODEL_PROVIDER_UNCONFIGURED = 'model-provider-unconfigured'

/** A refusal naming the missing model provider, or null when one is configured. */
export function modelProviderRefusal(): NextResponse | null {
  if (isLlmConfigured()) return null
  return NextResponse.json(
    {
      error: 'This deployment has no model provider configured, so it cannot plan, ask or chat. Set AZURE_API_KEY and AZURE_RESOURCE_NAME, or a direct OPENAI_API_KEY, ANTHROPIC_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY, or QUICKSILVER_MODEL_MODE=local.',
      code: MODEL_PROVIDER_UNCONFIGURED,
      capability: 'model',
    },
    { status: 503, headers: { 'cache-control': 'no-store' } },
  )
}
