/**
 * POST /api/governor/authority — OIDC-only governor human authority actions.
 *
 * Requires a configured OIDC sign-in and an OIDC browser session mapped to the
 * authority principal (`jeremy-bebe`). Pasted tokens, the shared supervisor
 * token, local sign-in, and bodies that try to name a principal or role are
 * refused. If OIDC is not configured, every action is refused.
 */
import { handleGovernorAuthority } from '@/lib/governor-authority'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(request: Request): Promise<Response> {
  return handleGovernorAuthority(request, process.env)
}
