import { type FormEvent, useEffect, useState } from 'react'
import '../office/office.css'

interface Provider { id: string; name: string; configured: boolean }

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function SettingsView({ refreshVersion = 0, onSaved }: { refreshVersion?: number; onSaved?: () => void } = {}) {
  const [providers, setProviders] = useState<Provider[]>([])
  const [current, setCurrent] = useState<{ configured: boolean; provider: string; model: string }>()
  const [apiKey, setApiKey] = useState('')
  const [provider, setProvider] = useState('')
  const [models, setModels] = useState<string[]>([])
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<{ ok: boolean; text: string }>()
  const local = provider === 'ollama'

  const refresh = async () => {
    setProviders(await api<Provider[]>('/api/providers'))
    setCurrent(await api('/api/config/model-provider'))
  }
  useEffect(() => { void refresh().catch((error: Error) => setMessage({ ok: false, text: error.message })) }, [refreshVersion])

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setMessage(undefined)
    try { await action() } catch (error) { setMessage({ ok: false, text: error instanceof Error ? error.message : 'Serveur injoignable.' }) }
    setBusy(false)
  }

  const reset = () => { setModels([]); setModel('') }

  const connect = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      const result = await api<{ needsProvider?: boolean; provider: string; models: string[] }>('/api/config/connect', {
        apiKey: local ? 'ollama' : apiKey, ...(provider && { provider }),
      })
      if (result.needsProvider) return setMessage({ ok: false, text: 'Clé non reconnue : choisis le fournisseur.' })
      setProvider(result.provider)
      setModels(result.models)
      setModel(result.models[0] ?? '')
      if (!result.models.length) setMessage({ ok: false, text: 'Aucun modèle disponible avec cette clé.' })
    })
  }

  const save = () => void run(async () => {
    const key = local ? 'ollama' : apiKey
    await api('/api/config/test', { apiKey: key, provider, model })
    await api('/api/config/model-provider', { provider, model, ...(!local && { apiKey }) })
    setApiKey('')
    reset()
    await refresh()
    onSaved?.()
    setMessage({ ok: true, text: 'Connexion testée et enregistrée.' })
  })

  return (
    <section className="office mx-auto max-w-xl space-y-3 text-[#14213D]">
      <h2 className="text-xl font-semibold text-[#0B2A6B]">Connexion à un modèle</h2>
      <p>{current?.configured ? `✓ Connecté : ${current.provider} · ${current.model}` : '⚠ Aucun modèle connecté.'}</p>
      <form onSubmit={connect} className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">Fournisseur
          <select value={provider} onChange={(e) => { setProvider(e.target.value); reset() }}>
            <option value="">Détecter à partir de la clé</option>
            {providers.map((p) => <option key={p.id} value={p.id}>{p.name}{p.configured && p.id !== 'ollama' ? ' (clé enregistrée)' : ''}</option>)}
          </select>
        </label>
        {local ? <p>Aucune clé nécessaire. Ollama doit être lancé sur cet ordinateur.</p> : (
          <label className="flex flex-col gap-1">Clé API
            <input type="password" autoComplete="off" value={apiKey} onChange={(e) => { setApiKey(e.target.value.trim()); reset() }} className="rounded-lg border border-solid border-[#D8E3F3] p-2" />
          </label>
        )}
        <button type="submit" disabled={busy || (!local && !apiKey)}>{busy ? 'Patiente…' : 'Continuer'}</button>
      </form>
      {models.length > 0 && (
        <div className="flex flex-col gap-3">
          <label className="flex flex-col gap-1">Modèle
            <select value={model} onChange={(e) => setModel(e.target.value)}>{models.map((m) => <option key={m}>{m}</option>)}</select>
          </label>
          <button type="button" disabled={busy} onClick={save}>Tester et enregistrer</button>
        </div>
      )}
      {message && <p role={message.ok ? 'status' : 'alert'} className={message.ok ? 'text-green-700' : 'text-red-700'}>{message.ok ? '✓' : '⚠'} {message.text}</p>}
      <p className="text-sm text-[#52627F]">Tes demandes seront envoyées au fournisseur choisi. La clé est gardée dans le coffre du système.</p>
    </section>
  )
}
