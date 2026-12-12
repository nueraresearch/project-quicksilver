/**
 * The console seam for the cutover rehearsal report.
 *
 * The rehearsal runs as a command (`npm run native:rehearsal -- --root <dir>
 * --report <dir>`) because it writes the corpus into a store; the console only
 * reads the passing audit. The report is tenant-scoped on disk, so the caller's
 * session tenant decides which reports are visible. Nothing here opens Sanity.
 */
import {
  getRehearsalReport,
  listRehearsalReports,
  type RehearsalReport,
  type RehearsalReportSummary,
} from '@quicksilver/strapi-plugin-quicksilver/host/rehearsal-report.ts'
import { ContentAdminRefusal } from './native-content-admin.ts'
import { nativeContentStoreDir } from './native-content-admin.ts'

export const NATIVE_REHEARSAL_DIR_ENV = 'QUICKSILVER_NATIVE_REHEARSAL_DIR'

type Env = Readonly<Record<string, string | undefined>>

/** Where the passing audits live. Defaults to the same native root as content. */
export function nativeRehearsalDir(env: Env = process.env): string {
  return env[NATIVE_REHEARSAL_DIR_ENV]?.trim() || nativeContentStoreDir(env)
}

function tenantOf(caller: { tenantId?: string }): string {
  const tenant = caller.tenantId?.trim()
  if (tenant === undefined || tenant === '') {
    throw new ContentAdminRefusal(403, 'unauthorized', 'The caller has no tenant, so no rehearsal report is visible.')
  }
  return tenant
}

export interface RehearsalOverview {
  tenantId: string
  reports: RehearsalReportSummary[]
}

export function rehearsalOverview(
  caller: { tenantId?: string },
  env: Env = process.env,
): RehearsalOverview {
  const tenantId = tenantOf(caller)
  return { tenantId, reports: listRehearsalReports(nativeRehearsalDir(env), tenantId) }
}

export function rehearsalReport(
  caller: { tenantId?: string },
  id: string,
  env: Env = process.env,
): RehearsalReport {
  const tenantId = tenantOf(caller)
  return getRehearsalReport(nativeRehearsalDir(env), tenantId, id)
}
