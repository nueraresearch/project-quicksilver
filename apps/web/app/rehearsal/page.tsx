'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { authFailureMessage, consoleHeaders, resolveConsoleAccess } from '@/lib/console-auth'

type DomainRow = {
  domain: string
  count: number
  digest: string
  sourceCount: number
  sourceDigest: string
  absentFields: string[]
}

type Report = {
  version: number
  tenantId: string
  domains: DomainRow[]
  total: { count: number; digest: string }
  absentFields: string[]
}

type Summary = {
  id: string
  tenantId: string
  total: { count: number; digest: string }
  domainCount: number
  absentFieldCount: number
}

type Overview = { tenantId: string; reports: Summary[] }

/** A domain matches when the store returned every field and the same content digest. */
function matches(row: DomainRow): boolean {
  return row.absentFields.length === 0 && row.digest === row.sourceDigest && row.count === row.sourceCount
}

export default function RehearsalPage() {
  const [token, setToken] = useState<string | null>(null)
  const [reports, setReports] = useState<Summary[]>([])
  const [selected, setSelected] = useState<Report | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [needsSignIn, setNeedsSignIn] = useState(false)

  const call = useCallback(async (path: string, activeToken = token) => {
    const response = await fetch(path, { headers: consoleHeaders(path, activeToken), cache: 'no-store' })
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      const failure = authFailureMessage(response.status, 'rehearsal', typeof body.error === 'string' ? body.error : undefined)
      throw new Error(failure ?? (typeof body.error === 'string' ? body.error : 'The rehearsal request failed.'))
    }
    return body
  }, [token])

  useEffect(() => {
    let current = true
    setLoading(true)
    resolveConsoleAccess(undefined, undefined, { withWhoami: true })
      .then(async (access) => {
        if (!current) return
        setToken(access.token)
        if (!access.signedIn) {
          setNeedsSignIn(true)
          throw new Error('Sign in with an account that can read rehearsal reports.')
        }
        if (access.whoami && !access.whoami.permissions.includes('tenant:admin')) {
          throw new Error('Your account cannot read rehearsal reports (needs tenant:admin).')
        }
        const overview = await call('/api/rehearsal', access.token) as unknown as Overview
        if (!current) return
        setReports(overview.reports)
        const first = overview.reports[0]
        if (first) {
          const body = await call(`/api/rehearsal/${encodeURIComponent(first.id)}`, access.token)
          if (current) {
            setSelected(body.report as Report)
            setSelectedId(first.id)
          }
        }
      })
      .catch((cause) => { if (current) setError((cause as Error).message) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [call])

  async function openReport(id: string) {
    setError(null)
    setLoading(true)
    try {
      const body = await call(`/api/rehearsal/${encodeURIComponent(id)}`)
      setSelected(body.report as Report)
      setSelectedId(id)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setLoading(false)
    }
  }

  return (
    <main className="app-main">
      <div className="qs-page-heading">
        <div>
          <p className="qs-eyebrow">Cutover workspace</p>
          <h1>Migration rehearsal</h1>
          <p className="qs-page-heading__summary">Read the passing rehearsal audit: each domain&apos;s record count and content digest, read back from the native store.</p>
        </div>
      </div>

      <p className="qs-helper" role="status">
        Read-only. The rehearsal itself runs as a command because it writes the corpus; this page shows a passing audit for your tenant only.
      </p>

      {error && (
        <div className="qs-data-card" role="alert">
          <p>{error}</p>
          {needsSignIn && <Link className="qs-action-secondary" href="/sign-in?returnTo=%2Frehearsal">Sign in</Link>}
        </div>
      )}

      {!error && !loading && reports.length === 0 && (
        <section className="qs-panel">
          <p className="qs-helper">No passing rehearsal report exists for this tenant yet. Run <code>npm run native:rehearsal -- --root &lt;dir&gt; --report &lt;dir&gt;</code> first.</p>
        </section>
      )}

      {reports.length > 0 && (
        <div className="grid gap-5 lg:grid-cols-[280px_minmax(0,1fr)]">
          <aside className="qs-panel">
            <div className="qs-section-heading"><div><h2>Rehearsals</h2><p>{loading ? 'Loading…' : `${reports.length} report${reports.length === 1 ? '' : 's'}`}</p></div></div>
            <ul className="mt-4 grid list-none gap-2 p-0">
              {reports.map((report) => (
                <li key={report.id}>
                  <button
                    type="button"
                    className="qs-action-secondary w-full text-left"
                    onClick={() => { void openReport(report.id) }}
                    aria-current={report.id === selectedId ? 'true' : undefined}
                  >
                    <strong className="block break-words">{report.total.count} records</strong>
                    <span className="qs-helper">{report.domainCount} domains · {report.absentFieldCount} absent fields</span>
                  </button>
                </li>
              ))}
            </ul>
          </aside>

          <section className="qs-panel" aria-labelledby="rehearsal-report-title">
            <div className="qs-section-heading">
              <div>
                <h2 id="rehearsal-report-title">Domain counts and digests</h2>
                <p>{selected ? `${selected.domains.length} domains · tenant ${selected.tenantId}` : 'Choose a report.'}</p>
              </div>
            </div>

            {selected && (
              <>
                <dl className="qs-stat-grid mt-3">
                  <div className="qs-data-card">
                    <dt className="qs-helper">Total records</dt>
                    <dd className="mt-1 text-2xl font-semibold">{selected.total.count}</dd>
                  </div>
                  <div className="qs-data-card">
                    <dt className="qs-helper">Domains</dt>
                    <dd className="mt-1 text-2xl font-semibold">{selected.domains.length}</dd>
                  </div>
                  <div className="qs-data-card">
                    <dt className="qs-helper">Absent fields</dt>
                    <dd className="mt-1 text-2xl font-semibold">{selected.absentFields.length}</dd>
                  </div>
                </dl>
                <p className="qs-helper mt-2 break-all">Total digest <code>{selected.total.digest}</code></p>

                <div className="mt-4 overflow-x-auto">
                  <table className="w-full min-w-[640px] border-collapse text-left text-sm">
                    <thead>
                      <tr>
                        <th scope="col">Domain</th>
                        <th scope="col">Count</th>
                        <th scope="col">Matches source</th>
                        <th scope="col">Digest</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selected.domains.map((row) => (
                        <tr key={row.domain}>
                          <th scope="row" className="break-words font-normal">{row.domain}</th>
                          <td>{row.count}</td>
                          <td>
                            <span className={`qs-status-pill ${matches(row) ? 'qs-status-pill--success' : 'qs-status-pill--danger'}`}>
                              {matches(row) ? 'Match' : 'Differs'}
                            </span>
                            {row.absentFields.length > 0 && <span className="qs-helper block">Absent: {row.absentFields.join(', ')}</span>}
                          </td>
                          <td className="break-all font-mono text-xs">{row.digest}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="qs-helper mt-2">A match means the store returned the same record count and content digest as the source corpus, with no missing fields.</p>
              </>
            )}
          </section>
        </div>
      )}
    </main>
  )
}

