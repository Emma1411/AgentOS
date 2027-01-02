import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MissionsView from './MissionsView'

const json = (body: unknown, status = 200) => ({ ok: status < 400, json: async () => body })
const draft = { id: 'm1', objective: 'Analyser', status: 'draft', consumption: { tokens: 0 }, budget: { maxTotalTokens: 100000 }, tasks: [] }

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Missions', () => {
  it('filtre par date de création sans attribuer de date aux anciennes missions', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/workspaces') return json([{ id: 'w1', name: 'W' }])
      if (path === '/api/agents') return json([])
      if (path === '/api/approvals') return json({ approvals: [] })
      if (path.endsWith('/chart')) return json({ agents: [] })
      if (path.endsWith('/missions')) return json([
        { ...draft, id: 'm1', objective: 'Ancienne' },
        { ...draft, id: 'm2', objective: 'Récente', createdAt: new Date(2027, 0, 4, 12).toISOString() },
      ])
      throw new Error(path)
    }))
    render(<MissionsView fixedWorkspace="w1" />)
    expect(await screen.findByText('Ancienne', { selector: 'strong' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Créées depuis le'), { target: { value: '2027-01-03' } })
    expect(screen.queryByText('Ancienne', { selector: 'strong' })).not.toBeInTheDocument()
    expect(screen.getByText('Récente', { selector: 'strong' })).toBeInTheDocument()
    expect(screen.getByText(/anciennes missions sans date/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Créées jusqu’au'), { target: { value: '2027-01-03' } })
    expect(screen.getByText('Aucune mission ne correspond.')).toBeInTheDocument()
  })

  it('résume les états, filtre les missions et donne accès aux livrables', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/workspaces') return json([{ id: 'w1', name: 'W' }])
      if (path === '/api/agents') return json([])
      if (path === '/api/approvals') return json({ approvals: [] })
      if (path.endsWith('/chart')) return json({ agents: [] })
      if (path.endsWith('/missions')) return json([
        { ...draft, id: 'm1', objective: 'Rapport', status: 'completed', files: [{ path: 'a b.pdf', size: 12 }] },
        { ...draft, id: 'm2', objective: 'Analyse', status: 'failed', error: 'Budget dépassé' },
      ])
      throw new Error(path)
    }))
    render(<MissionsView fixedWorkspace="w1" />)
    expect(await screen.findByText('⚠ Budget dépassé')).toBeInTheDocument()
    expect(screen.getByLabelText('Tableau de bord des missions')).toHaveTextContent('Terminées : 1 · À vérifier : 1')
    expect(screen.getByRole('link', { name: 'a b.pdf' })).toHaveAttribute('href', '/api/workspaces/w1/missions/m1/files/download?path=a%20b.pdf')
    fireEvent.change(screen.getByLabelText('Rechercher une mission'), { target: { value: 'rapport' } })
    expect(screen.queryByText('Analyse', { selector: 'strong' })).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('État des missions'), { target: { value: 'failed' } })
    expect(screen.getByText('Aucune mission ne correspond.')).toBeInTheDocument()
  })

  it('encode les identifiants et chemins dans les liens de livrables', async () => {
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/workspaces') return json([])
      if (path === '/api/agents') return json([])
      if (path === '/api/approvals') return json({ approvals: [] })
      if (path.endsWith('/chart')) return json({ agents: [] })
      if (path.endsWith('/missions')) return json([{ ...draft, id: 'm/?#', files: [{ path: 'a&b.pdf', size: 12 }] }])
      throw new Error(path)
    }))
    render(<MissionsView fixedWorkspace={'w/"<img>'} />)
    const link = await screen.findByRole('link', { name: 'a&b.pdf' })
    expect(link).toHaveAttribute('href', '/api/workspaces/w%2F%22%3Cimg%3E/missions/m%2F%3F%23/files/download?path=a%26b.pdf')
    expect(document.querySelector('img')).not.toBeInTheDocument()
  })

  it('demande confirmation avant de relancer une tâche terminale', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/workspaces') return json([{ id: 'w1', name: 'W' }])
      if (path === '/api/agents') return json([])
      if (path === '/api/approvals') return json({ approvals: [] })
      if (path.endsWith('/chart')) return json({ agents: [] })
      if (path.endsWith('/missions')) return json([{ ...draft, status: 'completed', tasks: [{ key: 'a/b', description: 'Étape', status: 'completed' }] }])
      if (path.endsWith('/tasks/a%2Fb/rerun')) return json({})
      throw new Error(path)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<MissionsView fixedWorkspace="w1" />)
    const button = await screen.findByRole('button', { name: 'Relancer' })
    fireEvent.click(button)
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('/rerun'), expect.anything())
    fireEvent.click(button)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w1/missions/m1/tasks/a%2Fb/rerun', expect.objectContaining({ method: 'POST' })))
    expect(confirm).toHaveBeenCalledWith('Relancer cette tâche et celles qui en dépendent ? Ses actions seront refaites.')
  })

  it('charge le workspace imposé sans afficher de sélecteur', async () => {
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/workspaces') return json([{ id: 'w1', name: 'Premier' }, { id: 'w2', name: 'Second' }])
      if (path === '/api/agents') return json([{ id: 'a2', name: 'Bob' }])
      if (path === '/api/approvals') return json({ approvals: [] })
      if (path === '/api/workspaces/w2/chart') return json({ agents: [{ agentId: 'a2' }] })
      if (path === '/api/workspaces/w2/missions') return json([])
      throw new Error(`Unexpected request: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<MissionsView fixedWorkspace="w2" />)
    expect(await screen.findByRole('option', { name: 'Bob' })).toBeInTheDocument()
    expect(screen.queryByLabelText('Workspace')).not.toBeInTheDocument()
    expect(fetchMock).not.toHaveBeenCalledWith('/api/workspaces/w1/missions')
  })

  it('charge les membres, lance et contrôle une mission et affiche les approbations globales', async () => {
    let status = 'draft'
    let created = false
    let approval = true
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/workspaces') return json([{ id: 'w1', name: 'Premier' }, { id: 'w2', name: 'Second' }])
      if (path === '/api/agents') return json([{ id: 'a1', name: 'Alice' }, { id: 'a2', name: 'Bob' }])
      if (path === '/api/approvals') return json({ approvals: approval ? [{ id: 'p1', agentId: 'a2', toolName: 'write_file', arguments: { path: 'résultat' }, expiresAt: '2027-01-01T10:00:00Z' }] : [] })
      if (path === '/api/approvals/p1/approve') { approval = false; return json({}) }
      if (path.endsWith('/chart')) return json({ agents: [{ agentId: path.includes('/w1/') ? 'a1' : 'a2' }] })
      if (path === '/api/workspaces/w1/missions' && init?.method === 'POST') { created = true; return json(draft, 201) }
      if (path === '/api/workspaces/w1/missions/m1/start') { status = 'running'; return json({}) }
      if (path === '/api/workspaces/w1/missions/m1/pause') { status = 'paused'; return json({}) }
      if (path.endsWith('/missions')) return json(created && path.includes('/w1/') ? [{ ...draft, status }] : [])
      throw new Error(`Unexpected request: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<MissionsView />)
    expect(await screen.findByRole('option', { name: 'Alice' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Bob' })).not.toBeInTheDocument()
    expect(screen.getByText(/tous les workspaces/)).toBeInTheDocument()
    expect(screen.getByText('Bob')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Approuver' }))
    await waitFor(() => expect(screen.queryByText('write_file')).not.toBeInTheDocument())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Lancer la mission' })).toBeDisabled())
    fireEvent.change(screen.getByLabelText('Objectif'), { target: { value: 'Analyser' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer la mission' }))
    expect(await screen.findByText('Analyser', { selector: 'strong' })).toBeInTheDocument()
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path, init]) => path === '/api/workspaces/w1/missions' && init?.method === 'POST')?.[1]?.body))).toEqual({ objective: 'Analyser', coordinatorId: 'a1', budget: { maxTotalTokens: 100000 } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(await screen.findByRole('button', { name: 'Reprendre' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('Workspace')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'w2' } })
    expect(await screen.findByRole('option', { name: 'Bob' })).toBeInTheDocument()
    expect(within(screen.getByLabelText('Coordinateur')).queryByRole('option', { name: 'Alice' })).not.toBeInTheDocument()
    expect(screen.queryByText('Analyser', { selector: 'strong' })).not.toBeInTheDocument()
  })

  it('affiche les erreurs du serveur', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Service indisponible.' }, 503)))
    render(<MissionsView />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Service indisponible.')
    expect(screen.getByRole('button', { name: 'Lancer la mission' })).toBeDisabled()
  })
})