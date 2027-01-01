import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react'
import '../missions/missions.css'

interface Named { id: string; name: string }
interface Summary { id: string; coordinatorId: string; title: string }
interface Proposal { id: string; objective: string; status: string; tasks: Array<{ key: string; agentId: string; description: string }> }
interface Snapshot {
  id: string
  coordinatorId: string
  messages: Array<{ id: string; author: 'user' | 'assistant'; content: string; proposalId?: string }>
  proposals: Proposal[]
  missions: Array<{ id: string; objective: string; status: string }>
}

async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  if (response.status === 204) return undefined as T
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function DiscussionsView() {
  const [workspaces, setWorkspaces] = useState<Named[]>([])
  const [workspaceId, setWorkspaceId] = useState('')
  const [agents, setAgents] = useState<Named[]>([])
  const [members, setMembers] = useState<string[]>([])
  const [list, setList] = useState<Summary[]>([])
  const [coordinatorId, setCoordinatorId] = useState('')
  const [openId, setOpenId] = useState('')
  const [chat, setChat] = useState<Snapshot>()
  const [text, setText] = useState('')
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  // même clé tant que le message n'est pas accepté : un nouvel essai ne le duplique pas
  const key = useRef(crypto.randomUUID())
  const workspace = workspaceId || workspaces[0]?.id || ''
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
  const decide = (id: string, action: 'approve' | 'reject') => void run(async () => { await api(`/api/proposals/${id}/${action}`, 'POST', {}) })
  const remove = () => void run(async () => {
    await api(`/api/conversations/${openId}`, 'DELETE')
    setOpenId('')
    await loadList()
  })

  return (
    <section className="missions">
      <h2>Discussions</h2>
      {error && <p role="alert">⚠ {error}</p>}
      <label>Workspace
        <select value={workspace} onChange={(e) => setWorkspaceId(e.target.value)}>
          {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
      </label>
      <label>Coordinateur
        <select value={coordinator} onChange={(e) => setCoordinatorId(e.target.value)}>
          {team.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select>
      </label>
      <button type="button" disabled={busy || !coordinator} onClick={create}>Nouvelle conversation</button>
      {!coordinator && <p>Aucun agent ici : crée une équipe avec <a href="#emma">Emma</a>.</p>}
      {list.length > 0 && (
        <label>Conversation
          <select value={openId} onChange={(e) => setOpenId(e.target.value)}>
            <option value="">Choisir</option>
            {list.map((item) => <option key={item.id} value={item.id}>{item.title} — {nameOf(item.coordinatorId)}</option>)}
          </select>
        </label>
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
                {proposal && (
                  <>
                    <strong>Plan proposé : {proposal.objective}</strong>
                    <ol>{proposal.tasks.map((task) => <li key={task.key}>{nameOf(task.agentId)} : {task.description}</li>)}</ol>
                    {proposal.status === 'pending' ? (
                      <>
                        <button type="button" disabled={busy} onClick={() => decide(proposal.id, 'approve')}>Approuver</button>
                        <button type="button" disabled={busy} onClick={() => decide(proposal.id, 'reject')}>Refuser</button>
                      </>
                    ) : <small>{{ approved: '✓ Approuvé', rejected: 'Refusé', superseded: 'Remplacé', expired: 'Expiré' }[proposal.status]}</small>}
                  </>
                )}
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
