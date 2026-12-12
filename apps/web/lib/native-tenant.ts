/**
 * The one place a native store learns its tenant.
 *
 * The tenant is the authenticated caller's, never a value the console guesses.
 * A deployment may also name a tenant in `QUICKSILVER_TENANT_ID`; when both are
 * present they must agree. A caller from another tenant is refused with
 * `tenant-mismatch` before any store is opened, so a request scoped to one
 * tenant can never read another tenant's directory.
 */
import { refuse } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'
import { TENANT_ID_PATTERN } from '@quicksilver/strapi-plugin-quicksilver/utils/types.ts'

export const TENANT_ENV = 'QUICKSILVER_TENANT_ID'

export interface TenantCaller {
  principalId?: string
  tenantId?: string
}

/** The tenant this caller may read, or a typed refusal. */
export function resolveCallerTenant(
  caller: TenantCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (typeof caller?.principalId !== 'string' || caller.principalId.trim() === '') {
    refuse('unauthorized', 'An authenticated principal is required to read a tenant store.')
  }
  const configured = env[TENANT_ENV]?.trim()
  const claimed = typeof caller.tenantId === 'string' ? caller.tenantId.trim() : ''
  if (configured !== undefined && configured !== '' && !TENANT_ID_PATTERN.test(configured)) {
    refuse('invalid-input', `The configured tenant id is not valid: ${TENANT_ENV}.`)
  }
  if (claimed !== '') {
    if (!TENANT_ID_PATTERN.test(claimed)) {
      refuse('invalid-input', 'The caller tenant id is not valid: 2-63 characters, starting with a letter or digit, with no path separators.')
    }
    if (configured !== undefined && configured !== '' && configured !== claimed) {
      refuse('tenant-mismatch', `The caller belongs to tenant ${claimed}, not this deployment's tenant ${configured}.`)
    }
    return claimed
  }
  return configured !== undefined && configured !== '' ? configured : 'default'
}
