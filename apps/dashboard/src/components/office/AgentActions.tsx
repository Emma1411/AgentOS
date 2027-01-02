import { useEffect, useRef, useState } from 'react'

interface Run { runId: string; status: string; output?: string; error?: string }
interface Workspace { id: string; name: string }

async function api<T>(path: string, body?: object): Promise<T> {
  const response = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function AgentActions({ agentId, workspaceId }: { agentId: string; workspaceId: string }) {
  const [prompt, setPrompt] = useState('')
  const [runId, setRunId] = useState('')
  const [run, setRun] = useState<Run>()
  const [tokens, setTokens] = useState<number>()
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const running = !!runId && (!run || ['running', 'paused', 'waiting_approval'].includes(run.status))

  useEffect(() => {
    let active = true
    void api<{ byAgent: Array<{ id: string; tokens: { total: number } }> }>('/api/usage/summary')
      .then((usage) => { if (active) setTokens(usage.byAgent.find((item) => item.id === agentId)?.tokens.total ?? 0) })
      .catch(() => {})
    void api<Workspace[]>('/api/workspaces').then((items) => { if (active) setWorkspaces(items) }).catch(() => {})
    return () => { active = false }
  }, [agentId, run?.status])

  useEffect(() => {
    if (!running) return
    let active = true
    let timer: number
    const poll = async () => {
      try {
        const result = await api<Run>(`/api/runs/${runId}`)
        if (active) setRun(result)
      } catch (cause) {
        if (active) setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`)
      }
      if (active) timer = window.setTimeout(poll, 1500)
    }
    void poll()
    return () => { active = false; window.clearTimeout(timer) }
  }, [runId, running])

  const act = async (action: () => Promise<void>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try { await action() } catch (cause) { setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`) }
    finally { lock.current = false; setBusy(false) }
  }
  const test = () => void act(async () => {
    const started = await api<{ runId: string }>('/api/runs', { agentId, prompt })
    setRun(undefined)
    setRunId(started.runId)
  })
  const duplicate = () => void act(async () => {
    await api(`/api/agents/${agentId}/duplicate`, {})
    setMessage('✓ Copie créée.')
  })
  const move = (target: string) => void act(async () => {
    await api(`/api/agents/${agentId}/move`, { workspaceId: target })
    setMessage('✓ Agent déplacé.')
  })

  return (
    <div>
      <h4>Tester</h4>
      <textarea aria-label="Message de test" rows={3} maxLength={8000} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
      <button type="button" disabled={busy || running || !prompt.trim()} onClick={test}>{running ? 'En cours…' : 'Envoyer'}</button>
      {run?.output && <pre style={{ whiteSpace: 'pre-wrap' }}>{run.output}</pre>}
      {run?.error && <p role="alert">⚠ {run.error}</p>}
      {run?.status === 'waiting_approval' && <p>Une approbation t’attend sur l’<a href="#accueil">Accueil</a>.</p>}
      <h4>Activité</h4>
      <p>{tokens === undefined ? '…' : `${tokens.toLocaleString('fr-CA')} tokens consommés`}</p>
      <h4>Organiser</h4>
      <button type="button" disabled={busy} onClick={duplicate}>Dupliquer</button>
      <select aria-label="Déplacer vers" value="" disabled={busy || running} onChange={(e) => move(e.target.value)}>
        <option value="" disabled>Déplacer vers…</option>
        {workspaces.filter((item) => item.id !== workspaceId).map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      {message && <p role="status">{message}</p>}
    </div>
  )
}