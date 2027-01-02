import { useCallback, useEffect, useState } from 'react'

interface Schedule { id: string; name: string; enabled: boolean; nextRunAt?: string; lastError?: string }
interface Named { id: string; name: string }
async function api<T>(url: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(url, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function SchedulesView({ workspaceId }: { workspaceId: string }) {
  const [list, setList] = useState<Schedule[]>([])
  const [members, setMembers] = useState<Named[]>([])
  const [coordinator, setCoordinator] = useState('')
  const [name, setName] = useState('')
  const [objective, setObjective] = useState('')
  const [frequency, setFrequency] = useState('daily')
  const [time, setTime] = useState('09:00')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const base = `/api/workspaces/${workspaceId}/schedules`
  const load = useCallback(async () => {
    const [schedules, chart, agents] = await Promise.all([
      api<Schedule[]>(base), api<{ agents: Array<{ agentId: string }> }>(`/api/workspaces/${workspaceId}/chart`), api<Named[]>('/api/agents'),
    ])
    setList(schedules); setMembers(agents.filter((agent) => chart.agents.some((item) => item.agentId === agent.id)))
  }, [base, workspaceId])
  useEffect(() => { void load().catch((cause: Error) => setError(cause.message)) }, [load])
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true); setError('')
    try { await action(); await load() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
    finally { setBusy(false) }
  }
  const selected = members.some((member) => member.id === coordinator) ? coordinator : members[0]?.id ?? ''
  return <section className="missions">
    <h2>Missions planifiées</h2>
    <p>Les missions se lancent uniquement lorsque le serveur fonctionne. Chaque lancement peut entraîner des frais et des actions réelles.</p>
    {error && <p role="alert">⚠ {error}</p>}
    <fieldset disabled={busy}>
      <label>Nom de la planification<input maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Objectif planifié<textarea maxLength={4000} value={objective} onChange={(event) => setObjective(event.target.value)} /></label>
      <label>Coordinateur planifié<select value={selected} onChange={(event) => setCoordinator(event.target.value)}>{members.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</select></label>
      <label>Fréquence<select value={frequency} onChange={(event) => setFrequency(event.target.value)}><option value="daily">Chaque jour</option><option value="weekly">Toutes les 168 heures</option></select></label>
      {frequency === 'daily' && <label>Heure locale du serveur<input type="time" value={time} onChange={(event) => setTime(event.target.value)} /></label>}
      {frequency === 'weekly' && <p>Première exécution dans 168 heures, puis toutes les 168 heures.</p>}
      <button type="button" disabled={!name.trim() || !objective.trim() || !selected || (frequency === 'daily' && !time)} onClick={() => {
        if (!window.confirm('Activer cette planification ? Les missions et leurs actions seront lancées automatiquement.')) return
        void act(async () => { await api(base, 'POST', { name, trigger: frequency === 'daily' ? { type: 'daily', time } : { type: 'interval', minutes: 10080 }, target: { type: 'mission', objective, coordinatorId: selected } }); setName(''); setObjective('') })
      }}>Créer la planification</button>
    </fieldset>
    {!list.length && <p>Aucune planification.</p>}
    {list.map((schedule) => <article key={schedule.id}>
      <strong>{schedule.name}</strong> · {schedule.enabled ? 'Active' : 'Désactivée'}
      {schedule.nextRunAt && schedule.enabled && <p>Prochaine exécution : {new Date(schedule.nextRunAt).toLocaleString('fr-CA')}</p>}
      {schedule.lastError && <p role="status">⚠ {schedule.lastError}</p>}
      <button type="button" disabled={busy} onClick={() => {
        if (!schedule.enabled && !window.confirm('Réactiver les lancements automatiques ?')) return
        void act(() => api(`${base}/${schedule.id}`, 'PATCH', { enabled: !schedule.enabled }))
      }}>{schedule.enabled ? 'Désactiver' : 'Activer'}</button>
      <button type="button" disabled={busy} onClick={() => { if (window.confirm('Supprimer cette planification ?')) void act(() => api(`${base}/${schedule.id}`, 'DELETE')) }}>Supprimer</button>
    </article>)}
  </section>
}
