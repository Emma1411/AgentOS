import { useEffect, useState } from 'react'
import DiscussionsView from '../discussions/DiscussionsView'
import MissionsView from '../missions/MissionsView'
import UsageView from './UsageView'
import SchedulesView from './SchedulesView'

export default function HomeView() {
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string }>>()
  const [chosen, setChosen] = useState('')
  const [error, setError] = useState('')
  const [showUsage, setShowUsage] = useState(false)
  const [showSchedules, setShowSchedules] = useState(false)
  const workspace = chosen || workspaces?.[0]?.id || ''

  useEffect(() => {
    void fetch('/api/workspaces').then(async (response) => {
      if (!response.ok) throw new Error()
      setWorkspaces(await response.json() as Array<{ id: string; name: string }>)
    }).catch(() => setError('Serveur injoignable. Vérifie qu’il est lancé, puis recharge la page.'))
  }, [])

  if (error) return <p role="alert">⚠ {error}</p>
  if (!workspaces) return <p role="status">Chargement…</p>
  if (!workspace) {
    return (
      <section className="missions">
        <h2>Bienvenue</h2>
        <p><a href="#reglages">1. Connecter un modèle</a></p>
        <p><a href="#emma">2. Demander une équipe à Emma</a></p>
      </section>
    )
  }
  return (
    <>
      <section className="missions">
        <label>Workspace
          <select value={workspace} onChange={(e) => setChosen(e.target.value)}>
            {workspaces.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>
      </section>
      <DiscussionsView key={workspace} fixedWorkspace={workspace} />
      <MissionsView key={`m-${workspace}`} fixedWorkspace={workspace} />
      <button type="button" aria-expanded={showSchedules} onClick={() => setShowSchedules(!showSchedules)}>{showSchedules ? 'Masquer les planifications' : 'Planifier des missions'}</button>
      {showSchedules && <SchedulesView key={`schedules-${workspace}`} workspaceId={workspace} />}
      <button type="button" aria-expanded={showUsage} onClick={() => setShowUsage(!showUsage)}>{showUsage ? 'Masquer la consommation' : 'Voir la consommation et les coûts'}</button>
      {showUsage && <UsageView key={`usage-${workspace}`} workspaceId={workspace} />}
    </>
  )
}