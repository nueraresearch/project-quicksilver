'use client'

import Link from 'next/link'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { authFailureMessage, consoleHeaders, resolveConsoleAccess } from '@/lib/console-auth'

type ContentSection = { id: string; title: string; stores: string[] }
type ContentStore = { name: string; section: string; title: string; editable: boolean }
type ContentRecord = Record<string, unknown> & { id: string; revision: number }
type Overview = { sections: ContentSection[]; stores: ContentStore[]; source: 'native' | 'native-local' }
type Revision = { revision: number; digest: string; state: string; actor_id: string; created_at: string }

const METADATA = new Set([
  'id', 'tenant_id', 'revision', 'published_revision', 'lifecycle',
  'created_at', 'created_by', 'updated_at', 'updated_by',
  'deleted_at', 'deleted_by', 'delete_reason', 'purge_after',
])

function editableFields(record: ContentRecord): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !METADATA.has(key)))
}

function recordLabel(record: ContentRecord): string {
  for (const key of ['name', 'title', 'display_name', 'slug', 'id']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return record.id
}

export default function ContentAdminPage() {
  const [token, setToken] = useState<string | null>(null)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [storeName, setStoreName] = useState('')
  const [records, setRecords] = useState<ContentRecord[]>([])
  const [selected, setSelected] = useState<ContentRecord | null>(null)
  const [draft, setDraft] = useState('{}')
  const [newId, setNewId] = useState('')
  const [creating, setCreating] = useState(false)
  const [includeDeleted, setIncludeDeleted] = useState(false)
  const [revisions, setRevisions] = useState<Revision[]>([])
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [needsSignIn, setNeedsSignIn] = useState(false)

  const store = useMemo(() => overview?.stores.find((item) => item.name === storeName) ?? null, [overview, storeName])

  const call = useCallback(async (path: string, init: RequestInit = {}, activeToken = token) => {
    const headers: Record<string, string> = {
      ...consoleHeaders(path, activeToken),
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    }
    const response = await fetch(path, { ...init, headers: { ...headers, ...(init.headers as Record<string, string> ?? {}) }, cache: 'no-store' })
    const body = await response.json().catch(() => ({})) as Record<string, unknown>
    if (!response.ok) {
      const failure = authFailureMessage(response.status, 'content', typeof body.error === 'string' ? body.error : undefined)
      throw new Error(failure ?? (typeof body.error === 'string' ? body.error : 'The content request failed.'))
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
          throw new Error('Sign in with an account that can administer content.')
        }
        if (access.whoami && !access.whoami.permissions.includes('tenant:admin')) {
          throw new Error('Your account cannot administer content (needs tenant:admin).')
        }
        const body = await call('/api/content', {}, access.token) as unknown as Overview
        if (!current) return
        setOverview(body)
        const first = body.stores.find((item) => item.editable) ?? body.stores[0]
        if (first) setStoreName(first.name)
      })
      .catch((cause) => { if (current) setError((cause as Error).message) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [call])

  useEffect(() => {
    if (!overview || !storeName) return
    let current = true
    setLoading(true)
    setError(null)
    setSelected(null)
    setRevisions([])
    const query = includeDeleted ? '?includeDeleted=1&limit=100' : '?limit=100'
    call(`/api/content/${encodeURIComponent(storeName)}${query}`)
      .then((body) => { if (current) setRecords((body.records as ContentRecord[] | undefined) ?? []) })
      .catch((cause) => { if (current) setError((cause as Error).message) })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [overview, storeName, includeDeleted, call])

  async function openRecord(record: ContentRecord) {
    setError(null)
    setMessage(null)
    try {
      const body = await call(`/api/content/${encodeURIComponent(storeName)}/${encodeURIComponent(record.id)}`)
      const fresh = body.record as ContentRecord
      setSelected(fresh)
      setDraft(JSON.stringify(editableFields(fresh), null, 2))
      setCreating(false)
      const history = await call(`/api/content/${encodeURIComponent(storeName)}/${encodeURIComponent(record.id)}/revisions`)
      setRevisions((history.revisions as Revision[] | undefined) ?? [])
    } catch (cause) {
      setError((cause as Error).message)
    }
  }

  function startCreate() {
    setCreating(true)
    setSelected(null)
    setDraft('{\n  "name": "New record"\n}')
    setNewId('')
    setRevisions([])
    setMessage(null)
    setError(null)
  }

  async function save() {
    let fields: Record<string, unknown>
    try {
      const parsed = JSON.parse(draft) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('The record fields must be a JSON object.')
      fields = parsed as Record<string, unknown>
    } catch (cause) {
      setError((cause as Error).message)
      return
    }
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      let saved: ContentRecord | null = null
      if (creating) {
        const body = await call(`/api/content/${encodeURIComponent(storeName)}`, {
          method: 'POST',
          body: JSON.stringify({ fields, ...(newId.trim() === '' ? {} : { id: newId.trim() }) }),
        })
        saved = body.record as ContentRecord
        setCreating(false)
        setSelected(saved)
        setMessage(`Created ${saved.id} at revision ${saved.revision}.`)
      } else if (selected) {
        const body = await call(`/api/content/${encodeURIComponent(storeName)}/${encodeURIComponent(selected.id)}`, {
          method: 'POST',
          body: JSON.stringify({ fields, expectedRevision: selected.revision }),
        })
        saved = body.record as ContentRecord
        setSelected(saved)
        setMessage(`Saved revision ${saved.revision}.`)
      }
      const list = await call(`/api/content/${encodeURIComponent(storeName)}${includeDeleted ? '?includeDeleted=1&limit=100' : '?limit=100'}`)
      setRecords((list.records as ContentRecord[] | undefined) ?? [])
      if (saved) {
        const history = await call(`/api/content/${encodeURIComponent(storeName)}/${encodeURIComponent(saved.id)}/revisions`)
        setRevisions((history.revisions as Revision[] | undefined) ?? [])
      }
    } catch (cause) {
      setError((cause as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function act(action: 'publish' | 'archive' | 'delete' | 'restore') {
    if (!selected) return
    setSaving(true)
    setError(null)
    setMessage(null)
    try {
      const body = await call(
        `/api/content/${encodeURIComponent(storeName)}/${encodeURIComponent(selected.id)}/${action}`,
        {
          method: 'POST',
          body: JSON.stringify({
            expectedRevision: selected.revision,
            ...(action === 'publish' ? { revision: selected.revision } : {}),
          }),
        },
      )
      setSelected(body.record as ContentRecord)
      setMessage(`${action === 'delete' ? 'Soft-deleted' : action === 'publish' ? 'Published' : action === 'archive' ? 'Archived' : 'Restored'} ${selected.id}.`)
      const list = await call(`/api/content/${encodeURIComponent(storeName)}${includeDeleted ? '?includeDeleted=1&limit=100' : '?limit=100'}`)
      setRecords((list.records as ContentRecord[] | undefined) ?? [])
      const history = await call(`/api/content/${encodeURIComponent(storeName)}/${encodeURIComponent(selected.id)}/revisions`)
      setRevisions((history.revisions as Revision[] | undefined) ?? [])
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
          <p className="qs-eyebrow">Content workspace</p>
          <h1>Content administration</h1>
          <p>Create, edit, publish, archive, delete and restore records in the native tenant store.</p>
        </div>
        <button className="qs-action-primary" type="button" onClick={startCreate} disabled={!store?.editable}>New record</button>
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
          {needsSignIn && <Link className="qs-action-secondary" href="/sign-in?returnTo=%2Fcontent">Sign in</Link>}
        </div>
      )}
      {message && <p className="qs-helper" role="status">{message}</p>}

      <div className="grid gap-5 lg:grid-cols-[280px_minmax(0,1fr)]">
        <aside className="qs-panel">
          <div className="qs-section-heading"><div><h2>Content types</h2><p>{loading ? 'Loading…' : `${records.length} shown`}</p></div></div>
          <label className="qs-field">
            <span>Store</span>
            <select
              value={storeName}
              onChange={(event) => { setStoreName(event.currentTarget.value); setCreating(false); setSelected(null) }}
            >
              {(overview?.sections ?? []).map((section) => (
                <optgroup key={section.id} label={section.title}>
                  {section.stores.map((name) => {
                    const item = overview?.stores.find((candidate) => candidate.name === name)
                    return <option key={name} value={name}>{item?.title ?? name}{item?.editable ? '' : ' (read-only)'}</option>
                  })}
                </optgroup>
              ))}
            </select>
          </label>
          <label className="qs-field mt-3">
            <span><input type="checkbox" checked={includeDeleted} onChange={(event) => setIncludeDeleted(event.currentTarget.checked)} /> Include deleted</span>
          </label>
          <p className="qs-helper mt-3">{store?.editable ? 'Writes are tenant-scoped and revision-checked.' : 'Derived and audit stores are read-only.'}</p>
          <ul className="mt-4 grid list-none gap-2 p-0">
            {records.map((record) => (
              <li key={record.id}>
                <button
                  type="button"
                  className="qs-action-secondary w-full text-left"
                  onClick={() => { void openRecord(record) }}
                  aria-current={selected?.id === record.id ? 'true' : undefined}
                >
                  <strong className="block break-words">{recordLabel(record)}</strong>
                  <span className="qs-helper">{record.id} · rev {record.revision}</span>
                </button>
              </li>
            ))}
          </ul>
          {!loading && records.length === 0 && <p className="qs-helper">No records in this store.</p>}
        </aside>

        <section className="qs-panel" aria-labelledby="content-editor-title">
          <div className="qs-section-heading">
            <div>
              <h2 id="content-editor-title">{creating ? 'New record' : selected ? recordLabel(selected) : 'Select a record'}</h2>
              <p>{selected ? `${selected.id} · revision ${selected.revision}${typeof selected.lifecycle === 'string' ? ` · ${selected.lifecycle}` : ''}` : 'Choose a record or create one.'}</p>
            </div>
          </div>

          {(creating || selected) && (
            <>
              {creating && (
                <label className="qs-field">
                  <span>Record id (optional)</span>
                  <input value={newId} onChange={(event) => setNewId(event.currentTarget.value)} placeholder="Leave blank to allocate one" />
                </label>
              )}
              <label className="qs-field mt-3">
                <span>Record fields (JSON)</span>
                <textarea rows={18} value={draft} onChange={(event) => setDraft(event.currentTarget.value)} spellCheck={false} />
              </label>
              <div className="mt-3 flex flex-wrap gap-2">
                <button className="qs-action-primary" type="button" onClick={() => { void save() }} disabled={saving || !store?.editable}>
                  {saving ? 'Saving…' : creating ? 'Create record' : 'Save changes'}
                </button>
                {selected && store?.editable && (
                  <>
                    <button className="qs-action-secondary" type="button" onClick={() => { void act('publish') }} disabled={saving}>Publish revision {selected.revision}</button>
                    <button className="qs-action-secondary" type="button" onClick={() => { void act('archive') }} disabled={saving}>Archive</button>
                    <button className="qs-action-secondary" type="button" onClick={() => { void act('delete') }} disabled={saving}>Soft delete</button>
                    <button className="qs-action-secondary" type="button" onClick={() => { void act('restore') }} disabled={saving}>Restore</button>
                  </>
                )}
              </div>
              <p className="qs-helper mt-2">Each save, publish, archive, delete and restore writes a revision snapshot. A stale revision is refused.</p>
            </>
          )}

          {selected && revisions.length > 0 && (
            <div className="mt-5">
              <h3>Revision history</h3>
              <ul className="mt-2 grid list-none gap-2 p-0">
                {revisions.map((revision) => (
                  <li key={`${revision.revision}-${revision.digest}`} className="qs-data-card">
                    <strong>Revision {revision.revision}</strong> · {revision.state}
                    <p className="qs-helper">{revision.actor_id} · {revision.created_at}</p>
                    <p className="qs-helper break-all">{revision.digest}</p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    </main>
  )
}
