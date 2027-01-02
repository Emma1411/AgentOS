import { useCallback, useEffect, useState } from 'react'
import LibraryView from '../library/LibraryView'
import TeamSkills from '../emma/TeamSkills'
import AgentScenarios from './AgentScenarios'
import AgentEvolution from './AgentEvolution'
import AgentActions from './AgentActions'
import './panel.css'

interface Agent { name: string; instructions: string; model: string }
interface Profile { role: string; teamId: string | null; specialty: string; personality: string }
interface Skill { id: string; name: string }
type Decision = 'allow' | 'approval_required' | 'deny'

class ApiError extends Error {
  constructor(message: string, public status: number) { super(message) }
}

async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (!response.ok) throw new ApiError(data.error ?? 'Requête impossible.', response.status)
  return data as T
}

export default function AgentPanel({ agentId, workspaceId, onClose }: { agentId: string; workspaceId: string; onClose: () => void }) {
  const [agent, setAgent] = useState<Agent>()
  const [profile, setProfile] = useState<Profile>()
  const [skills, setSkills] = useState<Skill[]>([])
  const [owned, setOwned] = useState<string[]>([])
  const [catalog, setCatalog] = useState<string[]>([])
  const [tools, setTools] = useState<Array<{ toolName: string; decision: Decision }>>([])
  const [deleted, setDeleted] = useState(false)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const [library, setLibrary] = useState(false)
  const [scenarios, setScenarios] = useState(false)
  const [evolution, setEvolution] = useState(false)
  const base = `/api/agents/${agentId}`
  const profilePath = `/api/workspaces/${workspaceId}/agents/${agentId}`

  const load = useCallback(async () => {
    const [info, all, mine, available, permissions, currentProfile] = await Promise.all([
      api<Agent>(base), api<Skill[]>('/api/templates?kind=skill'), api<{ skills: string[] }>(`${base}/skills`),
      api<Array<{ name: string }>>('/api/tools'), api<{ tools: Array<{ toolName: string; decision: Decision }> }>(`${base}/permissions`),
      api<Profile>(profilePath).catch((error: unknown) => { if (error instanceof ApiError && error.status === 404) return undefined; throw error }),
    ])
    setAgent(info)
    setSkills(all)
    setOwned(mine.skills)
    setCatalog(available.map((tool) => tool.name))
    setTools(permissions.tools)
    setProfile(currentProfile)
  }, [base, profilePath])

  useEffect(() => { void load().catch((cause: unknown) => setStatus(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`)) }, [load])

  const save = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setStatus('Enregistrement…')
    try { await action(); setStatus('✓ Enregistré') }
    catch (cause) { setStatus(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`) }
    finally { setBusy(false) }
  }

  const field = (name: keyof Agent, value: string) => {
    if (!agent || !value.trim() || value === agent[name]) return
    void save(async () => setAgent(await api<Agent>(base, 'PATCH', { [name]: value })))
  }
  const setRole = (role: string) => {
    if (!profile || !role.trim() || role === profile.role) return
    void save(async () => setProfile(await api<Profile>(profilePath, 'PUT', {
      role, teamId: profile.teamId, specialty: profile.specialty, personality: profile.personality,
    })))
  }
  const setAssigned = (next: string[]) => void save(async () => {
    setOwned((await api<{ skills: string[] }>(`${base}/skills`, 'PUT', { skills: next })).skills)
  })
  const toggleTool = (name: string, enabled: boolean) => void save(async () => {
    const names = tools.map((tool) => tool.toolName)
    await api(`${base}/tools`, 'PUT', { tools: enabled ? [...names, name] : names.filter((item) => item !== name) })
    setTools((await api<{ tools: typeof tools }>(`${base}/permissions`)).tools)
  })
  const setDecision = (name: string, decision: Decision) => void save(async () => {
    const next = tools.map((tool) => ({ toolName: tool.toolName, decision: tool.toolName === name ? decision : tool.decision }))
    await api(`${base}/permissions`, 'PUT', { tools: next })
    setTools(next)
  })
  const remove = () => void save(async () => { await api(base, 'DELETE'); setDeleted(true) })
  const undo = () => void save(async () => { await api(`/api/trash/${agentId}/restore`, 'POST', {}); setDeleted(false); await load() })

  return (
    <aside className="agent-panel" aria-label="Fiche de l’agent">
      <header>
        <strong>{agent?.name ?? 'Agent'}</strong>
        <button type="button" onClick={onClose} aria-label="Fermer">×</button>
      </header>
      <p role="status">{status}</p>
      {deleted ? (
        <p>Agent supprimé. <button type="button" disabled={busy} onClick={undo}>Annuler</button></p>
      ) : agent && (
        <fieldset disabled={busy}>
          <label>Nom<input key={agent.name} defaultValue={agent.name} maxLength={80} onBlur={(e) => field('name', e.target.value)} /></label>
          {profile && <label>Rôle<input key={profile.role} defaultValue={profile.role} maxLength={80} onBlur={(e) => setRole(e.target.value)} /></label>}
          <label>Instructions<textarea key={agent.instructions} rows={6} maxLength={8000} defaultValue={agent.instructions} onBlur={(e) => field('instructions', e.target.value)} /></label>
          <label>Modèle<input key={agent.model} defaultValue={agent.model} maxLength={120} onBlur={(e) => field('model', e.target.value)} /></label>
          <h4>Skills</h4>
          <div className="chips">
            {skills.filter((skill) => owned.includes(skill.id)).map((skill) => (
              <button key={skill.id} type="button" aria-label={`Retirer ${skill.name}`} onClick={() => setAssigned(owned.filter((id) => id !== skill.id))}>{skill.name} ×</button>
            ))}
          </div>
          <select aria-label="Ajouter un skill" value="" onChange={(e) => setAssigned([...owned, e.target.value])}>
            <option value="" disabled>+ Ajouter un skill</option>
            {skills.filter((skill) => !owned.includes(skill.id)).map((skill) => <option key={skill.id} value={skill.id}>{skill.name}</option>)}
          </select>
          <button type="button" onClick={() => { if (library) void load().catch((cause: unknown) => setStatus(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`)); setLibrary(!library) }}>{library ? 'Fermer la bibliothèque' : 'Chercher un skill en ligne'}</button>
          {library && <LibraryView />}
          <TeamSkills key={`${agentId}:${agent.instructions}`} agentId={agentId} onInstalled={load} />
          <h4>Outils</h4>
          {catalog.map((name) => {
            const tool = tools.find((item) => item.toolName === name)
            return (
              <div key={name} className="tool">
                <label><input type="checkbox" checked={!!tool} onChange={(e) => toggleTool(name, e.target.checked)} /> {name}</label>
                {tool && <select aria-label={`Permission de ${name}`} value={tool.decision} onChange={(e) => setDecision(name, e.target.value as Decision)}>
                  <option value="allow">Autorisé</option><option value="approval_required">Me demander</option><option value="deny">Interdit</option>
                </select>}
              </div>
            )
          })}
          <AgentActions agentId={agentId} workspaceId={workspaceId} />
          <button type="button" aria-expanded={scenarios} onClick={() => setScenarios(!scenarios)}>{scenarios ? 'Masquer les scénarios' : 'Tester avec des scénarios'}</button>
          {scenarios && <AgentScenarios key={`${workspaceId}:${agentId}`} workspaceId={workspaceId} agentId={agentId} />}
          <button type="button" aria-expanded={evolution} onClick={() => setEvolution(!evolution)}>{evolution ? 'Masquer les versions' : 'Comparer les versions'}</button>
          {evolution && <AgentEvolution key={`${workspaceId}:${agentId}`} workspaceId={workspaceId} agentId={agentId} onChanged={load} />}
          <button type="button" className="danger" onClick={remove}>Supprimer l’agent</button>
        </fieldset>
      )}
    </aside>
  )
}