import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import AgentScenarios from './AgentScenarios'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
it('crée un scénario et le lance après confirmation des frais possibles', async () => {
  let scenarios: object[] = []
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
    if (path.endsWith('/scenarios') && init?.method === 'POST') { scenarios = [{ id: 's1', name: 'Test' }]; return { ok: true, json: async () => ({}) } }
    if (path.endsWith('/scenarios')) return { ok: true, json: async () => scenarios }
    if (path.endsWith('/evaluations')) return { ok: true, json: async () => init?.method === 'POST' ? {} : [] }
    throw new Error(path)
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  render(<AgentScenarios workspaceId="w" agentId="a" />)
  fireEvent.change(screen.getByLabelText('Nom du scénario'), { target: { value: 'Test' } })
  fireEvent.change(screen.getByLabelText('Demande de test'), { target: { value: 'Bonjour' } })
  fireEvent.change(screen.getByLabelText('Texte attendu'), { target: { value: 'Salut' } })
  fireEvent.click(screen.getByRole('button', { name: 'Créer le scénario' }))
  expect(await screen.findByRole('option', { name: 'Test' })).toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole('button', { name: 'Lancer le scénario' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Lancer le scénario' }))
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w/evaluations', expect.objectContaining({ method: 'POST' })))
})
