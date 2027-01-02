import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import HomeView from './HomeView'

vi.mock('../discussions/DiscussionsView', () => ({ default: ({ fixedWorkspace }: { fixedWorkspace: string }) => <p>Discussions {fixedWorkspace}</p> }))
vi.mock('../missions/MissionsView', () => ({ default: ({ fixedWorkspace }: { fixedWorkspace: string }) => <p>Missions {fixedWorkspace}</p> }))

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('HomeView', () => {
  it('propose les premières étapes sans workspace', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [] }))
    render(<HomeView />)
    expect(screen.getByRole('status')).toHaveTextContent('Chargement')
    expect(await screen.findByRole('heading', { name: 'Bienvenue' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Connecter un modèle/ })).toHaveAttribute('href', '#reglages')
    expect(screen.getByRole('link', { name: /Demander une équipe/ })).toHaveAttribute('href', '#emma')
  })

  it('transmet le workspace sélectionné aux deux vues', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => [{ id: 'w1', name: 'Premier' }, { id: 'w2', name: 'Second' }] }))
    render(<HomeView />)
    expect(await screen.findByText('Discussions w1')).toBeInTheDocument()
    expect(screen.getByText('Missions w1')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Workspace'), { target: { value: 'w2' } })
    expect(screen.getByText('Discussions w2')).toBeInTheDocument()
    expect(screen.getByText('Missions w2')).toBeInTheDocument()
  })

  it('signale un serveur inaccessible', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    render(<HomeView />)
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Serveur injoignable'))
  })
})