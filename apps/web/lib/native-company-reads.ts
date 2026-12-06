/**
 * The native Quicksilver host as a `CompanyModelReads` source.
 *
 * A thin adapter: the host's HTTP shapes and their mapping live in
 * `native-reads.ts`, and this file only presents them through the shared
 * interface. No caching, no fallback, and no filling of fields the host does
 * not serve.
 */
import type { CompanyModelReads } from './company-model.ts'
import type { NativeHostSettings } from './native-host.ts'
import { loadNativeCompany, loadNativeDecision, loadNativeDecisionList } from './native-reads.ts'

export function nativeCompanyReads(host: NativeHostSettings, fetcher: typeof fetch = fetch): CompanyModelReads {
  return {
    source: 'native',
    listDecisions: (query) => loadNativeDecisionList(host, query, fetcher),
    getDecision: (id, viewer) => loadNativeDecision(host, id, viewer.id, fetcher),
    listCompany: () => loadNativeCompany(host, fetcher),
  }
}
