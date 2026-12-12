/**
 * GET /api/auth/local/start — sign in as this installation's local owner.
 *
 * The no-provider path. It creates the installation's owner on first use, mints
 * a session in the native session store and sets the session cookie. With an
 * OIDC issuer configured it refuses (`local-signin-disabled`, 403) rather than
 * offering a second way in, and a non-loopback request is refused unless the
 * operator allowed it on purpose.
 */
import { startLocalSession } from '@/lib/local-identity'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET(request: Request): Promise<Response> {
  return startLocalSession(request, process.env)
}
