import { useCallback, useEffect, useState } from 'react'

type Kind = 'organization' | 'department' | 'team'
interface Unit { id: string; name: string; kind: Kind; parentId: string | null; leadAgentId: string | null }
interface Profile { agentId: string; teamId: string | null; role: string; specialty: string; personality: string }
interface Chart { units: Unit[]; agents: Profile[] }
interface Named { id: string; name: string }

async function api<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(url, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function OrganizationView({ workspaceId, onChanged }: { workspaceId: string; onChanged: () => void }) {
  const [chart, setChart] = useState<Chart>()
  const [agents, setAgents] = useState<Named[]>([])
  const [kind, setKind] = useState<Kind>('organization')
  const [parentId, setParent] = useState('')
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const base = `/api/workspaces/${workspaceId}`
  const load = useCallback(async () => {
    const [next, all] = await Promise.all([api<Chart>(`${base}/chart`), api<Named[]>('/api/agents')])
    setChart(next); setAgents(all)
  }, [base])
  useEffect(() => { let active = true; void load().catch((cause: Error) => { if (active) setError(cause.message) }); return () => { active = false } }, [load])
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await action(); await load(); onChanged() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
    finally { setBusy(false) }
  }
  const parents = chart?.units.filter((unit) => unit.kind === (kind === 'department' ? 'organization' : 'department')) ?? []
  const parent = parents.some((unit) => unit.id === parentId) ? parentId : parents[0]?.id ?? ''
  const teams = chart?.units.filter((unit) => unit.kind === 'team') ?? []
  const children = (parentId: string | null) => chart?.units.filter((unit) => unit.parentId === parentId) ?? []
  const label = (id: string) => agents.find((agent) => agent.id === id)?.name ?? id
  const tree = (parentId: string | null): React.ReactNode => <ul>{children(parentId).map((unit) => <li key={unit.id}>
    <strong>{unit.name}</strong> ({unit.kind === 'organization' ? 'Organisation' : unit.kind === 'department' ? 'Département' : 'Équipe'})
    {unit.kind === 'team' && <ul>{chart?.agents.filter((profile) => profile.teamId === unit.id).map((profile) => <li key={profile.agentId}>{label(profile.agentId)} — {profile.role}{unit.leadAgentId === profile.agentId ? ' · Responsable' : ''}</li>)}</ul>}
    {children(unit.id).length > 0 && tree(unit.id)}
  </li>)}</ul>
  return <section>
    <h3>Organisation</h3>
    {error && <p role="alert">⚠ {error}</p>}
    {!chart ? <p>Chargement…</p> : <>
      {chart.units.length ? tree(null) : <p>Aucune organisation créée.</p>}
      {chart.agents.filter((profile) => !profile.teamId).map((profile) => <p key={profile.agentId}>{label(profile.agentId)} — sans équipe</p>)}
      <fieldset disabled={busy}>
        <legend>Ajouter une unité</legend>
        <label>Type<select value={kind} onChange={(event) => { setKind(event.target.value as Kind); setParent('') }}><option value="organization">Organisation</option><option value="department">Département</option><option value="team">Équipe</option></select></label>
        {kind !== 'organization' && <label>Parent<select value={parent} onChange={(event) => setParent(event.target.value)}><option value="">Choisir</option>{parents.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}</option>)}</select></label>}
        <label>Nom de l’unité<input maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <button type="button" disabled={!name.trim() || (kind !== 'organization' && !parent)} onClick={() => void act(async () => { await api(`${base}/units`, 'POST', { kind, name, ...(kind !== 'organization' ? { parentId: parent } : {}) }); setName('') })}>Ajouter</button>
      </fieldset>
      <h4>Affectations</h4>
      {chart.agents.map((profile) => <label key={profile.agentId}>{label(profile.agentId)} — équipe
        <select value={profile.teamId ?? ''} disabled={busy} onChange={(event) => void act(() => api(`${base}/agents/${profile.agentId}`, 'PUT', { role: profile.role, specialty: profile.specialty, personality: profile.personality, teamId: event.target.value || null }))}>
          <option value="">Sans équipe</option>{teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </label>)}
    </>}
  </section>
}
