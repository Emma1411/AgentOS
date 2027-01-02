import { useEffect, useState } from 'react'

type Workspace = { id: string; name: string }
type Mission = { id: string; objective: string; status: string }
type Notice = { id: string; text: string }

export default function Notifications() {
  const [notices, setNotices] = useState<Notice[]>([])
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    let timer: number
    const get = async <T,>(path: string): Promise<T> => {
      const response = await fetch(path, { signal: controller.signal })
      if (!response.ok) throw new Error('Notifications momentanément indisponibles.')
      return response.json() as Promise<T>
    }
    const poll = async () => {
      try {
        const [workspaces, approvals] = await Promise.all([get<Workspace[]>('/api/workspaces'), get<{ approvals: Array<{ id: string }> }>('/api/approvals')])
        const groups = await Promise.all(workspaces.map(async (workspace) => ({ workspace, missions: await get<Mission[]>(`/api/workspaces/${workspace.id}/missions`) })))
        if (controller.signal.aborted) return
        const next: Notice[] = approvals.approvals.map((approval) => ({ id: `approval:${approval.id}`, text: 'Une action attend ton approbation.' }))
        for (const { workspace, missions } of groups) {
          for (const mission of missions.filter((item) => ['paused', 'failed', 'partial', 'completed'].includes(item.status))) {
            const status = mission.status === 'completed' ? 'terminée' : mission.status === 'failed' ? 'en échec' : mission.status === 'partial' ? 'partiellement terminée' : 'en pause'
            next.push({ id: `mission:${mission.id}`, text: `${workspace.name} : « ${mission.objective} » est ${status}.` })
          }
        }
        setNotices(next); setError('')
      } catch {
        if (!controller.signal.aborted) setError('Notifications momentanément indisponibles.')
      }
      if (!controller.signal.aborted) timer = window.setTimeout(poll, 10000)
    }
    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [])
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Notifications ({notices.length})</button>
    {open && <section aria-label="Notifications">
      <p>État actuel des missions et approbations des workspaces actifs. Les éléments terminés restent affichés.</p>
      {error && <p role="alert">⚠ {error}</p>}
      {!notices.length && !error && <p>Aucune notification.</p>}
      <ul>{notices.map((notice) => <li key={notice.id}>{notice.text}</li>)}</ul>
      <a href="#accueil">Voir les missions et approbations</a>
    </section>}
  </div>
}
