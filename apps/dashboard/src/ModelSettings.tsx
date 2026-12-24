import { useEffect, useRef, useState, type FormEvent } from 'react'

export type ProviderId = 'openai' | 'deepseek'
export type ProviderSettings = { configured: boolean; provider: ProviderId; model: string }

function providerForModel(model: string): ProviderId {
  return /^deepseek(?:-|$)/i.test(model.trim()) ? 'deepseek' : 'openai'
}

type Props = {
  settings: ProviderSettings
  onSkip: () => void
  onDirty: () => void
  onSaving: () => void
  onSaved: (settings: ProviderSettings) => void
}

export default function ModelSettings({ settings, onSkip, onDirty, onSaving, onSaved }: Props) {
  const [model, setModel] = useState(settings.configured ? settings.model : '')
  const [key, setKey] = useState('')
  const [availableKeys, setAvailableKeys] = useState<Partial<Record<ProviderId, boolean>>>({ [settings.provider]: settings.configured })
  const provider = providerForModel(model)
  const canReuse = availableKeys[provider] === true
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const dirty = useRef(false)

  useEffect(() => {
    if (!dirty.current && settings.configured) {
      setModel(settings.model)
      setAvailableKeys((current) => ({ ...current, [settings.provider]: true }))
    }
  }, [settings])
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
    }).catch(() => { })
    return () => controller.abort()
  }, [])

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!model.trim() || (!key && !canReuse) || saving) return
    setSaving(true)
    onSaving()
    try {
      const response = await fetch('/api/config/model-provider', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: model.trim(), ...(key ? { apiKey: key } : {}) }),
      })
      if (!response.ok) throw new Error('Unavailable')
      const value: unknown = await response.json()
      if (!value || typeof value !== 'object' || !('configured' in value) || value.configured !== true) throw new Error('Invalid')
      setKey('')
      setAvailableKeys((current) => ({ ...current, [provider]: true }))
      onSaved({ configured: true, provider, model: model.trim() })
    } catch {
      setMessage('Configuration impossible. Vérifiez le modèle et la clé, puis réessayez.')
    } finally { setSaving(false) }
  }

  async function removeKey() {
    if (saving) return
    setSaving(true); setMessage('')
    try {
      const response = await fetch(`/api/config/model-provider?provider=${encodeURIComponent(provider)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('Unavailable')
      setAvailableKeys((current) => ({ ...current, [provider]: false }))
      setKey('')
      setMessage('Clé supprimée du coffre.')
      if (settings.provider === provider) onSaved({ ...settings, configured: false })
    } catch { setMessage('Suppression impossible. Vérifiez le coffre système et les exécutions actives.') }
    finally { setSaving(false) }
  }

  return <section className="activity-card provider-setup" aria-labelledby="provider-title">
    <div className="activity-heading"><div><p className="eyebrow">FOURNISSEUR IA</p><h2 id="provider-title">Configuration de la clé et du modèle</h2></div><button type="button" className="secondary" disabled={saving} onClick={onSkip}>Ignorer pour l’instant</button></div>
    <p className="muted">La clé est envoyée au serveur local et conservée dans le coffre de votre système. Ne l’exposez pas sur Internet.</p>
    <p className="provider-warning">Aucun choix de fournisseur nécessaire : les modèles « deepseek-* » utilisent DeepSeek ; les autres utilisent l’API OpenAI compatible.</p>
    <form onSubmit={save} className="form-stack">
      <label>Clé API {canReuse && <span className="optional">(laisser vide pour garder la clé enregistrée)</span>}<input aria-label="Clé API" type="password" autoComplete="new-password" value={key} disabled={saving} onChange={(event) => { dirty.current = true; onDirty(); setKey(event.target.value) }} maxLength={4096} required={!canReuse} /></label>
      {canReuse && <div className="provider-actions"><button type="button" className="secondary danger" disabled={saving} onClick={() => void removeKey()}>Supprimer la clé</button></div>}
      <label>Modèle<input aria-label="Modèle" value={model} disabled={saving} onChange={(event) => { dirty.current = true; onDirty(); setModel(event.target.value) }} maxLength={120} required /></label>
      {message && <p className="muted" role="status">{message}</p>}
      <div className="provider-actions"><button type="submit" disabled={saving}>{saving ? 'Configuration…' : 'Enregistrer la clé et le modèle'}</button>{settings.configured && <button type="button" className="secondary" disabled={saving} onClick={onSkip}>Garder la configuration actuelle</button>}</div>
    </form>
  </section>
}