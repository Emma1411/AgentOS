import { useState, type FormEvent } from 'react'

export type ProviderId = 'openai' | 'deepseek'
export type ProviderSettings = { configured: boolean; provider: ProviderId; model: string }

const NAMES: Record<ProviderId, string> = { openai: 'OpenAI', deepseek: 'DeepSeek' }
const DEFAULTS: Record<ProviderId, string> = { openai: 'gpt-4o', deepseek: 'deepseek-flash' }

type Props = {
  settings: ProviderSettings
  onSkip: () => void
  onDirty: () => void
  onSaving: () => void
  onSaved: (settings: ProviderSettings) => void
}

async function call(path: string, options: RequestInit): Promise<Record<string, unknown>> {
  const response = await fetch(path, options)
  const value = (await response.json()) as Record<string, unknown>
  if (!response.ok) throw new Error(typeof value.error === 'string' ? value.error : 'Une erreur est survenue.')
  return value
}

const post = (path: string, body: object) =>
  call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

export default function ModelSettings({ settings, onSkip, onDirty, onSaving, onSaved }: Props) {
  const [apiKey, setApiKey] = useState('')
  const [provider, setProvider] = useState<ProviderId>()
  const [models, setModels] = useState<string[]>([])
  const [model, setModel] = useState('')
  const [askProvider, setAskProvider] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setMessage('')
    try {
      await action()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Une erreur est survenue.')
    } finally {
      setBusy(false)
    }
  }

  function reset(key: string) {
    onDirty()
    setApiKey(key)
    setProvider(undefined)
    setModels([])
    setAskProvider(false)
    setMessage('')
  }

  const connect = (chosen?: ProviderId) => run(async () => {
    const value = await post('/api/config/connect', { apiKey: apiKey.trim(), ...(chosen ? { provider: chosen } : {}) })
    if (value.needsProvider) {
      setAskProvider(true)
      return
    }
    const found = value.provider as ProviderId
    const list = value.models as string[]
    if (!list.length) throw new Error('Aucun modèle disponible avec cette clé.')
    setAskProvider(false)
    setProvider(found)
    setModels(list)
    setModel(list.includes(DEFAULTS[found]) ? DEFAULTS[found] : list[0])
  })

  const testAndSave = () => run(async () => {
    const body = { apiKey: apiKey.trim(), provider: provider!, model }
    await post('/api/config/test', body)
    onSaving()
    await post('/api/config/model-provider', body)
    setApiKey('')
    onSaved({ configured: true, provider: body.provider, model })
  })

  const removeKey = () => run(async () => {
    await call(`/api/config/model-provider?provider=${settings.provider}`, { method: 'DELETE' })
    onSaved({ ...settings, configured: false })
  })

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void (provider ? testAndSave() : connect())
  }

  return <section className="activity-card provider-setup" aria-labelledby="provider-title">
    <div className="activity-heading">
      <div><p className="eyebrow">CONNEXION</p><h2 id="provider-title">Collez votre clé API</h2></div>
      <button type="button" className="secondary" disabled={busy} onClick={onSkip}>Plus tard</button>
    </div>
    <p className="muted">Clé OpenAI ou DeepSeek. Elle reste sur votre ordinateur, dans le coffre du système.</p>
    <form onSubmit={submit} className="form-stack">
      <label>Clé API<input aria-label="Clé API" type="password" autoComplete="new-password" value={apiKey} disabled={busy} onChange={(event) => reset(event.target.value)} maxLength={4096} required /></label>
      {provider && <>
        <p className="muted" role="status">{NAMES[provider]} reconnu.</p>
        <label>Modèle<select aria-label="Modèle" value={model} disabled={busy} onChange={(event) => setModel(event.target.value)}>
          {models.map((id) => <option key={id}>{id}</option>)}
        </select></label>
      </>}
      {askProvider && <div className="provider-actions">
        <span className="muted">De qui vient cette clé ?</span>
        {(Object.keys(NAMES) as ProviderId[]).map((id) => <button key={id} type="button" className="secondary" disabled={busy} onClick={() => void connect(id)}>{NAMES[id]}</button>)}
      </div>}
      {message && <p className="provider-warning" role="alert">{message}</p>}
      <div className="provider-actions">
        <button type="submit" disabled={busy || !apiKey.trim()}>{busy ? 'Vérification…' : provider ? 'Tester et enregistrer' : 'Continuer'}</button>
        {settings.configured && <button type="button" className="secondary danger" disabled={busy} onClick={() => void removeKey()}>Supprimer la clé {NAMES[settings.provider]}</button>}
      </div>
    </form>
  </section>
}