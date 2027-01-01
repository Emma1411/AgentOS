import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import SettingsView from './SettingsView'

const providers = [
  { id: 'openai', name: 'OpenAI', configured: true },
  { id: 'anthropic', name: 'Anthropic', configured: false },
  { id: 'ollama', name: 'Ollama', configured: true },
]
const disconnected = { configured: false, provider: '', model: '' }
const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, json: async () => body })

function setup(current = disconnected) {
  const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
    .mockRejectedValue(new Error('Requête inattendue'))
    .mockResolvedValueOnce(json(providers))
    .mockResolvedValueOnce(json(current))
  vi.stubGlobal('fetch', fetchMock)
  render(<SettingsView />)
  return fetchMock
}

const post = (body: object) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

async function ready() {
  await screen.findByRole('option', { name: 'OpenAI (clé enregistrée)' })
}

function enterKey(value = 'secret') {
  fireEvent.change(screen.getByLabelText('Clé API'), { target: { value } })
}

function continueConnection() {
  fireEvent.click(screen.getByRole('button', { name: 'Continuer' }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('SettingsView', () => {
  it('initialise les fournisseurs et la configuration active sans préremplir de clé', async () => {
    const fetchMock = setup({ configured: true, provider: 'openai', model: 'gpt-active' })
    expect(screen.getByText('⚠ Aucun modèle connecté.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeDisabled()
    expect(await screen.findByText('✓ Connecté : openai · gpt-active')).toBeInTheDocument()
    const select = screen.getByLabelText('Fournisseur')
    expect(select).toHaveValue('')
    expect(within(select).getByRole('option', { name: 'Détecter à partir de la clé' })).toBeInTheDocument()
    expect(within(select).getByRole('option', { name: 'OpenAI (clé enregistrée)' })).toBeInTheDocument()
    expect(within(select).getByRole('option', { name: 'Anthropic' })).toBeInTheDocument()
    expect(within(select).getByRole('option', { name: 'Ollama' })).toBeInTheDocument()
    expect(screen.getByLabelText('Clé API')).toHaveValue('')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    expect(fetchMock.mock.calls).toEqual([
      ['/api/providers', undefined],
      ['/api/config/model-provider', undefined],
    ])
  })

  it('détecte le fournisseur, choisit un modèle et teste puis enregistre la configuration distante', async () => {
    const fetchMock = setup()
    fetchMock
      .mockResolvedValueOnce(json({ provider: 'openai', models: ['gpt-1', 'gpt-2'] }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json(providers))
      .mockResolvedValueOnce(json({ configured: true, provider: 'openai', model: 'gpt-2' }))
    await ready()
    enterKey('  secret  ')
    expect(screen.getByLabelText('Clé API')).toHaveValue('secret')
    continueConnection()
    const model = await screen.findByLabelText('Modèle')
    expect(screen.getByLabelText('Fournisseur')).toHaveValue('openai')
    expect(model).toHaveValue('gpt-1')
    expect(within(model).getAllByRole('option')).toHaveLength(2)
    fireEvent.change(model, { target: { value: 'gpt-2' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Connexion testée et enregistrée.')
    expect(screen.getByText('✓ Connecté : openai · gpt-2')).toBeInTheDocument()
    expect(screen.getByLabelText('Clé API')).toHaveValue('')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeDisabled()
    expect(fetchMock.mock.calls).toEqual([
      ['/api/providers', undefined],
      ['/api/config/model-provider', undefined],
      ['/api/config/connect', post({ apiKey: 'secret' })],
      ['/api/config/test', post({ apiKey: 'secret', provider: 'openai', model: 'gpt-2' })],
      ['/api/config/model-provider', post({ provider: 'openai', model: 'gpt-2', apiKey: 'secret' })],
      ['/api/providers', undefined],
      ['/api/config/model-provider', undefined],
    ])
  })

  it('configure Ollama sans clé et ne stocke pas de clé dans la configuration', async () => {
    const fetchMock = setup()
    fetchMock
      .mockResolvedValueOnce(json({ provider: 'ollama', models: ['llama3'] }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json(providers))
      .mockResolvedValueOnce(json({ configured: true, provider: 'ollama', model: 'llama3' }))
    await ready()
    fireEvent.change(screen.getByLabelText('Fournisseur'), { target: { value: 'ollama' } })
    expect(screen.queryByLabelText('Clé API')).not.toBeInTheDocument()
    expect(screen.getByText(/Aucune clé nécessaire/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeEnabled()
    continueConnection()
    expect(await screen.findByLabelText('Modèle')).toHaveValue('llama3')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Connexion testée et enregistrée.')
    expect(screen.getByText('✓ Connecté : ollama · llama3')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeEnabled()
    expect(fetchMock.mock.calls.slice(2)).toEqual([
      ['/api/config/connect', post({ apiKey: 'ollama', provider: 'ollama' })],
      ['/api/config/test', post({ apiKey: 'ollama', provider: 'ollama', model: 'llama3' })],
      ['/api/config/model-provider', post({ provider: 'ollama', model: 'llama3' })],
      ['/api/providers', undefined],
      ['/api/config/model-provider', undefined],
    ])
  })

  it('réinitialise les modèles quand la clé ou le fournisseur change', async () => {
    const fetchMock = setup()
    fetchMock
      .mockResolvedValueOnce(json({ provider: 'openai', models: ['premier', 'second'] }))
      .mockResolvedValueOnce(json({ provider: 'openai', models: ['nouveau'] }))
    await ready()
    enterKey()
    continueConnection()
    fireEvent.change(await screen.findByLabelText('Modèle'), { target: { value: 'second' } })
    enterKey('autre')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    continueConnection()
    expect(await screen.findByLabelText('Modèle')).toHaveValue('nouveau')
    expect(fetchMock).toHaveBeenLastCalledWith('/api/config/connect', post({ apiKey: 'autre', provider: 'openai' }))
    fireEvent.change(screen.getByLabelText('Fournisseur'), { target: { value: 'anthropic' } })
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Clé API')).toHaveValue('autre')
    enterKey('   ')
    expect(screen.getByLabelText('Clé API')).toHaveValue('')
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeDisabled()
  })

  it('demande le fournisseur si la clé est inconnue puis permet de réessayer', async () => {
    const fetchMock = setup()
    fetchMock
      .mockResolvedValueOnce(json({ needsProvider: true }))
      .mockResolvedValueOnce(json({ provider: 'anthropic', models: ['claude'] }))
    await ready()
    enterKey()
    continueConnection()
    expect(await screen.findByRole('alert')).toHaveTextContent('Clé non reconnue : choisis le fournisseur.')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Fournisseur'), { target: { value: 'anthropic' } })
    continueConnection()
    expect(await screen.findByLabelText('Modèle')).toHaveValue('claude')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenLastCalledWith('/api/config/connect', post({ apiKey: 'secret', provider: 'anthropic' }))
  })

  it('signale une liste de modèles vide sans permettre de sauvegarder', async () => {
    const fetchMock = setup()
    fetchMock.mockResolvedValueOnce(json({ provider: 'openai', models: [] }))
    await ready()
    enterKey()
    continueConnection()
    expect(await screen.findByRole('alert')).toHaveTextContent('Aucun modèle disponible avec cette clé.')
    expect(screen.getByLabelText('Fournisseur')).toHaveValue('openai')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Tester et enregistrer' })).not.toBeInTheDocument()
  })

  it('désactive les actions pendant la connexion et pendant le test de sauvegarde', async () => {
    const fetchMock = setup()
    let resolveConnect!: (value: ReturnType<typeof json>) => void
    let resolveTest!: (value: ReturnType<typeof json>) => void
    fetchMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveConnect = resolve }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveTest = resolve }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json(providers))
      .mockResolvedValueOnce(json(disconnected))
    await ready()
    enterKey()
    continueConnection()
    expect(screen.getByRole('button', { name: 'Patiente…' })).toBeDisabled()
    resolveConnect(json({ provider: 'openai', models: ['gpt'] }))
    await screen.findByLabelText('Modèle')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(screen.getByRole('button', { name: 'Patiente…' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeDisabled()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    resolveTest(json({}))
    expect(await screen.findByRole('status')).toHaveTextContent('Connexion testée et enregistrée.')
  })

  it.each([
    ['fournisseurs', 0],
    ['configuration courante', 1],
  ])('affiche une erreur au chargement des %s', async (_label, failureIndex) => {
    const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
      .mockResolvedValueOnce(failureIndex === 0 ? json({ error: 'Initialisation impossible' }, 503) : json(providers))
      .mockResolvedValueOnce(json({ error: 'Initialisation impossible' }, 503))
    vi.stubGlobal('fetch', fetchMock)
    render(<SettingsView />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Initialisation impossible')
    expect(screen.getByText('⚠ Aucun modèle connecté.')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(failureIndex + 1)
  })

  it('affiche le message par défaut pour une erreur HTTP sans détail', async () => {
    const fetchMock = setup()
    fetchMock.mockResolvedValueOnce(json({}, 400))
    await ready()
    enterKey()
    continueConnection()
    expect(await screen.findByRole('alert')).toHaveTextContent('Requête impossible.')
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeEnabled()
  })

  it('affiche les erreurs réseau et les rejets non Error pendant la connexion', async () => {
    const fetchMock = setup()
    fetchMock.mockRejectedValueOnce(new Error('Réseau indisponible')).mockRejectedValueOnce('offline')
    await ready()
    enterKey()
    continueConnection()
    expect(await screen.findByRole('alert')).toHaveTextContent('Réseau indisponible')
    continueConnection()
    expect(await screen.findByRole('alert')).toHaveTextContent('Serveur injoignable.')
    expect(screen.getByRole('button', { name: 'Continuer' })).toBeEnabled()
  })

  it.each([
    ['test', '/api/config/test', 0],
    ['enregistrement', '/api/config/model-provider', 1],
  ])('interrompt la sauvegarde en cas d’erreur de %s', async (_label, failedPath, successfulCalls) => {
    const fetchMock = setup()
    fetchMock.mockResolvedValueOnce(json({ provider: 'openai', models: ['gpt'] }))
    if (successfulCalls) fetchMock.mockResolvedValueOnce(json({}))
    fetchMock.mockResolvedValueOnce(json({ error: 'Refus du serveur' }, 400))
    await ready()
    enterKey()
    continueConnection()
    await screen.findByLabelText('Modèle')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Refus du serveur')
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(failedPath)
    expect(fetchMock).toHaveBeenCalledTimes(4 + successfulCalls)
    expect(screen.getByLabelText('Clé API')).toHaveValue('secret')
    expect(screen.getByLabelText('Modèle')).toHaveValue('gpt')
    expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeEnabled()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('signale une erreur de rafraîchissement après sauvegarde sans prétendre au succès', async () => {
    const fetchMock = setup()
    fetchMock
      .mockResolvedValueOnce(json({ provider: 'openai', models: ['gpt'] }))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json({ error: 'Rafraîchissement impossible' }, 503))
    await ready()
    enterKey()
    continueConnection()
    await screen.findByLabelText('Modèle')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Tester et enregistrer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Rafraîchissement impossible')
    expect(screen.getByLabelText('Clé API')).toHaveValue('')
    expect(screen.queryByLabelText('Modèle')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledTimes(6)
  })
})