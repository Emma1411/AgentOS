import { useState } from 'react'

async function api<T>(path: string, method: string, body: object = {}): Promise<T> {
  const response = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function WorkspaceMenu({ id, name, onSelect, onRefresh }: { id: string; name: string; onSelect: (id: string) => void; onRefresh: () => void }) {
  const [archived, setArchived] = useState<{ id: string; name: string }>()
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  const act = async (action: () => Promise<void>) => {
    setBusy(true)
    setMessage('')
    try { await action() } catch (cause) { setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`) }
    finally { setBusy(false) }
  }
  const create = () => void act(async () => { const result = await api<{ id: string }>('/api/workspaces', 'POST', { name: 'Nouveau workspace' }); onSelect(result.id) })
  const rename = (next: string) => {
    if (next.trim() && next.trim() !== name) void act(async () => { await api(`/api/workspaces/${id}`, 'PATCH', { name: next.trim() }); onRefresh(); setMessage('✓ Renommé.') })
  }
  const duplicate = () => void act(async () => { const result = await api<{ id: string }>(`/api/workspaces/${id}/duplicate`, 'POST'); onSelect(result.id) })
  const archive = () => void act(async () => {
    await api(`/api/workspaces/${id}/archive`, 'POST')
    setArchived({ id, name })
    onSelect('')
  })
  const undo = () => void act(async () => {
    if (!archived) return
    await api(`/api/workspaces/${archived.id}/unarchive`, 'POST')
    onSelect(archived.id)
    setArchived(undefined)
  })

  return (
    <>
      <details>
        <summary aria-label="Actions du workspace">⋯</summary>
        {id && <label>Renommer <input key={`${id}:${name}`} maxLength={80} defaultValue={name} disabled={busy} onBlur={(e) => rename(e.target.value)} /></label>}
        <button type="button" disabled={busy} onClick={create}>Nouveau</button>
        {id && <button type="button" disabled={busy} onClick={duplicate}>Dupliquer</button>}
        {id && <button type="button" disabled={busy} onClick={archive}>Archiver</button>}
      </details>
      {archived && <span role="status">« {archived.name} » archivé. <button type="button" disabled={busy} onClick={undo}>Annuler</button></span>}
      {message && <span role="status">{message}</span>}
    </>
  )
}