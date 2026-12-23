import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'

const HISTORY_LIMIT = 300

type Agent = { id: string; name: string; model: string }
type RuntimeEvent = { id: string; runId: string; agentId: string; type: string; timestamp: string }
type ProviderId = 'openai' | 'deepseek'
type ProviderSettings = { configured: boolean; provider: ProviderId; model: string }
type BudgetLimit = 'turns' | 'tokens' | 'duration' | 'toolCalls' | 'handoffs'
type RunBudget = { maxTotalTokens?: number; maxDurationMs?: number; maxToolCalls?: number; maxHandoffs?: number }
type RunResult = { status: RunStatus; agentId?: string; output?: string; error?: string; limit?: BudgetLimit }
type RunStatus = 'running' | 'paused' | 'completed' | 'failed' | 'stopped' | 'cancelled' | 'unknown'
type Run = { id: string; agentId: string; status: RunStatus }
type Connection = 'connecting' | 'connected' | 'disconnected'
type Action = 'pause' | 'resume' | 'stop'

const statusByEvent: Record<string, RunStatus> = {
  'run.started': 'running', 'run.resumed': 'running', 'run.paused': 'paused',
  'run.completed': 'completed', 'run.failed': 'failed', 'run.stopped': 'stopped', 'run.cancelled': 'cancelled',
}
const statusLabels: Record<RunStatus, string> = {
  running: 'En cours', paused: 'En pause', completed: 'Terminée', failed: 'Échouée',
  stopped: 'Arrêtée', cancelled: 'Annulée', unknown: 'Inconnu',
}
const budgetLimitLabels: Record<BudgetLimit, string> = {
  turns: 'tours', tokens: 'tokens', duration: 'durée', toolCalls: 'appels d’outil', handoffs: 'transferts',
}
const eventLabels: Record<string, string> = {
  'run.started': 'Exécution démarrée', 'agent.started': 'Agent démarré',
  'model.requested': 'Modèle sollicité', 'model.completed': 'Modèle terminé', 'model.retry': 'Nouvel essai du modèle',
  'tool.started': 'Outil démarré', 'tool.completed': 'Outil terminé', 'tool.failed': 'Échec de l’outil',
  'agent.handoff': 'Transfert entre agents', 'run.paused': 'Exécution en pause', 'run.resumed': 'Exécution reprise',
  'run.completed': 'Exécution terminée', 'run.failed': 'Exécution échouée',
  'run.stopped': 'Exécution arrêtée', 'run.cancelled': 'Exécution annulée',
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseEvent(data: string): RuntimeEvent | null {
  try {
    const value: unknown = JSON.parse(data)
    if (isRecord(value) && ['id', 'runId', 'agentId', 'type', 'timestamp'].every((key) => typeof value[key] === 'string' && value[key] !== '')) {
      return { id: value.id as string, runId: value.runId as string, agentId: value.agentId as string, type: value.type as string, timestamp: value.timestamp as string }
    }
  } catch { /* Invalid events are ignored rather than displayed. */ }
  return null
}

async function request(path: string, options?: RequestInit): Promise<unknown> {
  const response = await fetch(path, options)
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json() as Promise<unknown>
}

function errorMessage(error: unknown): string {
  return error instanceof Error && /^HTTP \d{3}$/.test(error.message) ? error.message : 'réseau ou réponse invalide'
}

function parseAgent(value: unknown): Agent {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.name !== 'string' || typeof value.model !== 'string') {
    throw new Error('Invalid agent')
  }
  return { id: value.id, name: value.name, model: value.model }
}

function post(body?: unknown): RequestInit {
  return { method: 'POST', ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }
}

export default function App() {
  const [agents, setAgents] = useState<Agent[]>([])
  const [agentsLoading, setAgentsLoading] = useState(true)
  const [agentsAvailable, setAgentsAvailable] = useState(false)
  const [health, setHealth] = useState('Vérification de l’API…')
  const [connection, setConnection] = useState<Connection>('connecting')
  const [events, setEvents] = useState<RuntimeEvent[]>([])
  const [streamWarning, setStreamWarning] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [name, setName] = useState('')
  const [instructions, setInstructions] = useState('')
  const [model, setModel] = useState('')
  const [agentId, setAgentId] = useState('')
  const [prompt, setPrompt] = useState('')
  const [maxTurns, setMaxTurns] = useState('8')
  const [budgetInputs, setBudgetInputs] = useState({ maxTotalTokens: '', maxDurationMs: '', maxToolCalls: '', maxHandoffs: '' })
  const [creating, setCreating] = useState(false)
  const [launching, setLaunching] = useState(false)
  const [pendingRuns, setPendingRuns] = useState<Record<string, boolean>>({})
  const [providerSettings, setProviderSettings] = useState<ProviderSettings>({ configured: false, provider: 'openai', model: 'gpt-4o' })
  const [apiKey, setApiKey] = useState('')
  const [savingProvider, setSavingProvider] = useState(false)
  const [showProviderSetup, setShowProviderSetup] = useState(true)
  const [runResults, setRunResults] = useState<Record<string, RunResult>>({})

  useEffect(() => {
    const controller = new AbortController()
    void request('/api/health', { signal: controller.signal }).then((value) => {
      if (!isRecord(value) || value.status !== 'ok') throw new Error('Invalid health')
      setHealth('API disponible')
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setHealth(`API indisponible : ${errorMessage(cause)}`)
    })
    void request('/api/agents', { signal: controller.signal }).then((value) => {
      if (!Array.isArray(value)) throw new Error('Invalid agents')
      setAgents(value.map(parseAgent))
      setAgentsAvailable(true)
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setError(`Chargement des agents impossible : ${errorMessage(cause)}.`)
    }).finally(() => { if (!controller.signal.aborted) setAgentsLoading(false) })
    void request('/api/config/model-provider', { signal: controller.signal }).then((value) => {
      if (!isRecord(value) || typeof value.configured !== 'boolean' || (value.provider !== 'openai' && value.provider !== 'deepseek') || typeof value.model !== 'string') return
      setProviderSettings({ configured: value.configured, provider: value.provider, model: value.model })
      setModel(value.model)
      if (value.configured) setShowProviderSetup(false)
    }).catch(() => { /* Keep local defaults and let the user configure later. */ })

    let source: EventSource | undefined
    try {
      source = new EventSource('/api/events/stream')
      source.onopen = () => setConnection('connected')
      source.onerror = () => setConnection('disconnected')
      source.addEventListener('runtime', (message: MessageEvent<string>) => {
        const event = parseEvent(message.data)
        if (!event) { setStreamWarning(true); return }
        setEvents((current) => current.some((item) => item.id === event.id) ? current : [...current, event].slice(-HISTORY_LIMIT))
      })
    } catch {
      setConnection('disconnected')
    }
    return () => { controller.abort(); source?.close() }
  }, [])

  async function saveProvider(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if ((!apiKey.trim() && !providerSettings.configured) || savingProvider) return
    setSavingProvider(true); setError(''); setNotice('')
    try {
      const value = await request('/api/config/model-provider', post({ ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), provider: providerSettings.provider, model: providerSettings.model.trim() }))
      if (!isRecord(value) || value.configured !== true) throw new Error('Invalid provider configuration')
      setProviderSettings((current) => ({ ...current, configured: true }))
      setApiKey('')
      setModel(providerSettings.model)
      const refreshedAgents = await request('/api/agents')
      if (Array.isArray(refreshedAgents)) setAgents(refreshedAgents.map(parseAgent))
      setShowProviderSetup(false)
      setNotice('Fournisseur configuré en mémoire pour cette session.')
    } catch (cause) { setError(`Configuration du fournisseur impossible : ${errorMessage(cause)}.`) }
    finally { setSavingProvider(false) }
  }

  async function pollRun(runId: string, runAgentId: string) {
    for (let attempt = 0; attempt < 60; attempt += 1) {
      try {
        const value = await request(`/api/runs/${encodeURIComponent(runId)}`)
        if (isRecord(value) && typeof value.status === 'string') {
          if (['completed', 'failed', 'stopped'].includes(value.status)) {
            setRunResults((current) => ({ ...current, [runId]: {
              status: value.status as RunStatus,
              agentId: runAgentId,
              ...(typeof value.output === 'string' ? { output: value.output } : {}),
              ...(typeof value.error === 'string' ? { error: value.error } : {}),
              ...(value.limit === 'turns' || value.limit === 'tokens' || value.limit === 'duration' || value.limit === 'toolCalls' || value.limit === 'handoffs' ? { limit: value.limit } : {}),
            } }))
            return
          }
        }
      } catch { return }
      await new Promise((resolve) => setTimeout(resolve, 750))
    }
  }

  const runs = useMemo(() => {
    const found = new Map<string, Run>()
    for (const event of events) {
      const previous = found.get(event.runId)
      const observedStatus = Object.hasOwn(statusByEvent, event.type) ? statusByEvent[event.type] : undefined
      found.set(event.runId, { id: event.runId, agentId: event.agentId, status: observedStatus ?? previous?.status ?? 'unknown' })
    }
    for (const [runId, result] of Object.entries(runResults)) {
      const previous = found.get(runId)
      found.set(runId, {
        id: runId,
        agentId: result.agentId ?? previous?.agentId ?? '',
        status: ['completed', 'failed', 'stopped', 'cancelled'].includes(result.status)
          ? result.status
          : previous?.status ?? result.status,
      })
    }
    return [...found.values()].reverse()
  }, [events, runResults])

  async function createAgent(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!name.trim() || !instructions.trim() || creating) return
    setCreating(true); setError(''); setNotice('')
    try {
      const agent = parseAgent(await request('/api/agents', post({ name: name.trim(), instructions: instructions.trim(), ...(model.trim() ? { model: model.trim() } : {}) })))
      setAgents((current) => [...current.filter((item) => item.id !== agent.id), agent])
      setAgentId(agent.id); setName(''); setInstructions(''); setModel('')
      setNotice('Agent créé en mémoire.')
    } catch (cause) { setError(`Création de l’agent impossible : ${errorMessage(cause)}.`) }
    finally { setCreating(false) }
  }

  async function launch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!agentId || !prompt.trim() || launching) return
    setLaunching(true); setError(''); setNotice('')
    try {
      const budget: RunBudget = {
        ...(budgetInputs.maxTotalTokens ? { maxTotalTokens: Number(budgetInputs.maxTotalTokens) } : {}),
        ...(budgetInputs.maxDurationMs ? { maxDurationMs: Number(budgetInputs.maxDurationMs) } : {}),
        ...(budgetInputs.maxToolCalls ? { maxToolCalls: Number(budgetInputs.maxToolCalls) } : {}),
        ...(budgetInputs.maxHandoffs ? { maxHandoffs: Number(budgetInputs.maxHandoffs) } : {}),
      }
      const value = await request('/api/runs', post({ agentId, prompt: prompt.trim(), maxTurns: Number(maxTurns), ...(Object.keys(budget).length ? { budget } : {}) }))
      if (!isRecord(value) || typeof value.runId !== 'string') throw new Error('Invalid run')
      setPrompt('')
      setNotice('Exécution demandée. Son état est déduit des événements reçus.')
      setRunResults((current) => ({ ...current, [value.runId as string]: { status: 'running', agentId } }))
      void pollRun(value.runId, agentId)
    } catch (cause) { setError(`Lancement impossible : ${errorMessage(cause)}.`) }
    finally { setLaunching(false) }
  }

  async function control(runId: string, action: Action) {
    if (pendingRuns[runId]) return
    setPendingRuns((current) => ({ ...current, [runId]: true })); setError(''); setNotice('')
    try {
      await request(`/api/runs/${encodeURIComponent(runId)}/${action}`, post())
      setNotice('Action acceptée. L’état affiché dépend des événements reçus.')
    } catch (cause) { setError(`Action sur l’exécution impossible : ${errorMessage(cause)}.`) }
    finally { setPendingRuns((current) => { const next = { ...current }; delete next[runId]; return next }) }
  }

  const connectionText = { connecting: 'Connexion au flux…', connected: 'Flux connecté', disconnected: 'Flux déconnecté · reconnexion automatique si disponible' }[connection]
  return (
    <main className="dashboard-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="Agent IA, accueil"><span className="brand-mark" aria-hidden="true">A</span><span>agent<span className="brand-accent">.ia</span></span></a>
        <span className={`environment ${connection}`} role="status"><span className="status-dot" />{connectionText}</span>
      </header>
      <section className="intro" aria-labelledby="page-title">
        <p className="eyebrow">SUPERVISION LOCALE</p>
        <h1 id="page-title">Vue d’ensemble</h1>
        <p className="intro-copy">Suivez vos agents et les événements reçus pendant cette session.</p>
        <p className="api-health">{health}</p>
      </section>
      <aside className="safety-note">Les agents disparaissent au redémarrage ; les exécutions et événements sont enregistrés en clair localement. Serveur local sans authentification : ne pas exposer et ne pas utiliser en production.</aside>
      {error && <p className="alert error" role="alert">{error}</p>}
      {notice && <p className="alert success" role="status">{notice}</p>}
      {streamWarning && <p className="alert error" role="alert">Un événement invalide du flux a été ignoré.</p>}
      {showProviderSetup && <section className="activity-card provider-setup" aria-labelledby="provider-title">
        <div className="activity-heading"><div><p className="eyebrow">FOURNISSEUR IA</p><h2 id="provider-title">Configuration de la clé et du modèle</h2></div><button type="button" className="secondary" onClick={() => setShowProviderSetup(false)}>Ignorer pour l’instant</button></div>
        <p className="muted">La clé est envoyée uniquement au serveur local, gardée en mémoire et oubliée au redémarrage. Ne la partagez pas et n’exposez pas ce serveur sur Internet.</p>
        <form onSubmit={saveProvider} className="form-stack">
          <label>Fournisseur<select aria-label="Fournisseur IA" value={providerSettings.provider} onChange={(event) => {
            const provider = event.target.value as ProviderId
            const model = provider === 'deepseek' ? 'deepseek-flash' : 'gpt-4o'
            setProviderSettings((current) => ({ ...current, provider, model }))
            setModel(model)
          }}><option value="openai">OpenAI</option><option value="deepseek">DeepSeek</option></select></label>
          <label>Modèle<input aria-label="Modèle du fournisseur" value={providerSettings.model} onChange={(event) => setProviderSettings((current) => ({ ...current, model: event.target.value }))} maxLength={120} required /></label>
          <label>Clé API {providerSettings.configured && <span className="optional">(laisser vide pour garder la clé en mémoire)</span>}<input aria-label="Clé API" type="password" autoComplete="new-password" value={apiKey} onChange={(event) => setApiKey(event.target.value)} maxLength={4096} required={!providerSettings.configured} /></label>
          <div className="provider-actions"><button type="submit" disabled={savingProvider}>{savingProvider ? 'Configuration…' : providerSettings.configured ? 'Enregistrer le fournisseur et le modèle' : 'Enregistrer la clé pour cette session'}</button>{providerSettings.configured && <button type="button" className="secondary" onClick={() => setShowProviderSetup(false)}>Garder la configuration actuelle</button>}</div>
        </form>
      </section>}
      {!showProviderSetup && <p className="provider-status" role="status">{providerSettings.configured ? `Fournisseur : ${providerSettings.provider} · modèle : ${providerSettings.model} · clé en mémoire` : 'Fournisseur non configuré. Vous pouvez créer un agent, mais les exécutions nécessitent une clé.'} <button type="button" className="text-button" onClick={() => setShowProviderSetup(true)}>Configurer</button></p>}
      <section className="metrics" aria-label="Indicateurs clés">
        <article className="metric-card"><p className="metric-label">Agents connus</p><p className="metric-value">{agentsLoading ? '…' : agentsAvailable ? agents.length : '—'}</p><p className="metric-note">Liste chargée depuis l’API</p></article>
        <article className="metric-card"><p className="metric-label">Exécutions observées</p><p className="metric-value">{runs.length}</p><p className="metric-note">Dans l’historique conservé</p></article>
        <article className="metric-card"><p className="metric-label">Événements conservés</p><p className="metric-value">{events.length}</p><p className="metric-note">Maximum {HISTORY_LIMIT} · replay dédupliqué</p></article>
      </section>
      <div className="workspace-grid">
        <section className="activity-card" aria-labelledby="agents-title">
          <div className="activity-heading"><div><p className="eyebrow">CONFIGURATION</p><h2 id="agents-title">Agents</h2></div></div>
          {agentsLoading ? <p className="muted">Chargement…</p> : !agentsAvailable ? <p className="muted">Liste des agents indisponible.</p> : agents.length === 0 ? <p className="muted">Aucun agent chargé.</p> : <ul className="agent-list">{agents.map((agent) => <li key={agent.id}><strong>{agent.name}</strong><span>{agent.model}</span></li>)}</ul>}
          <form onSubmit={createAgent} className="form-stack">
            <h3>Créer un agent</h3>
            <label>Nom<input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required /></label>
            <label>Instructions<textarea value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={8000} required rows={3} /></label>
            <label>Modèle <span className="optional">(facultatif)</span><input value={model} onChange={(e) => setModel(e.target.value)} maxLength={120} placeholder="Modèle par défaut du serveur" /></label>
            <button type="submit" disabled={creating || agentsLoading}>Créer l’agent</button>
          </form>
        </section>
        <section className="activity-card" aria-labelledby="launch-title">
          <div className="activity-heading"><div><p className="eyebrow">EXÉCUTION</p><h2 id="launch-title">Lancer une exécution</h2></div></div>
          <form onSubmit={launch} className="form-stack">
            <label>Agent<select value={agentId} onChange={(e) => setAgentId(e.target.value)} required><option value="">Sélectionner un agent</option>{agents.map((agent) => <option value={agent.id} key={agent.id}>{agent.name}</option>)}</select></label>
            <label>Prompt<textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={8000} required rows={5} /></label>
            <label>Tours maximum<input aria-label="Tours maximum" type="number" min="1" max="12" step="1" value={maxTurns} onChange={(event) => setMaxTurns(event.target.value)} required /></label>
            <fieldset className="budget-fields"><legend>Limites facultatives du run</legend>
              <label>Tokens totaux<input aria-label="Tokens maximum" type="number" min="1" step="1" value={budgetInputs.maxTotalTokens} onChange={(event) => setBudgetInputs((current) => ({ ...current, maxTotalTokens: event.target.value }))} placeholder="Sans limite" /></label>
              <label>Durée (ms)<input aria-label="Durée maximum en ms" type="number" min="1" step="1" value={budgetInputs.maxDurationMs} onChange={(event) => setBudgetInputs((current) => ({ ...current, maxDurationMs: event.target.value }))} placeholder="Sans limite" /></label>
              <label>Appels d’outil<input aria-label="Appels d’outil maximum" type="number" min="0" step="1" value={budgetInputs.maxToolCalls} onChange={(event) => setBudgetInputs((current) => ({ ...current, maxToolCalls: event.target.value }))} placeholder="Sans limite" /></label>
              <label>Transferts<input aria-label="Transferts maximum" type="number" min="0" step="1" value={budgetInputs.maxHandoffs} onChange={(event) => setBudgetInputs((current) => ({ ...current, maxHandoffs: event.target.value }))} placeholder="Sans limite" /></label>
            </fieldset>
            <button type="submit" disabled={launching || !agents.length}>Lancer</button>
          </form>
          <p className="muted">Les prompts ne sont pas conservés. Le résultat final est affiché localement pour cette session.</p>
        </section>
      </div>
      <section className="activity-card" aria-labelledby="runs-title">
        <div className="activity-heading"><div><p className="eyebrow">SUIVI</p><h2 id="runs-title">Exécutions observées</h2></div><span className="soon-badge">Depuis le flux</span></div>
        <p className="muted">États déduits des événements conservés, éventuellement incomplets ou périmés en cas de déconnexion. Les actions peuvent être refusées si l’état a changé.</p>
        {runs.length === 0 ? <p className="empty-state">Aucune exécution dans l’historique reçu.</p> : <ul className="run-list">{runs.map((run) => <li key={run.id} className="run-row">
          <div><strong>Exécution {run.id}</strong><p className="muted">Agent observé : {agents.find((agent) => agent.id === run.agentId)?.name ?? run.agentId} · <span className="run-status">{statusLabels[run.status]}</span></p>{runResults[run.id]?.limit && <p className="run-error" role="status">Limite atteinte : {budgetLimitLabels[runResults[run.id].limit!]}</p>}{runResults[run.id]?.output && <pre className="run-output" aria-label={`Résultat de ${run.id}`}>{runResults[run.id].output}</pre>}{runResults[run.id]?.error && <p className="run-error" role="status">{runResults[run.id].error}</p>}</div>
          <div className="actions">{run.status === 'running' && <button className="secondary" disabled={pendingRuns[run.id]} onClick={() => void control(run.id, 'pause')}>Pause</button>}{run.status === 'paused' && <button className="secondary" disabled={pendingRuns[run.id]} onClick={() => void control(run.id, 'resume')}>Reprendre</button>}{(run.status === 'running' || run.status === 'paused') && <button className="secondary danger" disabled={pendingRuns[run.id]} onClick={() => void control(run.id, 'stop')}>Arrêter</button>}</div>
        </li>)}</ul>}
      </section>
      <section className="activity-card" aria-labelledby="activity-title">
        <div className="activity-heading"><div><p className="eyebrow">OBSERVABILITÉ</p><h2 id="activity-title">Activité récente</h2></div><span className="soon-badge">{events.length} / {HISTORY_LIMIT}</span></div>
        {events.length === 0 ? <p className="empty-state">Aucun événement reçu.</p> : <ol className="event-list">{[...events].reverse().map((event) => <li key={event.id}><div><strong>{Object.hasOwn(eventLabels, event.type) ? eventLabels[event.type] : 'Événement non reconnu'}</strong><span>Exécution {event.runId}</span></div><time>{event.timestamp}</time></li>)}</ol>}
      </section>
      <footer className="footer">Projet open source · Supervision locale et éphémère</footer>
    </main>
  )
}
