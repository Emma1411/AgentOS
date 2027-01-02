import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentPanel from './AgentPanel'

const json = (body: unknown, status = 200) => ({ status, ok: status >= 200 && status < 300, json: async () => body })
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
let agent: { name: string; instructions: string; model: string }
let owned: string[]
let tools: Array<{ toolName: string; decision: string }>
let deleted: boolean

beforeEach(() => {
  agent = { name: 'Alice', instructions: 'Aider', model: 'm1' }
  owned = ['s1']
  tools = [{ toolName: 'current_time', decision: 'allow' }]
  deleted = false
  fetchMock.mockReset().mockImplementation(async (path, init) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (path === '/api/agents/a1' && method === 'GET') return json(agent)
    if (path === '/api/agents/a1' && method === 'PATCH') { agent = { ...agent, ...body }; return json(agent) }
    if (path === '/api/agents/a1' && method === 'DELETE') { deleted = true; return json(undefined, 204) }
    if (path === '/api/trash/a1/restore') { deleted = false; return json({ id: 'a1' }) }
    if (path === '/api/workspaces/w1/agents/a1') return json(method === 'PUT' ? body : { role: 'Dev', teamId: null, specialty: 'Web', personality: 'Calme' })
    if (path === '/api/templates?kind=skill') return json([{ id: 's1', name: 'Écriture' }, { id: 's2', name: 'Analyse' }])
    if (path === '/api/agents/a1/skills') { if (method === 'PUT') owned = body.skills; return json({ skills: owned }) }
    if (path === '/api/tools') return json([{ name: 'current_time' }, { name: 'web_search' }])
    if (path === '/api/agents/a1/tools') { tools = body.tools.map((toolName: string) => tools.find((tool) => tool.toolName === toolName) ?? { toolName, decision: 'approval_required' }); return json({ tools: body.tools }) }
    if (path === '/api/agents/a1/permissions') { if (method === 'PUT') tools = body.tools; return json({ tools }) }
    throw new Error(`Requête inattendue : ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('AgentPanel', () => {
  it('ouvre la bibliothèque et recharge les skills à sa fermeture', async () => {
    let installed = false
    const previous = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (path, init) => {
      if (path === '/api/skill-catalog/find') return json([{ repo: 'repo/test', path: 'skill', name: 'Recherche' }])
      if (path === '/api/skill-catalog/preview') return json({ repo: 'repo/test', path: 'skill', name: 'Recherche', content: 'Contenu', sha256: 'abc', incompatibilities: [] })
      if (path === '/api/skill-catalog/install') { installed = true; return json({}) }
      if (path === '/api/templates?kind=skill' && installed) return json([{ id: 's1', name: 'Écriture' }, { id: 's2', name: 'Analyse' }, { id: 's3', name: 'Recherche' }])
      return previous(path, init)
    })
    render(<AgentPanel agentId="a1" workspaceId="w1" onClose={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Chercher un skill en ligne' }))
    expect(screen.getByRole('heading', { name: 'Bibliothèque' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Nom du skill'), { target: { value: 'Recherche' } })
    fireEvent.click(screen.getByRole('button', { name: 'Rechercher' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Aperçu' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Installer' }))
    expect(await screen.findByText('✓ Skill installé.')).toBeInTheDocument()
    const calls = fetchMock.mock.calls.filter(([path]) => path === '/api/templates?kind=skill').length
    fireEvent.click(screen.getByRole('button', { name: 'Fermer la bibliothèque' }))
    expect(screen.queryByRole('heading', { name: 'Bibliothèque' })).not.toBeInTheDocument()
    await waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => path === '/api/templates?kind=skill')).toHaveLength(calls + 1))
    expect(await screen.findByRole('option', { name: 'Recherche' })).toHaveValue('s3')
  })

  it('édite les champs et le rôle puis gère les skills et permissions', async () => {
    render(<AgentPanel agentId="a1" workspaceId="w1" onClose={() => {}} />)
    const name = await screen.findByLabelText('Nom')
    fireEvent.change(name, { target: { value: 'Alicia' } })
    fireEvent.blur(name)
    await waitFor(() => expect(agent.name).toBe('Alicia'))
    await waitFor(() => expect(screen.getByLabelText('Rôle')).toBeEnabled())
    const role = screen.getByLabelText('Rôle')
    fireEvent.change(role, { target: { value: 'Lead' } })
    fireEvent.blur(role)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w1/agents/a1', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ role: 'Lead', teamId: null, specialty: 'Web', personality: 'Calme' }) })))
    await waitFor(() => expect(screen.getByLabelText('Ajouter un skill')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Ajouter un skill'), { target: { value: 's2' } })
    expect(await screen.findByRole('button', { name: 'Retirer Analyse' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retirer Écriture' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Retirer Écriture' }))
    await waitFor(() => expect(owned).toEqual(['s2']))
    await waitFor(() => expect(screen.getByLabelText('web_search')).toBeEnabled())
    fireEvent.click(screen.getByLabelText('web_search'))
    expect(await screen.findByLabelText('Permission de web_search')).toHaveValue('approval_required')
    await waitFor(() => expect(screen.getByLabelText('Permission de web_search')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Permission de web_search'), { target: { value: 'deny' } })
    await waitFor(() => expect(tools).toContainEqual({ toolName: 'web_search', decision: 'deny' }))
  })

  it('supprime et restaure l’agent et ferme le panneau', async () => {
    const close = vi.fn()
    render(<AgentPanel agentId="a1" workspaceId="w1" onClose={close} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Supprimer l’agent' }))
    expect(await screen.findByText(/Agent supprimé/)).toBeInTheDocument()
    expect(deleted).toBe(true)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Annuler' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Annuler' }))
    expect(await screen.findByLabelText('Nom')).toHaveValue('Alice')
    expect(deleted).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }))
    expect(close).toHaveBeenCalledOnce()
  })

  it('affiche les erreurs du chargement et des modifications', async () => {
    fetchMock.mockImplementationOnce(async () => json({ error: 'Indisponible' }, 503))
    const { unmount } = render(<AgentPanel agentId="a1" workspaceId="w1" onClose={() => {}} />)
    expect(await screen.findByText('⚠ Indisponible')).toBeInTheDocument()
    unmount()
    render(<AgentPanel agentId="a1" workspaceId="w1" onClose={() => {}} />)
    const name = await screen.findByLabelText('Nom')
    fetchMock.mockResolvedValueOnce(json({ error: 'Agent occupé' }, 409))
    fireEvent.change(name, { target: { value: 'Bob' } })
    fireEvent.blur(name)
    expect(await screen.findByText('⚠ Agent occupé')).toBeInTheDocument()
  })
})