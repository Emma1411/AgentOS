import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ModelSettings, { type ProviderSettings } from './ModelSettings'

const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, json: async () => body })
const post = (body: object) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const settings: ProviderSettings = { configured: false, provider: 'openai', model: 'gpt-4o' }
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
const callbacks = { onSkip: vi.fn(), onDirty: vi.fn(), onSaving: vi.fn(), onSaved: vi.fn() }

function setup(initial = settings) {
  render(<ModelSettings settings={initial} {...callbacks} />)
}
function enter(value = ' secret ') { fireEvent.change(screen.getByLabelText('Clé API'), { target: { value } }) }
function submit() { fireEvent.click(screen.getByRole('button', { name: /Continuer|Tester et enregistrer/ })) }

beforeEach(() => {
  vi.clearAllMocks()
  fetchMock.mockReset().mockRejectedValue(new Error('Requête inattendue'))
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('ModelSettings', () => {
  it('détecte le fournisseur, choisit le modèle par défaut et teste avant d’enregistrer', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: 'openai', models: ['other', 'gpt-4o'] }))
      .mockResolvedValueOnce(json({})).mockResolvedValueOnce(json({}))
    setup()
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeDisabled()
    enter()
    expect(callbacks.onDirty).toHaveBeenCalledOnce()
    submit()
    const select = await screen.findByLabelText('Modèle')
    expect(select).toHaveValue('gpt-4o')
    fireEvent.change(select, { target: { value: 'other' } })
    submit()
    await waitFor(() => expect(callbacks.onSaved).toHaveBeenCalledWith({ configured: true, provider: 'openai', model: 'other' }))
    expect(callbacks.onSaving).toHaveBeenCalledOnce()
    expect(screen.getByLabelText('Clé API')).toHaveValue('')
    const body = { apiKey: 'secret', provider: 'openai', model: 'other' }
    expect(fetchMock.mock.calls).toEqual([
      ['/api/config/connect', post({ apiKey: 'secret' })],
      ['/api/config/test', post(body)],
      ['/api/config/model-provider', post(body)],
    ])
  })

  it('demande le fournisseur inconnu, puis réinitialise son choix quand la clé change', async () => {
    fetchMock.mockResolvedValueOnce(json({ needsProvider: true }))
      .mockResolvedValueOnce(json({ provider: 'mistral', models: ['mistral-a', 'mistral-b'] }))
    setup()
    enter()
    submit()
    fireEvent.click(await screen.findByRole('button', { name: 'Mistral' }))
    expect(await screen.findByLabelText('Modèle')).toHaveValue('mistral-a')
    expect(fetchMock).toHaveBeenLastCalledWith('/api/config/connect', post({ apiKey: 'secret', provider: 'mistral' }))
    enter('new')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    expect(screen.queryByText('De qui vient cette clé ?')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: 'Plus tard' }))
    expect(callbacks.onSkip).toHaveBeenCalledOnce()
  })

  it.each([
    ['deepseek', ['first', 'deepseek-flash'], 'deepseek-flash'],
    ['openai', ['first', 'second'], 'first'],
    ['anthropic', ['claude'], 'claude'],
  ])('sélectionne le modèle attendu pour %s', async (provider, models, expected) => {
    fetchMock.mockResolvedValueOnce(json({ provider, models }))
    setup(); enter(); submit()
    expect(await screen.findByLabelText('Modèle')).toHaveValue(expected)
  })

  it('refuse une liste vide et efface le message lors du changement de clé', async () => {
    fetchMock.mockResolvedValueOnce(json({ provider: 'openai', models: [] }))
    setup(); enter(); submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('Aucun modèle disponible avec cette clé.')
    enter('nouvelle clé')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
  })

  it.each([
    [json({ error: 'Clé refusée' }, 400), 'Clé refusée'],
    [json({}, 500), 'Une erreur est survenue.'],
  ])('affiche les erreurs HTTP de connexion', async (response, message) => {
    fetchMock.mockResolvedValueOnce(response)
    setup(); enter(); submit()
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeEnabled()
  })

  it('gère les rejets non Error et permet de réessayer', async () => {
    fetchMock.mockRejectedValueOnce('offline').mockResolvedValueOnce(json({ needsProvider: true }))
    setup(); enter(); submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('Une erreur est survenue.')
    submit()
    expect(await screen.findByText('De qui vient cette clé ?')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it.each(['test', 'enregistrement'])('interrompt la sauvegarde en cas d’échec du %s', async (phase) => {
    fetchMock.mockResolvedValueOnce(json({ provider: 'openai', models: ['gpt-4o'] }))
    if (phase === 'enregistrement') fetchMock.mockResolvedValueOnce(json({}))
    fetchMock.mockResolvedValueOnce(json({ error: 'Refusé' }, 403))
    setup(); enter(); submit()
    await screen.findByLabelText('Modèle')
    submit()
    expect(await screen.findByRole('alert')).toHaveTextContent('Refusé')
    expect(callbacks.onSaving).toHaveBeenCalledTimes(phase === 'test' ? 0 : 1)
    expect(callbacks.onSaved).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Clé API')).toHaveValue(' secret ')
    expect(fetchMock).toHaveBeenCalledTimes(phase === 'test' ? 2 : 3)
  })

  it('désactive les contrôles pendant une opération et supprime la clé configurée', async () => {
    let resolve!: (value: ReturnType<typeof json>) => void
    fetchMock.mockImplementationOnce(() => new Promise((done) => { resolve = done }))
    setup({ configured: true, provider: 'deepseek', model: 'deepseek-flash' })
    fireEvent.click(screen.getByRole('button', { name: 'Supprimer la clé DeepSeek' }))
    expect(screen.getByRole('button', { name: 'Vérification…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Plus tard' })).toBeDisabled()
    expect(screen.getByLabelText('Clé API')).toBeDisabled()
    expect(fetchMock).toHaveBeenCalledWith('/api/config/model-provider?provider=deepseek', { method: 'DELETE' })
    resolve(json({}))
    await waitFor(() => expect(callbacks.onSaved).toHaveBeenCalledWith({ configured: false, provider: 'deepseek', model: 'deepseek-flash' }))
    expect(screen.getByRole('button', { name: 'Plus tard' })).toBeEnabled()
  })

  it('signale une suppression échouée sans annoncer de changement', async () => {
    fetchMock.mockResolvedValueOnce(json({ error: 'Coffre inaccessible' }, 500))
    setup({ ...settings, configured: true })
    fireEvent.click(screen.getByRole('button', { name: 'Supprimer la clé OpenAI' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Coffre inaccessible')
    expect(callbacks.onSaved).not.toHaveBeenCalled()
  })
})