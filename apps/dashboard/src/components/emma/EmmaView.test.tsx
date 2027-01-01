import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import EmmaView from './EmmaView'

const question = { question: 'Quel objectif ?', recommendation: 'Livrer rapidement' }
const base = { id: 's1', need: 'Une équipe', questions: [question], revision: 1, budgetTokens: 200000, usedTokens: 100 }
const plan = { workspace: 'Atelier', summary: 'Une équipe adaptée', assumptions: ['Projet court'], agents: [{ name: 'Alice', role: 'Analyse', kind: 'analysis', instructions: 'Aider', tier: 'economy', skills: ['analyse'], tools: [] }] }
const response = (body: unknown, status = 200) => ({ ok: status < 400, json: async () => body })

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('Emma', () => {
  it('crée une session, répond, modifie et approuve le plan puis annule l’équipe', async () => {
    let status = 'clarifying'
    let revision = 1
    let currentPlan = plan
    const fetchMock = vi.fn(async (path: string, init?: RequestInit) => {
      if (path === '/api/emma/sessions' && init?.method === 'GET') return response([])
      if (path === '/api/emma/sessions' && init?.method === 'POST') return response({ ...base, status })
      if (path.endsWith('/answer')) { status = 'proposed'; revision = 2 }
      if (path.endsWith('/plan') && init?.method === 'PUT') { currentPlan = JSON.parse(String(init.body)).plan; revision = 3 }
      if (path.endsWith('/approve')) { status = 'created'; revision = 4 }
      if (path.endsWith('/undo')) return response({ session: { ...base, status: 'undone', plan: currentPlan }, workspaceKept: true })
      return response({ ...base, status, revision, plan: currentPlan, models: [{ model: 'test-model' }], maxCost: { amount: 1.5, currency: 'USD' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<EmmaView />)

    fireEvent.change(screen.getByLabelText('De quelle équipe as-tu besoin ?'), { target: { value: 'Une équipe' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }))
    expect(await screen.findByText('Quel objectif ?')).toBeInTheDocument()
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path, init]) => path === '/api/emma/sessions' && init?.method === 'POST')?.[1]?.body))).toEqual({ need: 'Une équipe', budgetTokens: 200000 })
    await waitFor(() => expect(screen.getByRole('button', { name: /Réponse recommandée/ })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: /Réponse recommandée/ }))
    expect(await screen.findByText('Une équipe adaptée')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByLabelText('Modèle de Alice')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Modèle de Alice'), { target: { value: 'strong' } })
    await waitFor(() => expect(screen.getByLabelText('Modèle de Alice')).toHaveValue('strong'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Valider et créer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Valider et créer' }))
    expect(await screen.findByText(/Équipe créée/)).toBeInTheDocument()
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path]) => path.endsWith('/approve'))?.[1]?.body))).toEqual({ revision: 3 })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Annuler l’équipe' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Annuler l’équipe' }))
    expect(await screen.findByText('Équipe annulée.')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('workspace est conservé')
  })

  it('rafraîchit la session après une action refusée', async () => {
    const existing = { ...base, status: 'proposed', plan }
    const fetchMock = vi.fn(async (path: string) => {
      if (path === '/api/emma/sessions') return response([existing])
      if (path.endsWith('/approve')) return response({ error: 'Révision périmée.' }, 409)
      return response(existing)
    })
    vi.stubGlobal('fetch', fetchMock)
    render(<EmmaView />)
    await screen.findByRole('option', { name: 'Une équipe' })
    fireEvent.change(screen.getByLabelText('Session'), { target: { value: 's1' } })
    await screen.findByText('Une équipe adaptée')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Valider et créer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Valider et créer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Révision périmée.')
    await waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => path === '/api/emma/sessions/s1')).toHaveLength(2))
  })
})