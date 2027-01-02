import { useCallback, useEffect, useState } from 'react'

interface Provider { id: string; name: string; configured: boolean }
interface Search { engine: string; dailyLimit: number; usedToday: number }

async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function SettingsExtras({ refreshVersion = 0, onChanged }: { refreshVersion?: number; onChanged?: () => void } = {}) {
  const [providers, setProviders] = useState<Provider[]>([])
  const [search, setSearch] = useState<Search>()
  const [key, setKey] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    const [available, settings] = await Promise.all([api<Provider[]>('/api/providers'), api<Search>('/api/search')])
    setProviders(available)
    setSearch(settings)
  }, [])
  const act = async (action: () => Promise<unknown>, notify = false) => {
    setBusy(true)
    setMessage('')
    try { await action(); await load(); if (notify) onChanged?.(); setMessage('✓ Enregistré.') }
    catch (cause) { setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`) }
    finally { setBusy(false) }
  }
  useEffect(() => { void load().catch((cause: unknown) => setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`)) }, [load, refreshVersion])

  return (
    <section className="missions">
      <h3>Clés enregistrées</h3>
      <p>Pour remplacer une clé, connecte à nouveau le fournisseur ci-dessus.</p>
      {providers.filter((item) => item.configured && item.id !== 'ollama').map((item) => (
        <article key={item.id}>
          {item.name} <button type="button" disabled={busy} onClick={() => window.confirm(`Supprimer définitivement la clé ${item.name} ? Les agents qui l’utilisent ne répondront plus.`) && void act(() => api(`/api/config/model-provider?provider=${encodeURIComponent(item.id)}`, 'DELETE'), true)}>Supprimer</button>
        </article>
      ))}
      <h3>Recherche web</h3>
      {search && (
        <>
          <p>{search.usedToday} recherche(s) aujourd’hui.</p>
          <label>Limite par jour
            <input key={search.dailyLimit} type="number" min={0} defaultValue={search.dailyLimit} disabled={busy} onBlur={(e) => {
              const value = e.target.valueAsNumber
              if (!Number.isSafeInteger(value) || value < 0) { setMessage('⚠ Limite invalide.'); e.target.value = String(search.dailyLimit); return }
              if (value !== search.dailyLimit) void act(() => api('/api/search', 'PUT', { dailyLimit: value }))
            }} />
          </label>
          <label>Clé Tavily<input type="password" autoComplete="off" value={key} disabled={busy} onChange={(e) => setKey(e.target.value.trim())} /></label>
          <button type="button" disabled={busy || !key} onClick={() => void act(async () => { await api('/api/search/tavily-key', 'PUT', { apiKey: key }); setKey('') })}>Enregistrer la clé</button>
        </>
      )}
      {message && <p role={message.startsWith('⚠') ? 'alert' : 'status'}>{message}</p>}
    </section>
  )
}