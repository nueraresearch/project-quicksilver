'use client'

import Link from 'next/link'
import { useCallback, useEffect, useState } from 'react'
import { authFailureMessage, consoleHeaders, resolveConsoleAccess } from '@/lib/console-auth'

type ShadowRecord = Record<string, unknown> & {
  id: string
  revision: number
  department: string
  description: string
  proposedAt: string
  kernel: { recommendation: string; riskLevel: number }
  verdict: string | null
  outcome: string | null
  note: string | null
}

type Overview = { records: ShadowRecord[]; source: 'native' | 'native-local' }

function fmt(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : '—'
}

export default function ShadowPage() {
  const [token, setToken] = useState<string | null>(null)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [records, setRecords] = useState<ShadowRecord[]>([])
  const [selected, setSelected] = useState<ShadowRecord | null>(null)
  const [verdict, setVerdict] = useState('')
  const [outcome, setOutcome] = useState('')
  const [note, setNote] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [needsSignIn, setNeedsSignIn] = useState(false)

  const call = useCallback(async (path: string, init: RequestInit = {}, activeToken = token) => {
    const headers: Record<string, string> = {
      ...consoleHeaders(path, activeToken),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    }
    const response = await fetch(path, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> ?? {}) }, cache: 'no-store' })
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      const failure = authFailureMessage(response.status, 'shadow', typeof body.error === 'string' ? body.error : undefined)
      throw new Error(failure ?? (typeof body.error === 'string' ? body.error : 'The shadow request failed.'))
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
          throw new Error('Sign in with an account that can review shadow records.')
        }
        if (access.whoami && !access.whoami.permissions.includes('tenant:admin')) {
          throw new Error('Your account cannot review shadow records (needs tenant:admin).')
        }
        const body = await call('/api/shadow', {}, access.token) as unknown as Overview
        if (!current) return
        setOverview(body)
        setRecords(body.records)
      })
      .catch((cause) => { if (current) setError((cause as Error).message) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [call])

  function choose(record: ShadowRecord) {
    setSelected(record)
    setVerdict(record.verdict ?? '')
    setOutcome(record.outcome ?? '')
    setNote(record.note ?? '')
    setMessage(null)
    setError(null)
  }

  async function save() {
    if (!selected) return
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      const body = await call(`/api/shadow/${encodeURIComponent(selected.id)}`, {
        method: 'POST',
        body: JSON.stringify({
          expectedRevision: selected.revision,
          verdict: verdict === '' ? null : verdict,
          outcome: outcome === '' ? null : outcome,
          note: note.trim() === '' ? null : note.trim(),
        }),
      })
      const record = body.record as ShadowRecord
      setSelected(record)
      setRecords((current) => current.map((item) => (item.id === record.id ? record : item)))
      setMessage(`Saved overlay at revision ${record.revision}.`)
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <main className="app-main">
      <div className="qs-page-heading">
        <div>
          <p className="qs-eyebrow">Shadow workspace</p>
          <h1>Shadow review</h1>
          <p>Read the source-owned shadow record and edit only the owner&apos;s overlay. Source fields never change here.</p>
        </div>
      </div>

      {overview && (
        <p className="qs-helper" role="status" data-source={overview.source}>
          {overview.source === 'native'
            ? 'Reading and writing the native Quicksilver host. The tenant comes from your signed-in account.'
            : 'Reading and writing the in-process native store. The tenant comes from the console configuration.'}
        </p>
      )}

      {error && (
        <div className="qs-data-card" role="alert">
          <p>{error}</p>
          {needsSignIn && <Link className="qs-action-secondary" href="/sign-in?returnTo=%2Fshadow">Sign in</Link>}
        </div>
      )}
      {message && <p className="qs-helper" role="status">{message}</p>}

      <div className="grid gap-5 lg:grid-cols-[320px_minmax(0,1fr)]">
        <aside className="qs-panel">
          <div className="qs-section-heading"><div><h2>Recommendations</h2><p>{loading ? 'Loading…' : `${records.length} shown`}</p></div></div>
          <ul className="mt-4 grid list-none gap-2 p-0">
            {records.map((record) => (
              <li key={record.id}>
                <button
                  type="button"
                  className="qs-action-secondary w-full flex-col items-start text-left"
                  onClick={() => choose(record)}
                  aria-current={selected?.id === record.id ? 'true' : undefined}
                >
                  <strong className="block break-words">{record.description}</strong>
                  <span className="qs-helper">{record.department} · {record.verdict ?? 'waiting for verdict'}</span>
                </button>
              </li>
            ))}
          </ul>
          {!loading && records.length === 0 && <p className="qs-helper">No shadow recommendations in this tenant.</p>}
        </aside>

        <section className="qs-panel" aria-labelledby="shadow-editor-title">
          <div className="qs-section-heading">
            <div>
              <h2 id="shadow-editor-title">{selected ? 'Review recommendation' : 'Select a recommendation'}</h2>
              <p>{selected ? `${selected.id} · overlay revision ${selected.revision}` : 'Choose a record to read its source fields and edit the overlay.'}</p>
            </div>
          </div>

          {selected ? (
            <>
              <div className="qs-data-card">
                <h3>Source record (read-only)</h3>
                <p><strong>Department</strong> {selected.department}</p>
                <p>{selected.description}</p>
                <p className="qs-helper">
                  Proposed {fmt(selected.proposedAt)} · kernel {selected.kernel.recommendation}, risk {selected.kernel.riskLevel}
                  {typeof selected.intentId === 'string' ? ` · intent ${selected.intentId}` : ''}
                </p>
                <p className="qs-helper">The source owns these fields. This page cannot rewrite them.</p>
              </div>

              <div className="mt-4">
                <h3>Owner overlay (editable)</h3>
                <label className="mt-3 block">
                  <span className="qs-field__label">Verdict</span>
                  <select className="qs-field" value={verdict} onChange={(event) => { setVerdict(event.currentTarget.value); if (event.currentTarget.value === '') setOutcome('') }}>
                    <option value="">Not judged</option>
                    <option value="accepted">Accepted</option>
                    <option value="modified">Modified</option>
                    <option value="rejected">Rejected</option>
                  </select>
                </label>
                <label className="mt-3 block">
                  <span className="qs-field__label">Outcome</span>
                  <select className="qs-field" value={outcome} onChange={(event) => setOutcome(event.currentTarget.value)} disabled={verdict === ''}>
                    <option value="">Not recorded</option>
                    <option value="good">Good</option>
                    <option value="neutral">Neutral</option>
                    <option value="bad">Bad</option>
                  </select>
                </label>
                <label className="mt-3 block">
                  <span className="qs-field__label">Owner note</span>
                  <textarea className="qs-field qs-field--textarea" rows={4} value={note} maxLength={500} onChange={(event) => setNote(event.currentTarget.value)} />
                </label>
                <div className="mt-3 flex flex-wrap gap-2">
                  <button className="qs-action-primary" type="button" onClick={() => { void save() }} disabled={saving}>
                    {saving ? 'Saving…' : 'Save overlay'}
                  </button>
                </div>
                <p className="qs-helper mt-2">A stale overlay revision is refused. Reload and review again.</p>
                {typeof selected.overlayUpdatedBy === 'string' && (
                  <p className="qs-helper">Last overlay by {selected.overlayUpdatedBy} at {fmt(selected.overlayUpdatedAt)}.</p>
                )}
              </div>
            </>
          ) : (
            <p className="qs-helper">No recommendation selected.</p>
          )}
        </section>
      </div>
    </main>
  )
}
