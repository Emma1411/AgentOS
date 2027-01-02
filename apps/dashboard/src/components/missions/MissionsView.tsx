import { useCallback, useEffect, useRef, useState } from 'react'
import './missions.css'

interface Named { id: string; name: string }
interface Mission {
  id: string
  objective: string
  status: 'draft' | 'queued' | 'running' | 'paused' | 'completed' | 'partial' | 'failed' | 'cancelled'
  consumption: { tokens: number }
  budget: { maxTotalTokens: number }
  tasks: Array<{ key: string; description: string; status: string }>
  result?: string
}
interface Approval { id: string; agentId: string; toolName: string; arguments: Record<string, unknown>; expiresAt: string }

const STATES: Record<Mission['status'], string> = {
  draft: 'Brouillon', queued: '⏳ En attente', running: '● En cours', paused: '⏸ En pause',
  completed: '✓ Terminée', partial: '⚠ Partielle', failed: '⚠ Échec', cancelled: 'Annulée',
}

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function MissionsView({ fixedWorkspace }: { fixedWorkspace?: string }) {
  const [workspaces, setWorkspaces] = useState<Named[]>([])
  const [chosenWorkspace, setWorkspaceId] = useState('')
  const workspaceId = fixedWorkspace || chosenWorkspace
  const [agents, setAgents] = useState<Named[]>([])
  const [allAgents, setAllAgents] = useState<Named[]>([])
  const [missions, setMissions] = useState<Mission[]>([])
  const [approvals, setApprovals] = useState<Approval[]>([])
  const [coordinatorId, setCoordinatorId] = useState('')
  const [objective, setObjective] = useState('')
  const [tokens, setTokens] = useState(100000)
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  const id = workspaceId || workspaces[0]?.id || ''

  const load = useCallback(async () => {
    const request = ++generation.current
    try {
      const [spaces, all, pending] = await Promise.all([
        api<Named[]>('/api/workspaces'),
        api<Named[]>('/api/agents'),
        api<{ approvals: Approval[] }>('/api/approvals'),
      ])
      const current = workspaceId || spaces[0]?.id
      const [chart, list] = current ? await Promise.all([
        api<{ agents: Array<{ agentId: string }> }>(`/api/workspaces/${current}/chart`),
        api<Mission[]>(`/api/workspaces/${current}/missions`),
      ]) : [{ agents: [] }, []]
      if (request !== generation.current) return
      setWorkspaces(spaces)
      setAllAgents(all)
      setApprovals(pending.approvals)
      setAgents(all.filter((agent) => chart.agents.some((member) => member.agentId === agent.id)))
      setMissions(list)
      setLoadError('')
    } catch (cause) {
      if (request === generation.current) setLoadError(cause instanceof Error ? cause.message : 'Serveur injoignable.')
    }
  }, [workspaceId])

  useEffect(() => {
    let active = true
    let timer: number
    const requests = generation
    const poll = async () => {
      await load()
      if (active) timer = window.setTimeout(poll, 3000)
    }
    void poll()
    return () => { active = false; requests.current++; window.clearTimeout(timer) }
  }, [load])

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    try { await action() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
    await load()
    setBusy(false)
  }

  const coordinator = agents.some((agent) => agent.id === coordinatorId) ? coordinatorId : agents[0]?.id ?? ''
  const base = `/api/workspaces/${id}/missions`
  const launch = () => void run(async () => {
    const mission = await api<Mission>(base, { objective, coordinatorId: coordinator, budget: { maxTotalTokens: tokens } })
    await api(`${base}/${mission.id}/start`, {})
    setObjective('')
  })
  const act = (mission: Mission, action: string) => void run(() => api(`${base}/${mission.id}/${action}`, {}))

  return (
    <section className="missions">
      <h2>Missions</h2>
      {[error, loadError].filter(Boolean).map((message, index) => <p key={index} role="alert">⚠ {message}</p>)}

      {approvals.length > 0 && <><h3>À approuver ({approvals.length})</h3><p>Demandes de tous les workspaces, pas uniquement du workspace sélectionné.</p></>}
      {approvals.map((approval) => (
        <article key={approval.id}>
          <strong>{allAgents.find((a) => a.id === approval.agentId)?.name ?? 'Agent'}</strong> veut utiliser <code>{approval.toolName}</code>
          <pre>{JSON.stringify(approval.arguments, null, 2)}</pre>
          <small>Expire à {new Date(approval.expiresAt).toLocaleTimeString('fr-CA')}</small><br />
          <button type="button" disabled={busy} onClick={() => void run(() => api(`/api/approvals/${approval.id}/approve`, {}))}>Approuver</button>
          <button type="button" disabled={busy} onClick={() => void run(() => api(`/api/approvals/${approval.id}/reject`, {}))}>Refuser</button>
        </article>
      ))}

      <article>
        {!fixedWorkspace && <label>Workspace
          <select value={id} disabled={busy} onChange={(e) => { generation.current++; setWorkspaceId(e.target.value); setAgents([]); setMissions([]) }}>
            {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>}
        <label>Coordinateur
          <select value={coordinator} disabled={busy} onChange={(e) => setCoordinatorId(e.target.value)}>
            {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
        <label>Objectif<textarea rows={3} maxLength={4000} value={objective} onChange={(e) => setObjective(e.target.value)} /></label>
        <label>Budget en tokens<input type="number" min={1000} value={tokens} onChange={(e) => setTokens(Number(e.target.value))} /></label>
        <button type="button" disabled={busy || !coordinator || !objective.trim() || !Number.isSafeInteger(tokens) || tokens < 1000} onClick={launch}>Lancer la mission</button>
        {!coordinator && <p>Aucun agent dans ce workspace : crée d’abord une équipe avec <a href="#emma">Emma</a>.</p>}
      </article>

      {[...missions].reverse().map((mission) => (
        <article key={mission.id}>
          <strong>{mission.objective}</strong><br />
          {STATES[mission.status]} · {mission.consumption.tokens.toLocaleString('fr-CA')} / {mission.budget.maxTotalTokens.toLocaleString('fr-CA')} tokens
          <ul>{mission.tasks.map((task) => <li key={task.key}>{task.description} ({task.status})</li>)}</ul>
          {mission.result && <details><summary>Résultat</summary><pre>{mission.result}</pre></details>}
          {mission.status === 'draft' && <button type="button" disabled={busy} onClick={() => act(mission, 'start')}>Démarrer</button>}
          {['queued', 'running'].includes(mission.status) && <button type="button" disabled={busy} onClick={() => act(mission, 'pause')}>Pause</button>}
          {mission.status === 'paused' && <button type="button" disabled={busy} onClick={() => act(mission, 'resume')}>Reprendre</button>}
          {['queued', 'running', 'paused'].includes(mission.status) && <button type="button" disabled={busy} onClick={() => window.confirm('Annuler cette mission ?') && act(mission, 'cancel')}>Annuler</button>}
        </article>
      ))}
    </section>
  )
}