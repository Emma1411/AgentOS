import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Chart } from '../interfaces/office'
import { useOffice } from './useOffice'

const workspaces = [{ id: 'w1', name: 'Premier' }, { id: 'w2', name: 'Second' }]
const chart = (id: string): Chart => ({
  units: [
    { id: `d-${id}`, name: `Département ${id}`, kind: 'department', parentId: null },
    { id: `t-${id}`, name: 'Équipe', kind: 'team', parentId: `d-${id}` },
  ],
  agents: [{ agentId: id, teamId: `t-${id}`, role: `Rôle ${id}` }],
})
const agents = [
  { id: 'w1', name: 'Alice', status: 'running' },
  { id: 'w2', name: 'Bob', status: 'paused' },
]
const json = (body: unknown, ok = true) => ({ ok, json: async () => body })

function OfficeDisplay() {
  const { workspaces: list, workspaceId, setWorkspaceId, rooms, loaded, error } = useOffice()
  return <>
    {!loaded && !error && <p>Chargement</p>}
    {error && <p role="alert">{error}</p>}
    <select aria-label="Workspace" value={workspaceId || list[0]?.id || ''} onChange={(event) => setWorkspaceId(event.target.value)}>
      {list.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
    </select>
    {rooms.map((room) => <section key={room.id} aria-label={room.name}>
      <h2>{room.name}</h2>{room.seats.map((seat) => <p key={seat.id}>{seat.name} · {seat.role}</p>)}
    </section>)}
  </>
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('useOffice', () => {
  it('vide le bureau si le dernier workspace disparaît puis recharge une restauration', async () => {
    let list = [workspaces[0]]
    vi.stubGlobal('fetch', vi.fn(async (path: string) => {
      if (path === '/api/workspaces') return json(list)
      if (path === '/api/workspaces/w1/chart') return json(chart('w1'))
      if (path === '/api/agents') return json(agents)
      throw new Error(`Unexpected request: ${path}`)
    }))
    const { result } = renderHook(() => useOffice())
    await waitFor(() => expect(result.current.rooms[0]?.seats).toHaveLength(1))
    list = []
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.rooms).toEqual([]))
    expect(result.current.workspaces).toEqual([])
    list = [workspaces[0]]
    act(() => result.current.refresh())
    await waitFor(() => expect(result.current.rooms[0]?.seats).toHaveLength(1))
  })

  it('charge le premier workspace, affiche les pièces et change de sélection', async () => {
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      void init
      if (path === '/api/workspaces') return json(workspaces)
      if (path === '/api/agents') return json(agents)
      if (path === '/api/workspaces/w1/chart') return json(chart('w1'))
      if (path === '/api/workspaces/w2/chart') return json(chart('w2'))
      throw new Error(`Unexpected request: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<OfficeDisplay />)

    expect(screen.getByText('Chargement')).toBeInTheDocument()
    expect(await screen.findByText('Alice · Rôle w1')).toBeInTheDocument()
    expect(screen.queryByText('Chargement')).not.toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Département w1' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Salle de repos' })).toBeInTheDocument()
    expect(screen.getByLabelText('Workspace')).toHaveValue('w1')
    const firstSignal = fetchMock.mock.calls[0][1]?.signal as AbortSignal
    expect(firstSignal.aborted).toBe(false)

    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'w2' } })
    expect(firstSignal.aborted).toBe(true)
    expect(await screen.findByText('Bob · Rôle w2')).toBeInTheDocument()
    expect(screen.queryByText('Alice · Rôle w1')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Workspace')).toHaveValue('w2')
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      '/api/workspaces', '/api/workspaces/w1/chart', '/api/agents',
      '/api/workspaces', '/api/workspaces/w2/chart', '/api/agents',
    ])
  })

  it('termine le chargement sans demander de données quand aucun workspace existe', async () => {
    const fetchMock = vi.fn(async () => json([]))
    vi.stubGlobal('fetch', fetchMock)
    const { result } = renderHook(() => useOffice())
    expect(result.current.loaded).toBe(false)
    expect(result.current.rooms).toEqual([])
    await waitFor(() => expect(result.current.loaded).toBe(true))
    expect(result.current.workspaces).toEqual([])
    expect(result.current.workspaceId).toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['message de l’API', () => Promise.resolve(json({ error: 'Accès refusé' }, false)), 'Accès refusé'],
    ['erreur HTTP sans message', () => Promise.resolve(json({}, false)), 'Requête impossible.'],
    ['erreur réseau', () => Promise.reject(new Error('Réseau coupé')), 'Réseau coupé'],
    ['rejet non Error', () => Promise.reject('offline'), 'Serveur injoignable.'],
  ])('signale une %s', async (_label, response, message) => {
    vi.stubGlobal('fetch', vi.fn(response))
    const { result } = renderHook(() => useOffice())
    await waitFor(() => expect(result.current.error).toBe(message))
    expect(result.current.loaded).toBe(false)
    expect(result.current.rooms).toEqual([])
  })

  it('relance après trois secondes, efface les erreurs et actualise les pièces', async () => {
    let attempts = 0
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/workspaces') {
        attempts += 1
        return attempts === 1 ? json({ error: 'Temporaire' }, false) : json(workspaces)
      }
      if (path === '/api/workspaces/w1/chart') return json(chart('w1'))
      if (path === '/api/agents') return json(agents)
      throw new Error(`Unexpected request: ${path}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useOffice())
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(result.current.error).toBe('Temporaire')
    await act(async () => { await vi.advanceTimersByTimeAsync(2999) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(result.current.error).toBe('')
    expect(result.current.loaded).toBe(true)
    expect(result.current.rooms[0].seats).toEqual([{ ...agents[0], role: 'Rôle w1' }])
    expect(fetchMock).toHaveBeenCalledTimes(4)
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(fetchMock).toHaveBeenCalledTimes(7)
    unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(6000) })
    expect(fetchMock).toHaveBeenCalledTimes(7)
  })

  it('ignore une erreur reçue après démontage et annule le signal sans relancer', async () => {
    let rejectRequest!: (reason: unknown) => void
    const fetchMock = vi.fn((path: string, init?: RequestInit) => {
      void path
      void init
      return new Promise<never>((_resolve, reject) => { rejectRequest = reject })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.useFakeTimers()
    const { unmount } = renderHook(() => useOffice())
    const signal = fetchMock.mock.calls[0][1]?.signal as AbortSignal
    unmount()
    expect(signal.aborted).toBe(true)
    await act(async () => { rejectRequest(new Error('aborted')); await vi.advanceTimersByTimeAsync(6000) })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})