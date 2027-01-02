import { useEffect, useState } from 'react'

interface Bucket { id?: string; calls: number; unknownCalls: number; unpricedCalls: number; tokens: { input: number; output: number; total: number }; estimatedCost: Record<string, number>; complete: boolean }
interface Summary { total: Bucket; byAgent: Bucket[]; byModel: Bucket[]; byMission: Bucket[] }
interface Named { id: string; name: string }

const amount = (cost: Record<string, number>) => Object.entries(cost).map(([currency, value]) => `${value.toLocaleString('fr-CA', { maximumFractionDigits: 4 })} ${currency}`).join(' · ') || 'Tarif non disponible'

export default function UsageView({ workspaceId }: { workspaceId: string }) {
  const [summary, setSummary] = useState<Summary>()
  const [agents, setAgents] = useState<Named[]>([])
  const [missions, setMissions] = useState<Array<{ id: string; objective: string }>>([])
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    const get = async <T,>(path: string): Promise<T> => {
      const response = await fetch(path, { signal: controller.signal })
      if (!response.ok) throw new Error('Impossible de charger la consommation.')
      return response.json() as Promise<T>
    }
    void Promise.all([
      get<Summary>(`/api/usage/summary?workspaceId=${encodeURIComponent(workspaceId)}`),
      get<Named[]>('/api/agents'),
      get<Array<{ id: string; objective: string }>>(`/api/workspaces/${workspaceId}/missions`),
    ]).then(([next, all, items]) => { if (!controller.signal.aborted) { setSummary(next); setAgents(all); setMissions(items) } })
      .catch((cause: Error) => { if (!controller.signal.aborted) setError(cause.message) })
    return () => controller.abort()
  }, [workspaceId])
  const rows = (items: Bucket[], names: (id: string) => string) => items.length ? <ul>{items.map((item) => <li key={item.id}>{names(item.id ?? '')} : {item.tokens.total.toLocaleString('fr-CA')} tokens · {amount(item.estimatedCost)}{!item.complete || item.unpricedCalls ? ' (incomplet)' : ''}</li>)}</ul> : <p>Aucune consommation enregistrée.</p>
  return <section className="missions">
    <h2>Consommation et coûts</h2>
    {error && <p role="alert">⚠ {error}</p>}
    {summary && <>
      <p>{summary.total.tokens.total.toLocaleString('fr-CA')} tokens · {amount(summary.total.estimatedCost)}</p>
      <p>Estimations, pas factures : des appels ou tarifs peuvent manquer. Appels sans usage : {summary.total.unknownCalls} ; sans tarif : {summary.total.unpricedCalls}.</p>
      <details><summary>Par agent</summary>{rows(summary.byAgent, (id) => agents.find((agent) => agent.id === id)?.name ?? id)}</details>
      <details><summary>Par modèle</summary>{rows(summary.byModel, (id) => id)}</details>
      <details><summary>Par mission</summary>{rows(summary.byMission, (id) => missions.find((mission) => mission.id === id)?.objective ?? id)}</details>
    </>}
  </section>
}
