import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsExtras from './SettingsExtras'

const json = (body: unknown, status = 200) => ({ status, ok: status < 400, json: async () => body })
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
let configured = true
let limit = 100

beforeEach(() => {
  configured = true
  limit = 100
  fetchMock.mockReset().mockImplementation(async (path, init) => {
    if (path === '/api/providers') return json([{ id: 'openai', name: 'OpenAI', configured }, { id: 'ollama', name: 'Ollama', configured: true }])
    if (path === '/api/search' && init?.method === 'PUT') { limit = JSON.parse(String(init.body)).dailyLimit; return json({}) }
    if (path === '/api/search') return json({ engine: 'auto', dailyLimit: limit, usedToday: 3 })
    if (path === '/api/config/model-provider?provider=openai') { configured = false; return json({}) }
    if (path === '/api/search/tavily-key') return json({})
    throw new Error(`Unexpected request: ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('SettingsExtras', () => {
  it('supprime une clé après confirmation et met à jour les fournisseurs', async () => {
    const changed = vi.fn()
    vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
    render(<SettingsExtras onChanged={changed} />)
    const article = (await screen.findByText(/OpenAI/)).closest('article')!
    expect(screen.queryByText('Ollama')).not.toBeInTheDocument()
    fireEvent.click(within(article).getByRole('button', { name: 'Supprimer' }))
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining('model-provider'), expect.anything())
    fireEvent.click(within(article).getByRole('button', { name: 'Supprimer' }))
    await waitFor(() => expect(changed).toHaveBeenCalledOnce())
    expect(screen.queryByText('OpenAI')).not.toBeInTheDocument()
  })

  it('enregistre les paramètres de recherche et efface la clé du champ', async () => {
    render(<SettingsExtras />)
    expect(await screen.findByText('3 recherche(s) aujourd’hui.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Limite par jour'), { target: { value: '12' } })
    fireEvent.blur(screen.getByLabelText('Limite par jour'))
    await waitFor(() => expect(limit).toBe(12))
    await waitFor(() => expect(screen.getByLabelText('Clé Tavily')).toBeEnabled())
    fireEvent.change(screen.getByLabelText('Clé Tavily'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Enregistrer la clé' }))
    await waitFor(() => expect(screen.getByLabelText('Clé Tavily')).toHaveValue(''))
    expect(fetchMock).toHaveBeenCalledWith('/api/search/tavily-key', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ apiKey: 'secret' }) }))
    expect(await screen.findByText('✓ Enregistré.')).toBeInTheDocument()
  })

  it('signale les échecs de chargement', async () => {
    fetchMock.mockRejectedValue(new Error('Hors ligne'))
    render(<SettingsExtras />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Hors ligne')
  })
})