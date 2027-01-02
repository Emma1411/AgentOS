import { useState } from 'react'

interface Suggestion { repo: string; path: string; name: string; reason: string; content: string; sha256: string; incompatibilities: string[] }
interface Advice { agentId: string; agentName: string; skills: Suggestion[] }

async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(path, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function TeamSkills({ sessionId, agentId, onInstalled }: { sessionId?: string; agentId?: string; onInstalled?: () => Promise<void> }) {
  const [advice, setAdvice] = useState<Advice[]>()
  const [excluded, setExcluded] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const keyOf = (agentId: string, skill: Suggestion) => `${agentId}:${skill.repo}/${skill.path}`

  const run = async (action: () => Promise<void>) => {
    setBusy(true)
    setMessage('')
    try { await action() } catch (cause) { setMessage(`⚠ ${cause instanceof Error ? cause.message : 'Serveur injoignable.'}`) }
    setBusy(false)
  }

  const suggest = () => void run(async () => {
    setAdvice(await api<Advice[]>(agentId ? `/api/skill-advice/agent/${encodeURIComponent(agentId)}` : `/api/skill-advice/${sessionId}`, 'POST', {}))
    setExcluded([])
  })

  const install = () => void run(async () => {
    const installed = await api<Array<{ id: string; name: string; instructions: string }>>('/api/templates?kind=skill')
    for (const agent of advice!) {
      const chosen = agent.skills.filter((skill) => !excluded.includes(keyOf(agent.agentId, skill)))
      if (!chosen.length) continue
      const ids: string[] = []
      for (const skill of chosen) {
        let known = installed.find((item) => item.name === skill.name && item.instructions === skill.content.trim())
        if (!known) {
          known = await api<{ id: string; name: string; instructions: string }>('/api/skill-catalog/install', 'POST', { repo: skill.repo, path: skill.path, sha256: skill.sha256 })
          installed.push(known)
        }
        ids.push(known.id)
      }
      const own = await api<{ skills: string[] }>(`/api/agents/${agent.agentId}/skills`)
      await api(`/api/agents/${agent.agentId}/skills`, 'PUT', { skills: [...new Set([...own.skills, ...ids])] })
    }
    await onInstalled?.()
    setAdvice(undefined)
    setMessage('✓ Skills installés et attribués.')
  })

  return (
    <div>
      {!advice && <button type="button" disabled={busy} onClick={suggest}>{busy ? 'Emma cherche…' : agentId ? 'Suggérer des skills' : 'Proposer des skills à l’équipe'}</button>}
      {message && <p role="status">{message}</p>}
      {advice && (
        <>
          <p>Relis avant d’installer : ces textes viennent d’inconnus et tes agents les suivront.</p>
          {advice.map((agent) => (
            <fieldset key={agent.agentId}>
              <legend>{agent.agentName}</legend>
              {!agent.skills.length && <p>Aucun skill utile trouvé.</p>}
              {agent.skills.map((skill) => {
                const key = keyOf(agent.agentId, skill)
                return (
                  <div key={key}>
                    <label>
                      <input type="checkbox" disabled={busy} checked={!excluded.includes(key)} onChange={() => setExcluded((list) => list.includes(key) ? list.filter((item) => item !== key) : [...list, key])} />
                      {' '}<strong>{skill.name}</strong> : {skill.reason}
                    </label>
                    {skill.incompatibilities.map((warning) => <p key={warning}>⚠ {warning}</p>)}
                    <details>
                      <summary>Contenu ({skill.repo}, environ {Math.ceil(skill.content.length / 4)} tokens)</summary>
                      <pre style={{ whiteSpace: 'pre-wrap' }}>{skill.content}</pre>
                    </details>
                  </div>
                )
              })}
            </fieldset>
          ))}
          <button type="button" disabled={busy} onClick={install}>{busy ? 'Installation…' : 'Installer et attribuer la sélection'}</button>
        </>
      )}
    </div>
  )
}