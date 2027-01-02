import { useEffect, useRef, useState } from 'react'

export interface PlanTask { key: string; agentId: string; description: string; dependsOn?: string[] }
export interface PlanProposal { id: string; objective: string; status: string; tasks: PlanTask[] }
interface Named { id: string; name: string }

interface Props { proposal: PlanProposal; agents: Named[]; busy: boolean }

function sameTasks(a: PlanTask[], b: PlanTask[]) {
  const fields = (tasks: PlanTask[]) => tasks.map(({ key, agentId, description, dependsOn }) => ({ key, agentId, description, dependsOn: dependsOn ?? [] }))
  return JSON.stringify(fields(a)) === JSON.stringify(fields(b))
}

async function request(path: string, method: 'PUT' | 'POST', body: object) {
  const response = await fetch(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
}

export default function PlanCard({ proposal, agents, busy }: Props) {
  const [tasks, setTasks] = useState(proposal.tasks)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [deciding, setDeciding] = useState(false)
  const [decided, setDecided] = useState('')
  const latest = useRef(proposal.tasks)
  const revision = useRef(0)
  const saved = useRef(0)
  const queue = useRef<Promise<boolean> | null>(null)
  const locked = useRef(false)
  const edited = useRef(false)

  // Ignorer les snapshots anciens jusqu'à confirmation de la dernière édition par le flux.
  useEffect(() => {
    if (edited.current && saved.current === revision.current && sameTasks(proposal.tasks, latest.current)) edited.current = false
    if (!edited.current) {
      latest.current = proposal.tasks
      setTasks(proposal.tasks)
    }
  }, [proposal.tasks])

  const save = (): Promise<boolean> => {
    if (queue.current) return queue.current
    setSaving(true)
    const operation = async () => {
      while (saved.current < revision.current) {
        const version = revision.current
        const current = latest.current
        try {
          await request(`/api/proposals/${proposal.id}`, 'PUT', { tasks: current })
          saved.current = version
          if (version === revision.current) setError('')
        } catch (cause) {
          if (version !== revision.current) continue
          setError(cause instanceof Error ? cause.message : 'Enregistrement impossible.')
          return false
        }
      }
      return true
    }
    const pending = operation().finally(() => { queue.current = null; setSaving(false) })
    queue.current = pending
    return pending
  }

  const update = (next: PlanTask[]) => {
    if (locked.current) return
    edited.current = true
    latest.current = next
    revision.current += 1
    setTasks(next)
    setError('')
    void save()
  }

  const decide = async (action: 'approve' | 'reject') => {
    if (locked.current) return
    locked.current = true
    setDeciding(true)
    setError('')
    try {
      if (action === 'approve' && !(await save())) return
      // Une sauvegarde en cours doit aussi se terminer avant le refus.
      if (action === 'reject' && queue.current) await queue.current
      await request(`/api/proposals/${proposal.id}/${action}`, 'POST', {})
      setDecided(action === 'approve' ? 'approved' : 'rejected')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Requête impossible.')
    } finally {
      locked.current = false
      setDeciding(false)
    }
  }

  const status = proposal.status === 'pending' ? decided || proposal.status : proposal.status
  const editable = status === 'pending'
  return (
    <section aria-label="Plan proposé">
      <strong>Plan proposé : {proposal.objective}</strong>
      <ol>
        {tasks.map((task, index) => (
          <li key={task.key}>
            <label>Description de la tâche {index + 1}
              <textarea value={task.description} maxLength={2000} disabled={!editable || deciding || busy}
                onChange={(event) => update(latest.current.map((item) => item.key === task.key ? { ...item, description: event.target.value } : item))} />
            </label>
            <label>Agent de la tâche {index + 1}
              <select value={task.agentId} disabled={!editable || deciding || busy}
                onChange={(event) => update(latest.current.map((item) => item.key === task.key ? { ...item, agentId: event.target.value } : item))}>
                {!agents.some((agent) => agent.id === task.agentId) && <option value={task.agentId}>Agent indisponible</option>}
                {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </select>
            </label>
            {editable && <button type="button" disabled={busy || deciding || tasks.length <= 1} onClick={() => update(
              latest.current.filter((item) => item.key !== task.key)
                .map((item) => ({ ...item, dependsOn: (item.dependsOn ?? []).filter((dep) => dep !== task.key) })),
            )}>Retirer la tâche {index + 1}</button>}
          </li>
        ))}
      </ol>
      {editable ? (
        <>
          <button type="button" disabled={busy || deciding || !agents.length || tasks.length >= 8} onClick={() => update([...latest.current, { key: crypto.randomUUID(), agentId: agents[0].id, description: 'Nouvelle tâche', dependsOn: [] }])}>Ajouter une tâche</button>
          <button type="button" disabled={busy || deciding} onClick={() => void decide('approve')}>Lancer</button>
          <button type="button" disabled={busy || deciding} onClick={() => void decide('reject')}>Refuser</button>
          {saving && <small role="status">Enregistrement…</small>}
          {error && <p role="alert">{error} {saved.current < revision.current && <button type="button" disabled={busy || deciding} onClick={() => void save()}>Réessayer</button>}</p>}
        </>
      ) : <small>{{ approved: '✓ Approuvé', rejected: 'Refusé', superseded: 'Remplacé', expired: 'Expiré' }[status] ?? status}</small>}
    </section>
  )
}