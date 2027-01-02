import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Room, Workspace } from '../../interfaces/office'
import OfficeView from './OfficeView'

const mocks = vi.hoisted(() => ({
  useOffice: vi.fn(),
  createOffice: vi.fn(),
}))
vi.mock('./AgentPanel', () => ({ default: () => null }))
vi.mock('../../hooks/useOffice', () => ({ useOffice: mocks.useOffice }))
vi.mock('./scene', () => ({ createOffice: mocks.createOffice }))

const rooms: Room[] = [
  { id: 'dev', name: 'Développement', seats: [
    { id: 'alice', name: 'Alice', role: 'Développeuse', status: 'running' },
    { id: 'bob', name: 'Bob', role: '', status: 'paused' },
    { id: 'eve', name: 'Eve', role: 'Analyste', status: 'error' },
  ] },
  { id: 'rest', name: 'Repos', seats: [{ id: 'leo', name: 'Léo', role: '', status: 'idle' }] },
]

let state: {
  workspaces: Workspace[]
  workspaceId: string
  setWorkspaceId: ReturnType<typeof vi.fn>
  refresh: ReturnType<typeof vi.fn>
  rooms: Room[]
  error: string
  loaded: boolean
}
let update: ReturnType<typeof vi.fn>
let dispose: ReturnType<typeof vi.fn>
const originalWidth = window.innerWidth
const originalShowModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')

beforeEach(() => {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1024 })
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) { this.setAttribute('open', '') },
  })
  state = {
    workspaces: [{ id: 'w1', name: 'Premier' }, { id: 'w2', name: 'Second' }],
    workspaceId: '', setWorkspaceId: vi.fn(), refresh: vi.fn(), rooms, error: '', loaded: true,
  }
  update = vi.fn()
  dispose = vi.fn()
  mocks.useOffice.mockImplementation(() => state)
  mocks.createOffice.mockImplementation(() => ({ update, dispose }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  vi.restoreAllMocks()
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: originalWidth })
  if (originalShowModal) Object.defineProperty(HTMLDialogElement.prototype, 'showModal', originalShowModal)
  else delete (HTMLDialogElement.prototype as Partial<HTMLDialogElement>).showModal
})

describe('OfficeView', () => {
  it('archive le workspace et efface la sélection du bureau', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ id: 'w1' }) })))
    render(<OfficeView />)
    fireEvent.click(screen.getByRole('button', { name: /Alice.*Au travail/ }))
    expect(screen.getByRole('button', { name: /Alice.*Au travail/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(screen.getByLabelText('Actions du workspace'))
    fireEvent.click(screen.getByRole('button', { name: 'Archiver' }))
    expect(await screen.findByText(/« Premier » archivé/)).toBeInTheDocument()
    expect(state.setWorkspaceId).toHaveBeenCalledWith('')
    expect(state.refresh).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: /Alice.*Au travail/ })).toHaveAttribute('aria-pressed', 'false')
  })

  it('initialise la scène, présente les statuts et synchronise la sélection et les données', () => {
    const { rerender, unmount } = render(<OfficeView />)
    const [host, select] = mocks.createOffice.mock.calls[0] as [HTMLElement, (id: string) => void]
    expect(host).toHaveAttribute('aria-hidden', 'true')
    expect(update).toHaveBeenLastCalledWith(rooms, undefined)
    expect(screen.getByLabelText('Workspace')).toHaveValue('w1')
    expect(screen.getByText('1 au travail · 4 agents')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Alice.*Au travail/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByText('⏸ En pause')).toBeInTheDocument()
    expect(screen.getByText('⚠ Erreur')).toBeInTheDocument()
    expect(screen.getByText('✓ Disponible')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'w2' } })
    expect(state.setWorkspaceId).toHaveBeenCalledWith('w2')
    state = { ...state, workspaceId: 'w2' }
    rerender(<OfficeView />)
    expect(screen.getByLabelText('Workspace')).toHaveValue('w2')

    fireEvent.click(screen.getByRole('button', { name: /Bob.*En pause/ }))
    expect(screen.getByRole('button', { name: /Bob.*En pause/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('status')).toHaveTextContent('BobSans rôle · Développement · En pause')
    expect(update).toHaveBeenLastCalledWith(rooms, 'bob')

    act(() => select('alice'))
    expect(screen.getByRole('status')).toHaveTextContent('AliceDéveloppeuse · Développement · Au travail')
    expect(update).toHaveBeenLastCalledWith(rooms, 'alice')
    state = { ...state, rooms: [rooms[1]] }
    rerender(<OfficeView />)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(update).toHaveBeenLastCalledWith([rooms[1]], 'alice')
    unmount()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('bascule entre liste et bureau, en détruisant et recréant la scène', () => {
    const { unmount } = render(<OfficeView />)
    fireEvent.click(screen.getByRole('button', { name: 'Vue liste' }))
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Vue bureau' })).toBeEnabled()
    expect(document.querySelector('[aria-hidden="true"]')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Eve.*Erreur/ }))
    expect(screen.getByRole('status')).toHaveTextContent('EveAnalyste · Développement · Erreur')
    expect(mocks.createOffice).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Vue bureau' }))
    expect(mocks.createOffice).toHaveBeenCalledTimes(2)
    expect(update).toHaveBeenLastCalledWith(rooms, 'eve')
    unmount()
    expect(dispose).toHaveBeenCalledTimes(2)
  })

  it('affiche les skills associés à l’agent sélectionné', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      const data = path === '/api/agents/alice/skills'
        ? { skills: ['skill-a'] }
        : [
            { id: 'skill-a', name: 'Analyse', instructions: 'Lire puis résumer.' },
            { id: 'skill-b', name: 'Non attribué', instructions: 'À ignorer.' },
          ]
      return { ok: true, json: async () => data } as Response
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<OfficeView />)

    fireEvent.click(screen.getByRole('button', { name: /Alice.*Au travail/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Skills de Alice' }))

    expect(await screen.findByRole('heading', { name: 'Skills de Alice' })).toBeInTheDocument()
    expect(await screen.findByText(/Analyse/)).toBeInTheDocument()
    expect(screen.getByText('(environ 5 tokens)')).toBeInTheDocument()
    expect(screen.queryByText(/Non attribué/)).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/alice/skills')
    expect(fetchMock).toHaveBeenCalledWith('/api/templates?kind=skill')

    fireEvent.click(screen.getByText(/Analyse/))
    expect(screen.getByText('Lire puis résumer.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }))
    expect(screen.queryByRole('heading', { name: 'Skills de Alice' })).not.toBeInTheDocument()
  })

  it('affiche les erreurs de chargement des skills', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, json: async () => ({ error: 'Catalogue indisponible.' }) }) as Response))
    render(<OfficeView />)
    fireEvent.click(screen.getByRole('button', { name: /Alice.*Au travail/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Skills de Alice' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Catalogue indisponible.')
  })

  it('démarre en liste sur petit écran et permet de demander la vue bureau', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 767 })
    render(<OfficeView />)
    expect(mocks.createOffice).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Léo.*Disponible/ }))
    expect(screen.getByRole('status')).toHaveTextContent('LéoSans rôle · Repos · Disponible')
    fireEvent.click(screen.getByRole('button', { name: 'Vue bureau' }))
    expect(mocks.createOffice).toHaveBeenCalledTimes(1)
    expect(update).toHaveBeenCalledWith(rooms, 'leo')
  })

  it('affiche la liste et désactive la 3D lorsque la création de scène échoue', () => {
    mocks.createOffice.mockImplementation(() => { throw new Error('WebGL indisponible') })
    const { unmount } = render(<OfficeView />)
    expect(screen.getByRole('status')).toHaveTextContent('La 3D n’est pas disponible')
    expect(screen.getByRole('button', { name: 'Vue bureau' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Alice.*Au travail/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Alice.*Au travail/ }))
    expect(screen.getAllByRole('status')).toHaveLength(2)
    expect(mocks.createOffice).toHaveBeenCalledOnce()
    unmount()
    expect(dispose).not.toHaveBeenCalled()
  })

  it('distingue chargement, erreur, et workspace chargé vide', () => {
    state = { ...state, workspaces: [], rooms: [], loaded: false }
    const { rerender } = render(<OfficeView />)
    expect((screen.getByLabelText('Workspace') as HTMLSelectElement).value).toBe('')
    expect(within(screen.getByLabelText('Workspace')).queryAllByRole('option')).toHaveLength(0)
    expect(screen.getByRole('status')).toHaveTextContent('Chargement…')
    expect(screen.queryByText(/Aucun agent/)).not.toBeInTheDocument()
    state = { ...state, error: 'Serveur indisponible' }
    rerender(<OfficeView />)
    expect(screen.getByRole('alert')).toHaveTextContent('Serveur indisponible Nouvelle tentative automatique.')
    expect(screen.queryByText('Chargement…')).not.toBeInTheDocument()
    state = { ...state, error: '', loaded: true }
    rerender(<OfficeView />)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText(/Aucun agent dans ce workspace/)).toBeInTheDocument()
    expect(screen.getByText('0 au travail · 0 agents')).toBeInTheDocument()
    expect(update).toHaveBeenLastCalledWith([], undefined)
  })
})