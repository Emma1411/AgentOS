import { useState } from 'react'

async function api<T>(path: string, method: string, body: object = {}): Promise<T> {
  const response = await fetch(path, method === 'GET' ? { method } : { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function WorkspaceMenu({ id, name, onSelect, onRefresh }: { id: string; name: string; onSelect: (id: string) => void; onRefresh: () => void }) {
  const [archived, setArchived] = useState<{ id: string; name: string }>()
  const [archives, setArchives] = useState<Array<{ id: string; name: string }>>()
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
    setArchives((items) => items ? [...items.filter((item) => item.id !== id), { id, name }] : items)
    onSelect('')
  })
  const restore = (workspaceId: string) => void act(async () => {
    await api(`/api/workspaces/${workspaceId}/unarchive`, 'POST')
    setArchives((items) => items?.filter((item) => item.id !== workspaceId))
    setArchived((item) => item?.id === workspaceId ? undefined : item)
    onSelect(workspaceId)
  })
  const showArchives = () => {
    if (archives) { setArchives(undefined); return }
    void act(async () => setArchives(await api<Array<{ id: string; name: string }>>('/api/archived-workspaces', 'GET')))
  }

  return (
    <>
      <details>
        <summary aria-label="Actions du workspace">⋯</summary>
        {id && <label>Renommer <input key={`${id}:${name}`} maxLength={80} defaultValue={name} disabled={busy} onBlur={(e) => rename(e.target.value)} /></label>}
        <button type="button" disabled={busy} onClick={create}>Nouveau</button>
        {id && <button type="button" disabled={busy} onClick={duplicate}>Dupliquer</button>}
        {id && <button type="button" disabled={busy} onClick={archive}>Archiver</button>}
        <button type="button" disabled={busy} aria-expanded={!!archives} onClick={showArchives}>{archives ? 'Masquer les archives' : 'Workspaces archivés'}</button>
        {archives && <div aria-label="Workspaces archivés">
          {archives.length === 0 ? <p>Aucun workspace archivé.</p> : <ul>{archives.map((item) => (
            <li key={item.id}>{item.name} <button type="button" disabled={busy} aria-label={`Restaurer ${item.name}`} onClick={() => restore(item.id)}>Restaurer</button></li>
          ))}</ul>}
        </div>}
      </details>
      {archived && <span role="status">« {archived.name} » archivé. <button type="button" disabled={busy} onClick={() => restore(archived.id)}>Annuler</button></span>}
      {message && <span role="status">{message}</span>}
    </>
  )
}