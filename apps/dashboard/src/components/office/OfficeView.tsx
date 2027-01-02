import { useEffect, useRef, useState } from 'react'
import { useOffice } from '../../hooks/useOffice'
import type { Status } from '../../interfaces/office'
import { createOffice } from './scene'
import SkillsModal from './SkillsModal'
import AgentPanel from './AgentPanel'
import WorkspaceMenu from './WorkspaceMenu'
import OrganizationView from './OrganizationView'
import './office.css'

const STATES: Record<Status, [string, string, string]> = {
  running: ['●', 'Au travail', 'text-cyan-700'],
  paused: ['⏸', 'En pause', 'text-amber-700'],
  error: ['⚠', 'Erreur', 'text-red-700'],
  idle: ['✓', 'Disponible', 'text-green-700'],
}

export default function OfficeView() {
  const { workspaces, workspaceId, setWorkspaceId, rooms, error, loaded, refresh } = useOffice()
  const [selected, setSelected] = useState<string>()
  const [flat, setFlat] = useState(() => window.innerWidth < 768)
  const [broken, setBroken] = useState(false)
  const [showSkills, setShowSkills] = useState(false)
  const [showOrganization, setShowOrganization] = useState(false)
  const host = useRef<HTMLDivElement>(null)
  const office = useRef<ReturnType<typeof createOffice>>(undefined)
  const list = flat || broken

  useEffect(() => {
    if (list || !host.current) return
    try {
      office.current = createOffice(host.current, setSelected)
    } catch {
      setBroken(true)
    }
    return () => { office.current?.dispose(); office.current = undefined }
  }, [list])

  useEffect(() => { office.current?.update(rooms, selected) }, [rooms, selected, list])

  const seats = rooms.flatMap((room) => room.seats.map((seat) => ({ ...seat, room: room.name })))
  const current = seats.find((seat) => seat.id === selected)
  const activeWorkspace = workspaces.some((item) => item.id === workspaceId) ? workspaceId : workspaces[0]?.id ?? ''
  const selectWorkspace = (id: string) => { setSelected(undefined); setShowSkills(false); setWorkspaceId(id); refresh() }

  return (
    <section className="office space-y-3 text-[#14213D]">
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-semibold text-[#0B2A6B]">Bureau</h2>
        <select aria-label="Workspace" value={activeWorkspace} onChange={(e) => { setSelected(undefined); setShowSkills(false); setWorkspaceId(e.target.value) }}>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <WorkspaceMenu id={activeWorkspace} name={workspaces.find((item) => item.id === activeWorkspace)?.name ?? ''} onSelect={selectWorkspace} onRefresh={refresh} />
        {activeWorkspace && <button type="button" aria-expanded={showOrganization} onClick={() => setShowOrganization(!showOrganization)}>{showOrganization ? 'Masquer l’organisation' : 'Organisation'}</button>}
        <button type="button" disabled={broken} onClick={() => setFlat(!flat)}>{list ? 'Vue bureau' : 'Vue liste'}</button>
        <span className="ml-auto text-sm">{seats.filter((s) => s.status === 'running').length} au travail · {seats.length} agents</span>
      </header>
      {showOrganization && activeWorkspace && <OrganizationView key={activeWorkspace} workspaceId={activeWorkspace} onChanged={refresh} />}
      {error && <p role="alert" className="text-red-700">⚠ {error} Nouvelle tentative automatique.</p>}
      {broken && <p role="status">La 3D n’est pas disponible sur cet appareil : voici la liste.</p>}
      {!loaded && !error && <p role="status">Chargement…</p>}
      {loaded && !seats.length && <p>Aucun agent dans ce workspace. Demande une équipe à Emma ou affecte un agent.</p>}
      <div className="grid gap-3 lg:grid-cols-[1fr_18rem]">
        {!list && <div ref={host} aria-hidden="true" className="h-[32rem] overflow-hidden rounded-xl border border-solid border-[#D8E3F3]" />}
        <aside className={`space-y-2 ${list ? 'lg:col-span-2' : 'max-h-[32rem] overflow-auto'}`}>
          {current && <p role="status" className="rounded-lg bg-blue-50 p-3"><strong>{current.name}</strong><br />{current.role || 'Sans rôle'} · {current.room} · {STATES[current.status][1]}</p>}
          {current && <button type="button" onClick={() => setShowSkills(true)}>Skills de {current.name}</button>}
          {seats.map((seat) => (
            <button key={seat.id} type="button" aria-pressed={seat.id === selected} onClick={() => setSelected(seat.id)} className="flex w-full justify-between gap-2 text-left">
              <span>{seat.name}<small className="block">{seat.room}</small></span>
              <span className={STATES[seat.status][2]}>{STATES[seat.status][0]} {STATES[seat.status][1]}</span>
            </button>
          ))}
        </aside>
      </div>
      {selected && activeWorkspace && <AgentPanel key={`${activeWorkspace}:${selected}`} agentId={selected} workspaceId={activeWorkspace} onClose={() => setSelected(undefined)} />}
      {showSkills && current && <SkillsModal agentId={current.id} agentName={current.name} onClose={() => setShowSkills(false)} />}
    </section>
  )
}
