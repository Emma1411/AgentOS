import { useCallback, useEffect, useState } from 'react'

type Version = { id: string; number: number; instructions: string; status: 'active' | 'archived' | 'proposed'; wasActive: boolean; usedScenarioIds: string[]; test?: { evaluationId: string; baselineId: string } }
type Scenario = { id: string; name: string; input: string }
type Evaluation = { id: string; status: string; configurations: Array<{ agentId?: string; type: string; name: string; model?: string; instructions?: string }>; trials: Array<{ configuration: string; success: boolean }> }
type Report = { status: string; summary: Array<{ name: string; successRate: number; trials: number; avgTokens: number }> }
async function api<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(url, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function AgentEvolution({ workspaceId, agentId, onChanged }: { workspaceId: string; agentId: string; onChanged: () => Promise<void> }) {
  const [versions, setVersions] = useState<Version[]>([])
  const [scenarios, setScenarios] = useState<Scenario[]>([])
  const [evaluations, setEvaluations] = useState<Evaluation[]>([])
  const [reports, setReports] = useState<Record<string, Report>>({})
  const [scenarioId, setScenario] = useState('')
  const [evaluationId, setEvaluation] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const base = `/api/workspaces/${workspaceId}`
  const path = `${base}/agents/${agentId}/versions`
  const load = useCallback(async () => {
    const [versions, scenarios, evaluations] = await Promise.all([api<Version[]>(path), api<Scenario[]>(`${base}/scenarios`), api<Evaluation[]>(`${base}/evaluations`)])
    const testIds = [...new Set(versions.flatMap((version) => version.test ? [version.test.evaluationId] : []))]
    const results = await Promise.all(testIds.map(async (id) => [id, await api<Report>(`${base}/evaluations/${id}`)] as const))
    setVersions(versions); setScenarios(scenarios); setEvaluations(evaluations); setReports(Object.fromEntries(results))
  }, [base, path])
  useEffect(() => {
    let active = true
    let timer: number
    const poll = async () => {
      try { await load(); if (active) setError('') } catch (cause) { if (active) setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
      if (active) timer = window.setTimeout(poll, 5000)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [load])
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await action(); await load() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
    finally { setBusy(false) }
  }
  const eligible = evaluations.filter((evaluation) => evaluation.status === 'completed' && evaluation.configurations.some((configuration) => configuration.type === 'single' && configuration.agentId === agentId && !configuration.model && !configuration.instructions && evaluation.trials.some((trial) => trial.configuration === configuration.name && !trial.success)))
  const evaluation = eligible.some((item) => item.id === evaluationId) ? evaluationId : eligible[0]?.id ?? ''
  const activeVersion = versions.find((version) => version.status === 'active')
  return <section>
    <h4>Comparer les versions</h4>
    <p>Les propositions et comparaisons utilisent le fournisseur de modèle et peuvent entraîner des frais. Les outils sont simulés.</p>
    {error && <p role="alert">⚠ {error}</p>}
    <label>Évaluation comportant un échec<select value={evaluation} disabled={busy} onChange={(event) => setEvaluation(event.target.value)}>{eligible.map((item) => <option key={item.id} value={item.id}>{item.id}</option>)}</select></label>
    {!eligible.length && <p>Effectue d’abord un scénario qui échoue pour proposer de nouvelles instructions.</p>}
    <button type="button" disabled={busy || !evaluation} onClick={() => { if (window.confirm('Demander une proposition au modèle ? Cet appel peut être facturé.')) void act(() => api(`${path}/propose`, 'POST', { evaluationId: evaluation })) }}>Proposer une version</button>
    {versions.map((version) => {
      const available = scenarios.filter((scenario) => !version.usedScenarioIds.includes(scenario.id) && !scenarios.some((used) => version.usedScenarioIds.includes(used.id) && used.input === scenario.input))
      const chosen = available.some((scenario) => scenario.id === scenarioId) ? scenarioId : available[0]?.id ?? ''
      const report = version.test && reports[version.test.evaluationId]
      return <article key={version.id}>
        <strong>Version {version.number} — {version.status === 'active' ? 'active' : version.status === 'proposed' ? 'proposée' : 'archivée'}</strong>
        <details><summary>Instructions</summary><pre>{version.instructions}</pre></details>
        {version.status === 'proposed' && <>
          {activeVersion && <details><summary>Instructions actives pour comparaison</summary><pre>{activeVersion.instructions}</pre></details>}
          <label>Scénario indépendant<select value={chosen} disabled={busy} onChange={(event) => setScenario(event.target.value)}>{available.map((scenario) => <option key={scenario.id} value={scenario.id}>{scenario.name}</option>)}</select></label>
          {!available.length && <p>Crée un scénario distinct de ceux utilisés pour la proposition.</p>}
          <button type="button" disabled={busy || !chosen} onClick={() => { if (window.confirm('Comparer les deux versions ? Deux appels au modèle au minimum peuvent être facturés.')) void act(() => api(`${path}/${version.id}/test`, 'POST', { scenarioIds: [chosen] })) }}>Comparer sur ce scénario</button>
          {report && <><p>Comparaison : {report.status}</p><ul>{report.summary.map((item) => <li key={item.name}>{item.name === 'active' ? 'Version active' : 'Version proposée'} : {Math.round(item.successRate * 100)} % de réussite · {item.trials} essai(s) · {Math.round(item.avgTokens)} tokens en moyenne</li>)}</ul></>}
          <button type="button" disabled={busy || report?.status !== 'completed' || version.test?.baselineId !== activeVersion?.id} onClick={() => { if (window.confirm('Activer ces instructions pour cet agent ?')) void act(async () => { await api(`${path}/${version.id}/activate`, 'POST', {}); await onChanged() }) }}>Activer la version</button>
        </>}
        {version.status === 'archived' && version.wasActive && <button type="button" disabled={busy} onClick={() => { if (window.confirm('Restaurer ces anciennes instructions ?')) void act(async () => { await api(`${path}/${version.id}/rollback`, 'POST', {}); await onChanged() }) }}>Restaurer cette version</button>}
      </article>
    })}
  </section>
}
