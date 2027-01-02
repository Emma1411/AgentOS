import { useCallback, useEffect, useState } from 'react'

interface Scenario { id: string; name: string; input: string }
interface Evaluation { id: string; status: string; configurations: Array<{ type: string; agentId?: string }>; trials: Array<{ output: string; success: boolean; failedChecks: string[] }> }
async function api<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(url, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function AgentScenarios({ workspaceId, agentId }: { workspaceId: string; agentId: string }) {
  const [scenarios, setScenarios] = useState<Scenario[]>([])
  const [evaluations, setEvaluations] = useState<Evaluation[]>([])
  const [scenarioId, setScenario] = useState('')
  const [name, setName] = useState('')
  const [input, setInput] = useState('')
  const [expected, setExpected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const base = `/api/workspaces/${workspaceId}`
  const load = useCallback(async () => {
    const [scenarios, evaluations] = await Promise.all([api<Scenario[]>(`${base}/scenarios`), api<Evaluation[]>(`${base}/evaluations`)])
    setScenarios(scenarios); setEvaluations(evaluations.filter((evaluation) => evaluation.configurations.some((configuration) => configuration.type === 'single' && configuration.agentId === agentId)))
  }, [base, agentId])
  useEffect(() => {
    let active = true
    let timer: number
    const poll = async () => {
      try { await load(); if (active) setError('') } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
      if (active) timer = window.setTimeout(poll, 3000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [load])
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await action(); await load() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
    finally { setBusy(false) }
  }
  const selected = scenarios.some((scenario) => scenario.id === scenarioId) ? scenarioId : scenarios[0]?.id ?? ''
  return <section>
    <h4>Scénarios de test</h4>
    <p>Les outils sont simulés, mais le modèle est réellement appelé et peut entraîner des frais. La vérification recherche le texte attendu dans sa réponse.</p>
    {error && <p role="alert">⚠ {error}</p>}
    <fieldset disabled={busy}>
      <legend>Créer un scénario</legend>
      <label>Nom du scénario<input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} /></label>
      <label>Demande de test<textarea value={input} maxLength={4000} onChange={(event) => setInput(event.target.value)} /></label>
      <label>Texte attendu<input value={expected} maxLength={500} onChange={(event) => setExpected(event.target.value)} /></label>
      <button type="button" disabled={!name.trim() || !input.trim() || !expected.trim()} onClick={() => void act(async () => { await api(`${base}/scenarios`, 'POST', { name, input, checks: { contains: [expected] } }); setName(''); setInput(''); setExpected('') })}>Créer le scénario</button>
      <label>Scénario à tester<select value={selected} onChange={(event) => setScenario(event.target.value)}>{scenarios.map((scenario) => <option value={scenario.id} key={scenario.id}>{scenario.name}</option>)}</select></label>
      <button type="button" disabled={!selected} onClick={() => {
        if (window.confirm('Lancer ce test ? Le fournisseur de modèle peut facturer cet appel.')) void act(() => api(`${base}/evaluations`, 'POST', { scenarioIds: [selected], configurations: [{ name: 'agent', type: 'single', agentId }] }))
      }}>Lancer le scénario</button>
    </fieldset>
    {evaluations.map((evaluation) => <article key={evaluation.id}>
      <strong>Test : {evaluation.status}</strong>
      {evaluation.trials.map((trial, index) => <div key={index}><p>{trial.success ? '✓ Vérification réussie' : `⚠ ${trial.failedChecks.join(', ')}`}</p><pre>{trial.output}</pre></div>)}
    </article>)}
  </section>
}
