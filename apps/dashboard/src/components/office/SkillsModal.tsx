import { useEffect, useRef, useState } from 'react'

interface Skill { id: string; name: string; instructions: string }

async function get<T>(path: string): Promise<T> {
  const response = await fetch(path)
  const data = await response.json()
  if (!response.ok) throw new Error(data.error ?? 'Requête impossible.')
  return data as T
}

export default function SkillsModal({ agentId, agentName, onClose }: { agentId: string; agentName: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [skills, setSkills] = useState<Skill[]>()
  const [error, setError] = useState('')

  useEffect(() => { dialog.current?.showModal?.() }, [])
  useEffect(() => {
    let active = true
    void Promise.all([get<{ skills: string[] }>(`/api/agents/${agentId}/skills`), get<Skill[]>('/api/templates?kind=skill')])
      .then(([own, all]) => { if (active) setSkills(all.filter((skill) => own.skills.includes(skill.id))) })
      .catch((cause: Error) => { if (active) setError(cause.message) })
    return () => { active = false }
  }, [agentId])

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="skills-title" className="w-[min(36rem,90vw)] rounded-xl border border-solid border-[#D8E3F3] p-4 text-[#14213D]">
      <h3 id="skills-title" className="mt-0 text-lg font-semibold text-[#0B2A6B]">Skills de {agentName}</h3>
      {error && <p role="alert" className="text-red-700">⚠ {error}</p>}
      {!skills && !error && <p role="status">Chargement…</p>}
      {skills?.length === 0 && <p>Cet agent n’a aucun skill pour l’instant.</p>}
      {skills?.map((skill) => (
        <details key={skill.id} className="mb-2">
          <summary>{skill.name} <small>(environ {Math.ceil(skill.instructions.length / 4)} tokens)</small></summary>
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-[#F5F8FD] p-3 text-sm">{skill.instructions}</pre>
        </details>
      ))}
      <button type="button" onClick={onClose}>Fermer</button>
    </dialog>
  )
}
