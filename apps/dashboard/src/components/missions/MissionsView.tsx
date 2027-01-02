import { useCallback, useEffect, useRef, useState } from 'react'
import { inLocalDateRange } from '../../utils/dates'
import './missions.css'

interface Named { id: string; name: string }
interface Mission {
  id: string
  objective: string
  createdAt?: string
  status: 'draft' | 'queued' | 'running' | 'paused' | 'completed' | 'partial' | 'failed' | 'cancelled'
  consumption: { tokens: number }
  budget: { maxTotalTokens: number }
  tasks: Array<{ key: string; description: string; status: string }>
  result?: string
  error?: string
  files?: Array<{ path: string; size: number }>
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
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('all')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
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
        api<{ agents: Array<{ agentId: string }> }>(`/api/workspaces/${encodeURIComponent(current)}/chart`),
        api<Mission[]>(`/api/workspaces/${encodeURIComponent(current)}/missions`),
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
  const base = `/api/workspaces/${encodeURIComponent(id)}/missions`
  const visible = [...missions].reverse().filter((mission) =>
    (statusFilter === 'all' || mission.status === statusFilter) && mission.objective.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) &&
    inLocalDateRange(mission.createdAt, fromDate, toDate))
  const count = (statuses: Mission['status'][]) => missions.filter((mission) => statuses.includes(mission.status)).length
  const launch = () => void run(async () => {
    const mission = await api<Mission>(base, { objective, coordinatorId: coordinator, budget: { maxTotalTokens: tokens } })
    await api(`${base}/${encodeURIComponent(mission.id)}/start`, {})
    setObjective('')
  })
  const act = (mission: Mission, action: string) => void run(() => api(`${base}/${encodeURIComponent(mission.id)}/${action}`, {}))

  return (
    <section className="missions">
      <h2>Missions</h2>
      {[error, loadError].filter(Boolean).map((message, index) => <p key={index} role="alert">⚠ {message}</p>)}

      <article aria-label="Tableau de bord des missions">
        <h3>Vue d’ensemble</h3>
        <p>En cours : {count(['queued', 'running'])} · En pause : {count(['paused'])} · Terminées : {count(['completed'])} · À vérifier : {count(['partial', 'failed'])} · Approbations : {approvals.length}</p>
        {(count(['paused', 'partial', 'failed']) > 0 || approvals.length > 0) && <p role="status">Des missions ou approbations nécessitent ton attention ci-dessous.</p>}
      </article>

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

      <label>Rechercher une mission<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <label>État des missions<select value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
        <option value="all">Tous les états</option>
        {Object.entries(STATES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      <label>Créées depuis le<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
      <label>Créées jusqu’au<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
      {(fromDate || toDate) && <p>Les anciennes missions sans date de création sont exclues de ce filtre.</p>}
      {!visible.length && <p>Aucune mission ne correspond.</p>}
      {visible.map((mission) => (
        <article key={mission.id}>
          <strong>{mission.objective}</strong><br />
          {mission.createdAt && <><small>Créée le {new Date(mission.createdAt).toLocaleString('fr-CA')}</small><br /></>}
          {STATES[mission.status]} · {mission.consumption.tokens.toLocaleString('fr-CA')} / {mission.budget.maxTotalTokens.toLocaleString('fr-CA')} tokens
          <ul>{mission.tasks.map((task) => <li key={task.key}>{task.description} ({task.status}){' '}
            {['completed', 'partial', 'failed', 'cancelled'].includes(mission.status) && <button type="button" disabled={busy} onClick={() => window.confirm('Relancer cette tâche et celles qui en dépendent ? Ses actions seront refaites.') && act(mission, `tasks/${encodeURIComponent(task.key)}/rerun`)}>Relancer</button>}
          </li>)}</ul>
          {mission.result && <details><summary>Résultat</summary><pre>{mission.result}</pre></details>}
          {mission.error && <p role="status">⚠ {mission.error}</p>}
          {!!mission.files?.length && <div><strong>Livrables</strong><ul>{mission.files.map((file) => <li key={file.path}><a href={`${base}/${encodeURIComponent(mission.id)}/files/download?path=${encodeURIComponent(file.path)}`}>{file.path}</a> ({file.size} octets)</li>)}</ul></div>}
          {mission.status === 'draft' && <button type="button" disabled={busy} onClick={() => act(mission, 'start')}>Démarrer</button>}
          {['queued', 'running'].includes(mission.status) && <button type="button" disabled={busy} onClick={() => act(mission, 'pause')}>Pause</button>}
          {mission.status === 'paused' && <button type="button" disabled={busy} onClick={() => act(mission, 'resume')}>Reprendre</button>}
          {['queued', 'running', 'paused'].includes(mission.status) && <button type="button" disabled={busy} onClick={() => window.confirm('Annuler cette mission ?') && act(mission, 'cancel')}>Annuler</button>}
        </article>
      ))}
    </section>
  )
}