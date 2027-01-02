import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import PlanCard, { type PlanProposal } from './PlanCard'
import { inLocalDateRange } from '../../utils/dates'
import '../missions/missions.css'

interface Named { id: string; name: string }
interface Summary { id: string; coordinatorId: string; title: string; updatedAt?: string | null }
interface Snapshot {
  id: string
  coordinatorId: string
  messages: Array<{ id: string; author: 'user' | 'assistant'; content: string; proposalId?: string }>
  proposals: PlanProposal[]
  missions: Array<{ id: string; objective: string; status: string }>
}

async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function DiscussionsView({ fixedWorkspace }: { fixedWorkspace?: string }) {
  const [workspaces, setWorkspaces] = useState<Named[]>([])
  const [workspaceId, setWorkspaceId] = useState('')
  const [agents, setAgents] = useState<Named[]>([])
  const [members, setMembers] = useState<string[]>([])
  const [list, setList] = useState<Summary[]>([])
  const [coordinatorId, setCoordinatorId] = useState('')
  const [openId, setOpenId] = useState('')
  const [chat, setChat] = useState<Snapshot>()
  const [text, setText] = useState('')
  const [query, setQuery] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // même clé tant que le message n'est pas accepté : un nouvel essai ne le duplique pas
  const key = useRef(crypto.randomUUID())
  const workspace = fixedWorkspace || workspaceId || workspaces[0]?.id || ''
  const team = agents.filter((agent) => members.includes(agent.id))
  const coordinator = members.includes(coordinatorId) ? coordinatorId : team[0]?.id ?? ''
  const nameOf = (id: string) => agents.find((agent) => agent.id === id)?.name ?? 'Agent'

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await action() } catch (cause) { setError(cause instanceof Error ? cause.message : 'Serveur injoignable.') }
    setBusy(false)
  }

  useEffect(() => {
    void run(async () => {
      setWorkspaces(await api<Named[]>('/api/workspaces'))
      setAgents(await api<Named[]>('/api/agents'))
    })
  }, [])

  const loadList = useCallback(async () => {
    if (workspace) setList(await api<Summary[]>(`/api/conversations?workspaceId=${workspace}`))
  }, [workspace])

  useEffect(() => {
    if (!workspace) return
    let active = true
    setOpenId('')
    setList([])
    setMembers([])
    void api<{ agents: Array<{ agentId: string }> }>(`/api/workspaces/${workspace}/chart`)
      .then((chart) => { if (active) setMembers(chart.agents.map((item) => item.agentId)) })
      .catch((cause: Error) => { if (active) setError(cause.message) })
    void loadList().catch((cause: Error) => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [workspace, loadList])

  useEffect(() => {
    setChat(undefined)
    setOffline(false)
    if (!openId) return
    const source = new EventSource(`/api/conversations/${openId}/stream`)
    source.addEventListener('snapshot', (event: MessageEvent<string>) => { setChat(JSON.parse(event.data) as Snapshot); setOffline(false) })
    source.onerror = () => setOffline(true)
    return () => source.close()
  }, [openId])

  const create = () => void run(async () => {
    const created = await api<{ id: string }>('/api/conversations', 'POST', { workspaceId: workspace, coordinatorId: coordinator })
    await loadList()
    setOpenId(created.id)
  })
  const send = (event: FormEvent) => {
    event.preventDefault()
    void run(async () => {
      await api(`/api/conversations/${openId}/messages`, 'POST', { content: text, key: key.current })
      key.current = crypto.randomUUID()
      setText('')
      await loadList()
    })
  }
  const remove = () => void run(async () => {
    await api(`/api/conversations/${openId}`, 'DELETE')
    setOpenId('')
    await loadList()
  })

  return (
    <section className="missions">
      <h2>Discussions</h2>
      {error && <p role="alert">⚠ {error}</p>}
      {!fixedWorkspace && <label>Workspace
        <select value={workspace} onChange={(e) => setWorkspaceId(e.target.value)}>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      </label>}
      <label>Coordinateur
        <select value={coordinator} onChange={(e) => setCoordinatorId(e.target.value)}>
          {team.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      <button type="button" disabled={busy || !coordinator} onClick={create}>Nouvelle conversation</button>
      {!coordinator && <p>Aucun agent ici : crée une équipe avec <a href="#emma">Emma</a>.</p>}
      {list.length > 0 && (
        <><label>Rechercher une conversation<input type="search" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
        <label>Dernier message depuis le<input type="date" value={fromDate} onChange={(event) => setFromDate(event.target.value)} /></label>
        <label>Dernier message jusqu’au<input type="date" value={toDate} onChange={(event) => setToDate(event.target.value)} /></label>
        {(fromDate || toDate) && <p>Les conversations sans message sont exclues de ce filtre.</p>}
        <label>Conversation
          <select value={openId} onChange={(e) => setOpenId(e.target.value)}>
            <option value="">Choisir</option>
            {list.filter((item) => item.id === openId || (item.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) && inLocalDateRange(item.updatedAt, fromDate, toDate))).map((item) => <option key={item.id} value={item.id}>{item.title} — {nameOf(item.coordinatorId)}{item.updatedAt ? ` — ${new Date(item.updatedAt).toLocaleDateString('fr-CA')}` : ''}</option>)}
          </select>
        </label></>
      )}

      {openId && (
        <>
          {offline && <p role="alert">⚠ Déconnecté. Reconnexion automatique…</p>}
          {chat?.messages.map((message) => {
            const proposal = chat.proposals.find((item) => item.id === message.proposalId)
            return (
              <article key={message.id}>
                <strong>{message.author === 'user' ? 'Toi' : nameOf(chat.coordinatorId)}</strong>
                <pre>{message.content}</pre>
                {proposal && <PlanCard key={proposal.id} proposal={proposal} agents={team.filter((agent) => agent.id !== chat.coordinatorId)} busy={busy} />}
              </article>
            )
          })}
          {chat?.missions.map((mission) => <p key={mission.id} role="status">Mission « {mission.objective} » : {mission.status}</p>)}
          <form onSubmit={send}>
            <label>Message
              <textarea rows={3} maxLength={4000} value={text} onChange={(e) => { setText(e.target.value); key.current = crypto.randomUUID() }} />
            </label>
            <button type="submit" disabled={busy || !text.trim()}>{busy ? 'Patiente…' : 'Envoyer'}</button>
            <button type="button" disabled={busy} onClick={() => window.confirm('Supprimer cette conversation ?') && remove()}>Supprimer</button>
          </form>
        </>
      )}
    </section>
  )
}
