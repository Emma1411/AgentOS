import { useEffect, useRef, useState, type FormEvent } from 'react'

export type ProviderId = 'openai' | 'deepseek'
export type ProviderSettings = { configured: boolean; provider: ProviderId; model: string }
const defaults: Record<ProviderId, string> = { openai: 'gpt-4o', deepseek: 'deepseek-flash' }

type Props = {
  settings: ProviderSettings
  onSkip: () => void
  onDirty: () => void
  onSaving: () => void
  onSaved: (settings: ProviderSettings) => void
}

export default function ModelSettings({ settings, onSkip, onDirty, onSaving, onSaved }: Props) {
  const [provider, setProvider] = useState<ProviderId | ''>(settings.configured ? settings.provider : '')
  const [model, setModel] = useState(settings.configured ? settings.model : '')
  const [key, setKey] = useState('')
  const [availableKeys, setAvailableKeys] = useState<Partial<Record<ProviderId, boolean>>>({ [settings.provider]: settings.configured })
  const canReuse = provider !== '' && availableKeys[provider] === true
  const [models, setModels] = useState<string[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const dirty = useRef(false)
  const sequence = useRef(0)
  const pending = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!dirty.current && settings.configured) {
      setProvider(settings.provider)
      setModel(settings.model)
      setAvailableKeys((current) => ({ ...current, [settings.provider]: true }))
    }
  }, [settings])
  useEffect(() => () => { sequence.current += 1; pending.current?.abort() }, [])
  useEffect(() => {
    const controller = new AbortController()
    void fetch('/api/providers', { signal: controller.signal }).then(async (response) => {
      if (!response.ok) return
      const value: unknown = await response.json()
      if (!Array.isArray(value)) return
      const keys: Partial<Record<ProviderId, boolean>> = {}
      for (const item of value as unknown[]) {
        if (item && typeof item === 'object' && 'id' in item && 'configured' in item && (item.id === 'openai' || item.id === 'deepseek') && typeof item.configured === 'boolean') keys[item.id] = item.configured
      }
      setAvailableKeys(keys)
    }).catch(() => {})
    return () => controller.abort()
  }, [])

  function invalidateModels() {
    sequence.current += 1
    pending.current?.abort()
    pending.current = null
    setModels([])
    setLoading(false)
    setMessage('')
  }

  async function loadModels() {
    if (!provider || (!key && !canReuse) || loading || saving) return
    invalidateModels()
    const requestId = sequence.current
    const controller = new AbortController()
    pending.current = controller
    setLoading(true)
    try {
      const response = await fetch('/api/config/models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, ...(key ? { apiKey: key } : {}) }), signal: controller.signal,
      })
      if (!response.ok) throw new Error('Unavailable')
      const value: unknown = await response.json()
      if (!value || typeof value !== 'object' || !('models' in value) || !Array.isArray(value.models) ||
          value.models.length > 500 || !value.models.every((item: unknown) => typeof item === 'string' && /^[\x21-\x7e]{1,120}$/.test(item))) throw new Error('Invalid')
      if (sequence.current !== requestId) return
      setModels(value.models as string[])
      setMessage(value.models.length ? 'Modèles disponibles chargés. Leur compatibilité avec les outils n’est pas garantie.' : 'Aucun modèle disponible ; saisissez un modèle manuellement.')
    } catch {
      if (sequence.current === requestId) setMessage('Impossible de charger les modèles. Vérifiez la clé ou saisissez un modèle manuellement.')
    } finally {
      if (sequence.current === requestId) { setLoading(false); pending.current = null }
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!provider || !model.trim() || (!key && !canReuse) || saving) return
    invalidateModels()
    setSaving(true)
    onSaving()
    try {
      const response = await fetch('/api/config/model-provider', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, model: model.trim(), ...(key ? { apiKey: key } : {}) }),
      })
      if (!response.ok) throw new Error('Unavailable')
      const value: unknown = await response.json()
      if (!value || typeof value !== 'object' || !('configured' in value) || value.configured !== true) throw new Error('Invalid')
      setKey('')
      setAvailableKeys((current) => ({ ...current, [provider]: true }))
      onSaved({ configured: true, provider, model: model.trim() })
    } catch {
      setMessage('Configuration impossible. Vérifiez le fournisseur, le modèle et la clé, puis réessayez.')
    } finally { setSaving(false) }
  }

  async function removeKey() {
    if (!provider || saving) return
    setSaving(true); setMessage('')
    try {
      const response = await fetch(`/api/config/model-provider?provider=${encodeURIComponent(provider)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('Unavailable')
      setAvailableKeys((current) => ({ ...current, [provider]: false }))
      setKey(''); invalidateModels()
      setMessage('Clé supprimée du coffre.')
      if (settings.provider === provider) onSaved({ ...settings, configured: false })
    } catch { setMessage('Suppression impossible. Vérifiez le coffre système et les exécutions actives.') }
    finally { setSaving(false) }
  }

  return <section className="activity-card provider-setup" aria-labelledby="provider-title">
    <div className="activity-heading"><div><p className="eyebrow">FOURNISSEUR IA</p><h2 id="provider-title">Configuration de la clé et du modèle</h2></div><button type="button" className="secondary" disabled={saving} onClick={onSkip}>Ignorer pour l’instant</button></div>
    <p className="muted">La clé est envoyée au serveur local et conservée dans le coffre de votre système. Ne l’exposez pas sur Internet.</p>
    <p className="provider-warning">OpenAI et DeepSeek sont conservés pour compatibilité : aucun des deux n’a été testé dans une boucle d’outils réelle. Choisissez explicitement votre fournisseur.</p>
    <form onSubmit={save} className="form-stack">
      <label>Fournisseur<select aria-label="Fournisseur IA" value={provider} disabled={saving} required onChange={(event) => {
        const next = event.target.value as ProviderId | ''
        dirty.current = true; onDirty(); invalidateModels(); setProvider(next); setKey(''); setModel(next ? defaults[next] : '')
      }}><option value="">Sélectionner un fournisseur</option><option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option></select></label>
      <label>Clé API {canReuse && <span className="optional">(laisser vide pour garder la clé enregistrée)</span>}<input aria-label="Clé API" type="password" autoComplete="new-password" value={key} disabled={saving} onChange={(event) => { dirty.current = true; onDirty(); invalidateModels(); setKey(event.target.value) }} maxLength={4096} required={!canReuse} /></label>
      <div className="provider-actions"><button type="button" className="secondary" onClick={() => void loadModels()} disabled={!provider || (!key && !canReuse) || loading || saving}>{loading ? 'Chargement…' : 'Lister les modèles'}</button>{canReuse && <button type="button" className="secondary danger" disabled={saving} onClick={() => void removeKey()}>Supprimer la clé</button>}</div>
      <label>Modèle<input aria-label="Modèle du fournisseur" value={model} disabled={saving} onChange={(event) => { dirty.current = true; onDirty(); setModel(event.target.value) }} maxLength={120} required list="provider-models" /></label>
      <datalist id="provider-models">{models.map((item) => <option key={item} value={item} />)}</datalist>
      {message && <p className="muted" role="status">{message}</p>}
      <div className="provider-actions"><button type="submit" disabled={saving || !provider}>{saving ? 'Configuration…' : canReuse ? 'Enregistrer le fournisseur et le modèle' : 'Enregistrer la clé pour cette session'}</button>{settings.configured && <button type="button" className="secondary" disabled={saving} onClick={onSkip}>Garder la configuration actuelle</button>}</div>
    </form>
  </section>
}