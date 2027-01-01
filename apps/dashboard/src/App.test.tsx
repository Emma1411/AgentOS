import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'

type EventData = { id: string; runId: string; agentId: string; type: string; timestamp: string }
const agent = { id: 'agent-1', name: 'Analyste', model: 'model-test' }
const makeEvent = (id: string, type: string, runId = 'run-1'): EventData => ({ id, runId, agentId: agent.id, type, timestamp: '2026-12-22T10:00:00.000Z' })
const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}
class MockEventSource {
  static instances: MockEventSource[] = []
  onopen: (() => void) | null = null
  onerror: (() => void) | null = null
  listeners: Record<string, (event: MessageEvent<string>) => void> = {}
  close = vi.fn()
  constructor(public url: string) { MockEventSource.instances.push(this) }
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) { this.listeners[type] = listener }
  open() { this.onopen?.() }
  disconnect() { this.onerror?.() }
  emit(event: unknown) { this.listeners.runtime?.({ data: typeof event === 'string' ? event : JSON.stringify(event) } as MessageEvent<string>) }
}
const source = () => MockEventSource.instances.at(-1)!
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<ReturnType<typeof json>>>()
function defaults(path: string): Promise<ReturnType<typeof json>> {
  if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
  if (path === '/api/agents') return Promise.resolve(json([agent]))
  if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
  return Promise.reject(new Error(`Requête inattendue : ${path}`))
}
function chooseAgentAndPrompt(prompt = 'Bonjour') {
  fireEvent.change(screen.getByLabelText('Agent'), { target: { value: agent.id } })
  fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: prompt } })
}
function createForm() {
  fireEvent.change(screen.getByLabelText('Nom'), { target: { value: ' Expert ' } })
  fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: ' Aider ' } })
}
beforeEach(() => {
  MockEventSource.instances = []
  fetchMock.mockReset().mockImplementation(defaults)
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', MockEventSource)
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('App', () => {
  it('initialise les données, suit la connexion et ferme le flux au démontage', async () => {
    const { unmount } = render(<App />)
    expect(screen.getByRole('link', { name: 'AgentFlow, accueil' })).toHaveTextContent('AgentFlow')
    expect(screen.getByText('Connexion au flux…')).toBeInTheDocument()
    expect(source().url).toBe('/api/events/stream')
    expect(await screen.findByText('API disponible')).toBeInTheDocument()
    expect(await screen.findByRole('option', { name: 'Analyste' })).toBeInTheDocument()
    expect(screen.getByText('model-test')).toBeInTheDocument()
    expect(screen.getByText(/sans authentification/)).toBeInTheDocument()
    expect(screen.getByText('Aucun événement reçu.')).toBeInTheDocument()
    act(() => source().open())
    expect(screen.getByText('Flux connecté')).toBeInTheDocument()
    const stream = source()
    const signal = fetchMock.mock.calls[0][1]?.signal
    unmount()
    expect(stream.close).toHaveBeenCalledOnce()
    expect(signal?.aborted).toBe(true)
  })

  it('masque les détails sensibles des erreurs de chargement', async () => {
    fetchMock.mockImplementation((path) => path === '/api/health' ? Promise.reject(new Error('secret')) : Promise.resolve(json({ error: 'secret' }, 503)))
    render(<App />)
    expect(await screen.findByText(/API indisponible/)).toHaveTextContent('réseau ou réponse invalide')
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 503')
    expect(screen.getByText('Liste des agents indisponible.')).toBeInTheDocument()
    expect(screen.queryByText('Aucun agent chargé.')).not.toBeInTheDocument()
    expect(screen.queryByText(/secret/)).not.toBeInTheDocument()
  })

  it.each([null, {}, [{ id: 'a', name: 'incomplet' }]])('rejette une réponse d’agents invalide', async (value) => {
    fetchMock.mockImplementation((path) => path === '/api/agents' ? Promise.resolve(json(value)) : defaults(path))
    render(<App />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Chargement des agents impossible : réseau ou réponse invalide.')
  })

  it('distingue la liste vide et les réponses invalides de santé et de configuration', async () => {
    fetchMock.mockImplementation((path) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'bad' }))
      if (path === '/api/agents') return Promise.resolve(json([]))
      return Promise.resolve(json({ configured: true, provider: 'inconnu', model: 'x' }))
    })
    render(<App />)
    expect(await screen.findByText('Aucun agent chargé.')).toBeInTheDocument()
    expect(await screen.findByText(/API indisponible/)).toHaveTextContent('réseau ou réponse invalide')
    expect(screen.getByRole('heading', { name: 'Collez votre clé API' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Lancer' })).toBeDisabled()
  })

  it('reconnecte le flux, déduplique le replay et ignore les événements invalides', async () => {
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => { source().open(); source().emit(makeEvent('1', 'run.started')); source().emit(makeEvent('2', 'run.paused')) })
    expect(screen.getByText('En pause')).toBeInTheDocument()
    act(() => source().disconnect())
    expect(screen.getByText(/Flux déconnecté/)).toBeInTheDocument()
    act(() => { source().open(); source().emit(makeEvent('1', 'run.started')); source().emit('not json'); source().emit({ ...makeEvent('3', 'run.started'), id: '' }) })
    expect(MockEventSource.instances).toHaveLength(1)
    expect(source().close).not.toHaveBeenCalled()
    expect(screen.getByText('2 / 300')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('événement invalide')
    expect(screen.getAllByText('Exécution démarrée')).toHaveLength(1)
  })

  it('gère un EventSource indisponible et les types d’événements inconnus', async () => {
    vi.stubGlobal('EventSource', class { constructor() { throw new Error('inaccessible') } })
    render(<App />)
    expect(await screen.findByText(/Flux déconnecté/)).toBeInTheDocument()
    cleanup()
    vi.stubGlobal('EventSource', MockEventSource)
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => source().emit(makeEvent('1', 'toString')))
    expect(screen.getByText('Événement non reconnu')).toBeInTheDocument()
    expect(screen.getByText('Inconnu')).toBeInTheDocument()
  })

  it('borne l’historique et recalcule les états à partir des événements conservés', async () => {
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => {
      source().emit(makeEvent('old', 'run.started', 'old-run'))
      source().emit(makeEvent('start', 'run.started'))
      for (let i = 0; i < 299; i++) source().emit(makeEvent(`other-${i}`, 'model.requested'))
    })
    expect(screen.getByText('300 / 300')).toBeInTheDocument()
    expect(screen.queryByText('Exécution old-run')).not.toBeInTheDocument()
    expect(screen.getByText('En cours')).toBeInTheDocument()
    act(() => source().emit(makeEvent('next', 'model.completed')))
    expect(screen.getByText('Inconnu')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
  })

  it('crée un agent, remplace le même identifiant et conserve un statut SSE plus récent', async () => {
    const response = deferred<ReturnType<typeof json>>()
    fetchMock.mockImplementation((path, init) => {
      if (path === '/api/agents' && init?.method === 'POST') return Promise.resolve(json({ id: agent.id, name: 'Expert', model: 'custom', provider: 'deepseek' }))
      if (path === '/api/runs') return response.promise
      return defaults(path)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    createForm()
    fireEvent.change(screen.getByLabelText('Modèle de l’agent'), { target: { value: ' custom ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Créer l’agent' }))
    expect(await screen.findByText('Agent créé.')).toBeInTheDocument()
    expect(screen.getByText('deepseek · custom')).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Analyste' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Agent')).toHaveValue(agent.id)
    expect(screen.getByLabelText('Nom')).toHaveValue('')
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path, init]) => path === '/api/agents' && init?.method === 'POST')?.[1]?.body))).toEqual({ name: 'Expert', instructions: 'Aider', model: 'custom' })
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: ' privé ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(screen.getByRole('button', { name: 'Lancer' })).toBeDisabled()
    act(() => { source().emit(makeEvent('started', 'run.started')); source().emit(makeEvent('finished', 'run.completed')) })
    await act(async () => { response.resolve(json({ runId: 'run-1' })); await response.promise })
    expect(screen.getByText('Terminée')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Prompt')).toHaveValue('')
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path]) => path === '/api/runs')?.[1]?.body))).toEqual({ agentId: agent.id, prompt: 'privé', maxTurns: 8 })
  })

  it('envoie toutes les limites et affiche le résultat final du polling', async () => {
    fetchMock.mockImplementation((path, init) => {
      if (path === '/api/runs' && init?.method === 'POST') return Promise.resolve(json({ runId: 'run/budget' }))
      if (path === '/api/runs/run%2Fbudget') return Promise.resolve(json({ status: 'failed', error: 'Budget exceeded', output: 'Partiel', limit: 'toolCalls' }))
      return defaults(path)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    chooseAgentAndPrompt(' Fais le travail ')
    for (const [label, value] of [['Tours maximum', '3'], ['Tokens maximum', '1200'], ['Durée maximum en ms', '5000'], ['Appels d’outil maximum', '0'], ['Transferts maximum', '2']]) fireEvent.change(screen.getByLabelText(label), { target: { value } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(await screen.findByText('Limite atteinte : appels d’outil')).toBeInTheDocument()
    expect(screen.getByText('Budget exceeded')).toBeInTheDocument()
    expect(screen.getByLabelText('Résultat de run/budget')).toHaveTextContent('Partiel')
    expect(JSON.parse(String(fetchMock.mock.calls.find(([path]) => path === '/api/runs')?.[1]?.body))).toEqual({ agentId: agent.id, prompt: 'Fais le travail', maxTurns: 3, budget: { maxTotalTokens: 1200, maxDurationMs: 5000, maxToolCalls: 0, maxHandoffs: 2 } })
  })

  it('interroge à nouveau un run non terminé puis affiche son arrêt', async () => {
    let polls = 0
    fetchMock.mockImplementation((path, init) => {
      if (path === '/api/runs' && init?.method === 'POST') return Promise.resolve(json({ runId: 'run-poll' }))
      if (path === '/api/runs/run-poll') return Promise.resolve(json(++polls === 1 ? { status: 'running' } : { status: 'stopped' }))
      return defaults(path)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    chooseAgentAndPrompt()
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(await screen.findByText('Arrêtée', {}, { timeout: 3000 })).toBeInTheDocument()
    expect(polls).toBe(2)
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
  })

  it('rejette les réponses malformées aux créations et lancements sans divulguer leur contenu', async () => {
    fetchMock.mockImplementation((path, init) => init?.method === 'POST' ? Promise.resolve(json({ secret: 'private' })) : defaults(path))
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    createForm()
    fireEvent.click(screen.getByRole('button', { name: 'Créer l’agent' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Création de l’agent impossible : réseau ou réponse invalide.')
    chooseAgentAndPrompt()
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Lancement impossible : réseau ou réponse invalide.')
    expect(screen.queryByText('private')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Prompt')).toHaveValue('Bonjour')
  })

  it('refuse les formulaires vides même en cas de soumission directe', async () => {
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    fireEvent.submit(screen.getByLabelText('Nom').closest('form')!)
    fireEvent.submit(screen.getByLabelText('Prompt').closest('form')!)
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0)
  })

  it('affiche la configuration déjà enregistrée puis permet de la modifier', async () => {
    fetchMock.mockImplementation((path) => path === '/api/config/model-provider' ? Promise.resolve(json({ configured: true, provider: 'openai', model: 'gpt-test' })) : defaults(path))
    render(<App />)
    expect(await screen.findByText(/Fournisseur par défaut : openai · modèle : gpt-test/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Clé API')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Configurer' }))
    expect(screen.getByRole('button', { name: 'Supprimer la clé OpenAI' })).toBeInTheDocument()
  })

  it('envoie pause, reprise et arrêt selon les états du flux', async () => {
    const response = deferred<ReturnType<typeof json>>()
    fetchMock.mockImplementation((path) => {
      if (path.endsWith('/pause')) return response.promise
      if (path.endsWith('/resume') || path.endsWith('/stop')) return Promise.resolve(json({}))
      return defaults(path)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => source().emit(makeEvent('1', 'run.started', 'run/1')))
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    act(() => source().emit(makeEvent('2', 'run.paused', 'run/1')))
    expect(screen.getByRole('button', { name: 'Reprendre' })).toBeDisabled()
    await act(async () => { response.resolve(json({})); await response.promise })
    expect(screen.getByText('En pause')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reprendre' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs/run%2F1/resume', { method: 'POST' }))
    act(() => source().emit(makeEvent('3', 'run.resumed', 'run/1')))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Arrêter' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Arrêter' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs/run%2F1/stop', { method: 'POST' }))
    act(() => source().emit(makeEvent('4', 'run.stopped', 'run/1')))
    const section = screen.getByRole('heading', { name: 'Exécutions observées' }).closest('section')!
    expect(within(section).getByText('Arrêtée')).toBeInTheDocument()
    expect(within(section).queryByRole('button')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/runs/run%2F1/pause', { method: 'POST' })
  })

  it('affiche une erreur de contrôle sans changer le statut ni divulguer la réponse', async () => {
    fetchMock.mockImplementation((path) => path.endsWith('/pause') ? Promise.resolve(json({ error: 'private' }, 409)) : defaults(path))
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => source().emit(makeEvent('1', 'run.started')))
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 409')
    expect(screen.getByText('En cours')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
    expect(screen.queryByText('private')).not.toBeInTheDocument()
  })

  it.each(['création', 'lancement'])('affiche les erreurs de %s et réactive le formulaire', async (action) => {
    fetchMock.mockImplementation((path, init) => {
      if (init?.method === 'POST') return Promise.resolve(json({ error: 'secret' }, 400))
      return defaults(path)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    if (action === 'création') { createForm(); fireEvent.click(screen.getByRole('button', { name: 'Créer l’agent' })) }
    else { chooseAgentAndPrompt(); fireEvent.click(screen.getByRole('button', { name: 'Lancer' })) }
    expect(await screen.findByRole('alert')).toHaveTextContent(action === 'création' ? 'Création de l’agent impossible : HTTP 400.' : 'Lancement impossible : HTTP 400.')
    expect(screen.queryByText('secret')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: action === 'création' ? 'Créer l’agent' : 'Lancer' })).toBeEnabled()
  })

  it('configure puis supprime le fournisseur, et recharge les agents', async () => {
    fetchMock.mockImplementation((path, init) => {
      if (path === '/api/config/connect') return Promise.resolve(json({ provider: 'deepseek', models: ['deepseek-flash'] }))
      if (path === '/api/config/test' || (path === '/api/config/model-provider' && init?.method)) return Promise.resolve(json({}))
      if (path === '/api/config/model-provider?provider=deepseek' && init?.method === 'DELETE') return Promise.resolve(json({}))
      return defaults(path)
    })
    render(<App />)
    fireEvent.change(screen.getByLabelText('Clé API'), { target: { value: 'cle-fictive' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }))
    expect(await screen.findByLabelText('Modèle')).toHaveValue('deepseek-flash')
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByText(/Fournisseur par défaut : deepseek/)).toBeInTheDocument()
    expect(screen.getByText('Fournisseur configuré.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Configurer' }))
    fireEvent.click(screen.getByRole('button', { name: 'Supprimer la clé DeepSeek' }))
    expect(await screen.findByText(/Fournisseur par défaut non configuré/)).toBeInTheDocument()
    expect(screen.getByText('Clé supprimée du coffre.')).toBeInTheDocument()
    await waitFor(() => expect(fetchMock.mock.calls.filter(([path]) => path === '/api/agents')).toHaveLength(3))
  })

  it('ignore une ancienne configuration reçue après une modification locale ou un report', async () => {
    const response = deferred<ReturnType<typeof json>>()
    fetchMock.mockImplementation((path) => path === '/api/config/model-provider' ? response.promise : defaults(path))
    render(<App />)
    fireEvent.change(screen.getByLabelText('Clé API'), { target: { value: 'secret' } })
    fireEvent.click(screen.getByRole('button', { name: 'Plus tard' }))
    await act(async () => { response.resolve(json({ configured: true, provider: 'openai', model: 'ancien' })); await response.promise })
    expect(screen.getByText(/Fournisseur par défaut non configuré/)).toBeInTheDocument()
    expect(screen.queryByText(/modèle : ancien/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Configurer' }))
    expect(screen.getByLabelText('Clé API')).toHaveValue('')
  })
})