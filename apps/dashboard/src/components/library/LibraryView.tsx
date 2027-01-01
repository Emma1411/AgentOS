import { type FormEvent, useState } from 'react'
import '../missions/missions.css'

interface Found { repo: string; path: string; name: string }
interface Preview extends Found { content: string; sha256: string; incompatibilities: string[] }

async function api<T>(path: string, body: object): Promise<T> {
  const response = await fetch(`/api/skill-catalog/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function LibraryView() {
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<Found[]>()
  const [preview, setPreview] = useState<Preview>()
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setMessage('')
    try { await action() } catch (cause) { setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`) }
    setBusy(false)
  }
  const search = (event: FormEvent) => {
    event.preventDefault()
    setPreview(undefined)
    void run(async () => setFound(await api<Found[]>('find', { query })))
  }
  const show = (item: Found) => void run(async () => setPreview({ ...await api<Preview>('preview', item), name: item.name }))
  const install = () => void run(async () => {
    await api('install', { repo: preview!.repo, path: preview!.path, sha256: preview!.sha256 })
    setPreview(undefined)
    setMessage('✓ Skill installé.')
  })

  return (
    <section className="missions">
      <h2>Bibliothèque</h2>
      <p>Emma propose des skills pour ton équipe. Cette page sert à en ajouter toi-même.</p>
      <form onSubmit={search}>
        <label>Nom du skill<input value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <button type="submit" disabled={busy || !query.trim()}>Rechercher</button>
      </form>
      {message && <p role="status">{message}</p>}
      {found?.length === 0 && <p>Aucun résultat.</p>}
      {preview && (
        <article>
          <strong>{preview.name}</strong> <small>{preview.repo}</small>
          {preview.incompatibilities.map((warning) => <p key={warning}>⚠ {warning}</p>)}
          <pre>{preview.content}</pre>
          <button type="button" disabled={busy} onClick={install}>Installer</button>
          <button type="button" onClick={() => setPreview(undefined)}>Fermer</button>
        </article>
      )}
      {found?.map((item) => (
        <article key={`${item.repo}/${item.path}`}>
          <strong>{item.name}</strong> <small>{item.repo}</small><br />
          <button type="button" disabled={busy} onClick={() => show(item)}>Aperçu</button>
        </article>
      ))}
    </section>
  )
}
