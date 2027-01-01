import { useEffect, useState } from 'react'
import TeamSkills from './TeamSkills'
import '../office/office.css'

interface Planned { name: string; role: string; tier: 'economy' | 'strong'; skills: string[]; tools: string[] }
interface Session {
  id: string
  need: string
  status: 'clarifying' | 'proposed' | 'created' | 'undone'
  questions: Array<{ question: string; recommendation: string; answer?: string }>
  plan?: { summary: string; workspace: string; assumptions: string[]; agents: Planned[] }
  revision: number
  budgetTokens: number
  usedTokens: number
  models?: Array<{ model: string }>
  maxCost?: { amount: number; currency: string } | null
}

async function api<T>(path: string, method = 'GET', body?: object): Promise<T> {
  const response = await fetch(`/api/emma/sessions${path}`, { method, ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function EmmaView() {
  const [sessions, setSessions] = useState<Session[]>([])
  const [session, setSession] = useState<Session>()
  const [text, setText] = useState('')
  const [budget, setBudget] = useState(200000)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const question = session?.status === 'clarifying' ? session.questions.at(-1) : undefined

  const reload = async () => setSessions(await api<Session[]>(''))
  useEffect(() => { void reload().catch((cause: Error) => setError(cause.message)) }, [])

  const run = async (action: () => Promise<Session>) => {
    setBusy(true)
    setError('')
    try {
      setSession(await action())
      setText('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Serveur injoignable.')
      // La session a pu avancer ou changer côté serveur.
      if (session) await api<Session>(`/${session.id}`).then(setSession).catch(() => {})
    }
    await reload().catch(() => {})
    setBusy(false)
  }

  const post = (action: string, body: object = {}) => run(() => api<Session>(`/${session!.id}/${action}`, 'POST', body))
  const undo = () => run(async () => {
    const result = await api<{ session: Session; workspaceKept: boolean }>(`/${session!.id}/undo`, 'POST', {})
    if (result.workspaceKept) setError('Agents supprimés. Le workspace est conservé car il contient du travail.')
    return result.session
  })
  const setTier = (index: number, tier: Planned['tier']) => run(() => api<Session>(`/${session!.id}/plan`, 'PUT', {
    plan: { ...session!.plan, agents: session!.plan!.agents.map((agent, i) => (i === index ? { ...agent, tier } : agent)) },
  }))

  return (
    <section className="office mx-auto max-w-2xl space-y-3 text-[#14213D]">
      <header className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-semibold text-[#0B2A6B]">Emma</h2>
        <select aria-label="Session" className="ml-auto max-w-xs" disabled={busy} value={session?.id ?? ''} onChange={(e) => e.target.value ? void run(() => api<Session>(`/${e.target.value}`)) : setSession(undefined)}>
          <option value="">Nouvelle demande</option>
          {sessions.map((s) => <option key={s.id} value={s.id}>{s.need.slice(0, 40)}</option>)}
        </select>
      </header>
      {error && <p role="alert" className="text-red-700">⚠ {error}</p>}
      {busy && <p role="status">Emma réfléchit…</p>}

      <fieldset disabled={busy} className="m-0 space-y-3 border-0 p-0">
        {!session && (
          <div className="flex flex-col gap-3">
            <label className="flex flex-col gap-1">De quelle équipe as-tu besoin ?
              <textarea  rows={4} maxLength={8000} value={text} onChange={(e) => setText(e.target.value)} style={{ resize: 'none' }} />
            </label>
            <label>Budget en tokens <input type="number" min={1000} max={10000000} value={budget} onChange={(e) => setBudget(Number(e.target.value))} /></label>
            <button type="button" disabled={!text.trim()} onClick={() => void run(() => api<Session>('', 'POST', { need: text, budgetTokens: budget }))}>Continuer</button>
          </div>
        )}

        {session?.status === 'clarifying' && (
          <div className="flex flex-col gap-3">
            {question && question.answer === undefined && (
              <>
                <p><strong>Question {session.questions.length} sur 8 au maximum</strong><br />{question.question}</p>
                <button type="button" onClick={() => void post('answer', { answer: question.recommendation })}>Réponse recommandée : {question.recommendation}</button>
                <textarea aria-label="Ma réponse" rows={3} maxLength={4000} value={text} onChange={(e) => setText(e.target.value)} />
                <button type="button" disabled={!text.trim()} onClick={() => void post('answer', { answer: text })}>Répondre</button>
              </>
            )}
            <button type="button" onClick={() => void post('plan')}>Stop, fais avec ce que tu as</button>
          </div>
        )}

        {session?.plan && session.status !== 'clarifying' && (
          <div className="space-y-2">
            <h3 className="text-lg font-semibold">{session.plan.workspace}</h3>
            <p>{session.plan.summary}</p>
            {session.plan.assumptions.length > 0 && <ul>{session.plan.assumptions.map((item) => <li key={item}>Hypothèse : {item}</li>)}</ul>}
            {session.plan.agents.map((agent, i) => (
              <article key={i} className="rounded-xl border border-solid border-[#D8E3F3] bg-white p-3">
                <strong>{agent.name}</strong> · {agent.role}<br />
                <small>{session.models?.[i]?.model} · Skills : {agent.skills.length} · Outils : {agent.tools.join(', ') || 'aucun'}</small><br />
                <select aria-label={`Modèle de ${agent.name}`} disabled={session.status !== 'proposed'} value={agent.tier} onChange={(e) => void setTier(i, e.target.value as Planned['tier'])}>
                  <option value="economy">Économique</option>
                  <option value="strong">Fort</option>
                </select>
              </article>
            ))}
            <p>Budget : {session.usedTokens.toLocaleString('fr-CA')} / {session.budgetTokens.toLocaleString('fr-CA')} tokens · Coût maximal : {session.maxCost ? `${session.maxCost.amount.toFixed(2)} ${session.maxCost.currency}` : 'prix non renseigné'}</p>
            {session.status === 'proposed' && <button type="button" onClick={() => void post('approve', { revision: session.revision })}>Valider et créer</button>}
            {session.status === 'created' && (
              <>
                <p role="status">✓ Équipe créée. Elle apparaît dans le bureau.</p>
                <TeamSkills key={session.id} sessionId={session.id} />
                <button type="button" onClick={() => window.confirm('Annuler et supprimer cette équipe ?') && void undo()}>Annuler l’équipe</button>
              </>
            )}
            {session.status === 'undone' && <p role="status">Équipe annulée.</p>}
          </div>
        )}
      </fieldset>
    </section>
  )
}