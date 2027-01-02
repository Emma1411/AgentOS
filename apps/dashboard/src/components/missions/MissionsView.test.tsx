import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MissionsView from './MissionsView'

const json = (body: unknown, status = 200) => ({ ok: status < 400, json: async () => body })
const draft = { id: 'm1', objective: 'Analyser', status: 'draft', consumption: { tokens: 0 }, budget: { maxTotalTokens: 100000 }, tasks: [] }

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Missions', () => {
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