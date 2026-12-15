/**
 * The console's read seam.
 *
 * Exactly one source is chosen per request, from the environment, and the
 * routes never branch on it: they call the interface and map a failure with
 * `readRefusal`. A half-configured or unreachable native host is a refusal, not
 * a reason to quietly read Sanity or to fall back to a shared token.
 */
import { legacySanitySelection } from '@quicksilver/strapi-plugin-quicksilver/engine/entityDirectory.ts'

import type { CompanyModelReads, ReadSourceName } from './company-model.ts'
import { NativeHostError, nativeHostFor, readSource, type NativeCaller } from './native-host.ts'
import { nativeCompanyReads } from './native-company-reads.ts'
import { nativeLocalCompanyReads } from './native-decision-store.ts'
import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

export interface ReadsRefusal {
  ok: false
  status: number
  body: { error: string; code: string }
}

export type ReadsResult = { ok: true; reads: CompanyModelReads } | ReadsRefusal

export function companyModelReads(
  caller: NativeCaller,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadsResult {
  // The Sanity company-model adapter is retired. Naming Sanity in any legacy
  // source selector refuses rather than falling back to another store; the
  // native store is the only source for the decision list and entity directory.
  const retired = legacySanitySelection(env)
  if (retired !== null) {
    return {
      ok: false,
      status: 503,
      body: {
        error: retired === 'QUICKSILVER_READ_SOURCE'
          ? 'The Sanity company-model read adapter has been retired; the decision list and entity directory are served by the native store.'
          : `${retired}=sanity is retired; the decision list and entity directory are served by the native store.`,
        code: 'sanity-read-retired',
      },
    }
  }
  const source = readSource(env)
  if (source.kind === 'invalid') {
    return { ok: false, status: 503, body: { error: source.error, code: 'misconfigured' } }
  }
  if (source.kind === 'native') {
    return { ok: true, reads: nativeCompanyReads(nativeHostFor(source, caller)) }
  }
  if (source.kind === 'native-local') {
    return { ok: true, reads: nativeLocalCompanyReads(caller, env) }
  }
  return {
    ok: false,
    status: 503,
    body: {
      error: 'The Sanity company-model read adapter has been retired; the decision list and entity directory are served by the native store.',
      code: 'sanity-read-retired',
    },
  }
}

/** A read failure as the console's refusal shape, without leaking a credential. */
export function readRefusal(
  source: ReadSourceName,
  error: unknown,
  options: { notFound?: string } = {},
): ReadsRefusal {
  if (options.notFound !== undefined && error instanceof NativeHostError && error.status === 404) {
    return { ok: false, status: 404, body: { error: options.notFound, code: 'not-found' } }
  }
  // A native store refusal is a typed answer, not an outage: a cross-tenant id
  // must read as 403 tenant-mismatch, never as 503 or a 404 that hides the boundary.
  if (error instanceof QuicksilverRefusal) {
    const code = error.code
    const status =
      code === 'tenant-mismatch' || code === 'unauthorized' ? 403
        : code === 'unknown-record' ? 404
          : code === 'conflict' ? 409
            : code === 'invalid-input' ? 400
              : 503
    return {
      ok: false,
      status,
      body: { error: options.notFound !== undefined && code === 'unknown-record' ? options.notFound : error.message, code: code === 'unknown-record' ? 'not-found' : code },
    }
  }
  if (source === 'native') {
    return {
      ok: false,
      status: 503,
      body: {
        error: error instanceof NativeHostError ? error.message : 'Could not reach the native Quicksilver host.',
        code: 'native-unavailable',
      },
    }
  }
  return {
    ok: false,
    status: 503,
    body: { error: 'Could not load the requested records. Check the configured Quicksilver read data source.', code: 'unavailable' },
  }
}
