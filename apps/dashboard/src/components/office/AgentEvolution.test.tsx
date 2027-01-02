import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import AgentEvolution from './AgentEvolution'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
it('compare la version proposée avec la version active sur un scénario indépendant', async () => {
  const versions = [{ id: 'v1', number: 1, instructions: 'Ancien', status: 'active', wasActive: true, usedScenarioIds: [] }, { id: 'v2', number: 2, instructions: 'Nouveau', status: 'proposed', wasActive: false, usedScenarioIds: ['s1'] }]
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => ({ ok: true, json: async () => {
    if (init?.method === 'POST') return {}
    if (path.endsWith('/versions')) return versions
    if (path.endsWith('/scenarios')) return [{ id: 's1', name: 'Entraînement', input: 'a' }, { id: 's2', name: 'Indépendant', input: 'b' }]
    if (path.endsWith('/evaluations')) return []
    throw new Error(path)
  } }))
  vi.stubGlobal('fetch', fetchMock); vi.spyOn(window, 'confirm').mockReturnValue(true)
  render(<AgentEvolution workspaceId="w" agentId="a" onChanged={async () => {}} />)
  expect(await screen.findByText('Version 2 — proposée')).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'Entraînement' })).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Comparer sur ce scénario' }))
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w/agents/a/versions/v2/test', expect.objectContaining({ method: 'POST', body: JSON.stringify({ scenarioIds: ['s2'] }) })))
})

it('propose, affiche le rapport et active ou restaure après confirmation', async () => {
  const versions = [
    { id: 'v1', number: 1, instructions: 'Actuel', status: 'active', wasActive: true, usedScenarioIds: [] },
    { id: 'v2', number: 2, instructions: 'Proposé', status: 'proposed', wasActive: false, usedScenarioIds: ['s1'], test: { evaluationId: 'r1', baselineId: 'v1' } },
    { id: 'v0', number: 0, instructions: 'Ancien', status: 'archived', wasActive: true, usedScenarioIds: [] },
  ]
  const fetchMock = vi.fn(async (path: string, init?: RequestInit) => ({ ok: true, json: async () => {
    if (init?.method === 'POST') return {}
    if (path.endsWith('/versions')) return versions
    if (path.endsWith('/scenarios')) return [{ id: 's1', name: 'Déjà vu', input: 'a' }, { id: 's2', name: 'Nouveau', input: 'b' }]
    if (path.endsWith('/evaluations/r1')) return { status: 'completed', summary: [{ name: 'active', successRate: 0.5, trials: 2, avgTokens: 10 }, { name: 'candidate', successRate: 1, trials: 2, avgTokens: 20 }] }
    if (path.endsWith('/evaluations')) return [{ id: 'e1', status: 'completed', configurations: [{ name: 'agent', type: 'single', agentId: 'a' }], trials: [{ configuration: 'agent', success: false }] }]
    throw new Error(path)
  } }))
  vi.stubGlobal('fetch', fetchMock); vi.spyOn(window, 'confirm').mockReturnValue(true)
  const changed = vi.fn().mockResolvedValue(undefined)
  render(<AgentEvolution workspaceId="w" agentId="a" onChanged={changed} />)
  expect(await screen.findByText(/Version proposée : 100/)).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Proposer une version' }))
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/workspaces/w/agents/a/versions/propose', expect.objectContaining({ method: 'POST' })))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Activer la version' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Activer la version' }))
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Restaurer cette version' })).toBeEnabled())
  fireEvent.click(screen.getByRole('button', { name: 'Restaurer cette version' }))
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(2))
})

it('affiche les erreurs du serveur', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, json: async () => ({ error: 'Indisponible' }) }))
  render(<AgentEvolution workspaceId="w" agentId="a" onChanged={async () => {}} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('Indisponible')
})
