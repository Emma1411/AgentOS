import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AgentActions from './AgentActions'

const json = (body: unknown, status = 200) => ({ ok: status < 400, json: async () => body })
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
let runStatus: string

beforeEach(() => {
  runStatus = 'waiting_approval'
  fetchMock.mockReset().mockImplementation(async (path) => {
    if (path === '/api/usage/summary') return json({ byAgent: [{ id: 'a1', tokens: { total: 1234 } }] })
    if (path === '/api/workspaces') return json([{ id: 'w1', name: 'Source' }, { id: 'w2', name: 'Cible' }])
    if (path === '/api/runs') return json({ runId: 'r1' }, 202)
    if (path === '/api/runs/r1') return json({ runId: 'r1', status: runStatus, ...(runStatus === 'completed' ? { output: 'Réponse de test' } : {}) })
    if (path === '/api/agents/a1/duplicate') return json({ id: 'copy' }, 201)
    if (path === '/api/agents/a1/move') return json({ id: 'a1', workspaceId: 'w2' })
    throw new Error(`Requête inattendue : ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('AgentActions', () => {
  it('teste un agent, suit son approbation et affiche le résultat', async () => {
    render(<AgentActions agentId="a1" workspaceId="w1" />)
    expect(await screen.findByText(/1\s?234 tokens consommés/)).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Message de test'), { target: { value: 'Bonjour' } })
    fireEvent.click(screen.getByRole('button', { name: 'Envoyer' }))
    expect(await screen.findByText(/Une approbation t’attend/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'En cours…' })).toBeDisabled()
    expect(screen.getByLabelText('Déplacer vers')).toBeDisabled()
    expect(fetchMock).toHaveBeenCalledWith('/api/runs', expect.objectContaining({ method: 'POST', body: JSON.stringify({ agentId: 'a1', prompt: 'Bonjour' }) }))
    runStatus = 'completed'
    expect(await screen.findByText('Réponse de test', {}, { timeout: 3000 })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Envoyer' })).toBeEnabled())
  })

  it('duplique et déplace vers un autre workspace', async () => {
    render(<AgentActions agentId="a1" workspaceId="w1" />)
    expect(await screen.findByRole('option', { name: 'Cible' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Source' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Dupliquer' }))
    expect(await screen.findByText('✓ Copie créée.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Déplacer vers'), { target: { value: 'w2' } })
    expect(await screen.findByText('✓ Agent déplacé.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/agents/a1/move', expect.objectContaining({ method: 'POST', body: JSON.stringify({ workspaceId: 'w2' }) }))
  })

  it('affiche les échecs et évite les actions concurrentes', async () => {
    let resolve!: (value: ReturnType<typeof json>) => void
    const pending = new Promise<ReturnType<typeof json>>((done) => { resolve = done })
    const previous = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation((path, init) => path.endsWith('/duplicate') ? pending : previous(path, init))
    render(<AgentActions agentId="a1" workspaceId="w1" />)
    await screen.findByRole('option', { name: 'Cible' })
    fireEvent.click(screen.getByRole('button', { name: 'Dupliquer' }))
    expect(screen.getByRole('button', { name: 'Dupliquer' })).toBeDisabled()
    expect(screen.getByLabelText('Déplacer vers')).toBeDisabled()
    await act(async () => resolve(json({ error: 'Impossible' }, 409)))
    expect(await screen.findByText('⚠ Impossible')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Dupliquer' })).toBeEnabled()
  })
})