import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'

type EventData = { id: string; runId: string; agentId: string; type: string; timestamp: string }
const agent = { id: 'agent-1', name: 'Analyste', model: 'model-test' }
const makeEvent = (id: string, type: string, runId = 'run-1'): EventData => ({
  id, runId, agentId: agent.id, type, timestamp: '2026-12-22T10:00:00.000Z',
})
const json = (body: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body })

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
  emit(event: EventData | string) { this.listeners.runtime?.({ data: typeof event === 'string' ? event : JSON.stringify(event) } as MessageEvent<string>) }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const fetchMock = vi.fn()
function source() { return MockEventSource.instances.at(-1)! }

beforeEach(() => {
  MockEventSource.instances = []
  fetchMock.mockReset()
  fetchMock.mockImplementation((path: string) => {
    if (path === '/api/health') return Promise.resolve(json({ status: 'ok', provider: 'openai' }))
    if (path === '/api/agents') return Promise.resolve(json([agent]))
    if (path === '/api/providers') return Promise.resolve(json([]))
    if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
    throw new Error(`Unexpected request: ${path}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('EventSource', MockEventSource)
})

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('dashboard connecté', () => {
  it('initialise les données réelles et ferme le flux au démontage', async () => {
    const { unmount } = render(<App />)
    expect(screen.getByRole('link', { name: 'AgentFlow, accueil' })).toHaveTextContent('AgentFlow')
    expect(screen.getByText('Connexion au flux…')).toBeInTheDocument()
    expect(source().url).toBe('/api/events/stream')
    expect(await screen.findByText('API disponible')).toBeInTheDocument()
    expect(await screen.findByRole('option', { name: 'Analyste' })).toBeInTheDocument()
    expect(screen.getByText('model-test')).toBeInTheDocument()
    expect(screen.getByText('Aucun événement reçu.')).toBeInTheDocument()
    expect(screen.getByText(/sans authentification/)).toBeInTheDocument()
    expect(fetchMock.mock.calls.map(([url]) => url)).toHaveLength(3)
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining(['/api/health', '/api/agents', '/api/config/model-provider']))
    act(() => source().open())
    expect(screen.getByText('Flux connecté')).toBeInTheDocument()
    const stream = source()
    unmount()
    expect(stream.close).toHaveBeenCalledOnce()
  })

  it('signale les échecs sans inventer une liste vide ni afficher une erreur potentiellement secrète', async () => {
    fetchMock.mockImplementation((path: string) => path === '/api/health'
      ? Promise.reject(new Error('secret-provider-key'))
      : Promise.resolve(json({ error: 'secret-provider-key' }, 503)))
    render(<App />)
    expect(await screen.findByText(/API indisponible/)).toHaveTextContent('réseau ou réponse invalide')
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 503')
    expect(await screen.findByText('Liste des agents indisponible.')).toBeInTheDocument()
    expect(screen.queryByText('Aucun agent chargé.')).not.toBeInTheDocument()
    expect(screen.queryByText(/secret-provider-key/)).not.toBeInTheDocument()
  })

  it('reconnecte via le même EventSource, déduplique le replay et ignore les événements invalides', async () => {
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => { source().open(); source().emit(makeEvent('1', 'run.started')); source().emit(makeEvent('2', 'run.paused')) })
    expect(screen.getByText('En pause')).toBeInTheDocument()
    expect(screen.getByText('2 / 300')).toBeInTheDocument()
    act(() => source().disconnect())
    expect(screen.getByText(/Flux déconnecté/)).toBeInTheDocument()
    expect(source().close).not.toHaveBeenCalled()
    act(() => { source().open(); source().emit(makeEvent('1', 'run.started')); source().emit(makeEvent('2', 'run.paused')); source().emit('not json') })
    expect(MockEventSource.instances).toHaveLength(1)
    expect(screen.getByText('Flux connecté')).toBeInTheDocument()
    expect(screen.getByText('En pause')).toBeInTheDocument()
    expect(screen.getByText('2 / 300')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('événement invalide')
    expect(screen.getAllByText('Exécution démarrée')).toHaveLength(1)
  })

  it('borne l’historique et recalcule les exécutions et états à partir des événements conservés', async () => {
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => {
      source().emit(makeEvent('start-old', 'run.started', 'old-run'))
      source().emit(makeEvent('start', 'run.started'))
      for (let i = 0; i < 299; i++) source().emit(makeEvent(`other-${i}`, 'model.requested'))
    })
    expect(screen.getByText('300 / 300')).toBeInTheDocument()
    expect(screen.queryByText('Exécution old-run')).not.toBeInTheDocument()
    expect(screen.getByText('En cours')).toBeInTheDocument()
    act(() => source().emit(makeEvent('one-more', 'model.completed')))
    expect(screen.getByText('Inconnu')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
  })

  it('crée un agent et lance une exécution sans écraser un événement antérieur à la réponse', async () => {
    const runResponse = deferred<ReturnType<typeof json>>()
    fetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents' && init?.method === 'POST') return Promise.resolve(json({ id: 'agent-2', name: 'Expert', model: 'custom' }, 201))
      if (path === '/api/agents') return Promise.resolve(json([agent]))
      if (path === '/api/providers') return Promise.resolve(json([]))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
      if (path === '/api/runs') return runResponse.promise
      throw new Error('Unexpected request')
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    fireEvent.change(screen.getByLabelText('Nom'), { target: { value: ' Expert ' } })
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: ' Aider ' } })
    fireEvent.change(screen.getByLabelText('Modèle de l’agent'), { target: { value: 'custom' } })
    fireEvent.click(screen.getByRole('button', { name: 'Créer l’agent' }))
    expect(await screen.findByText('Agent créé.')).toBeInTheDocument()
    expect(JSON.parse(fetchMock.mock.calls.find(([url, init]) => url === '/api/agents' && init?.method === 'POST')![1].body)).toEqual({ name: 'Expert', instructions: 'Aider', model: 'custom' })
    expect(screen.getByLabelText('Agent')).toHaveValue('agent-2')
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'message privé' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(JSON.parse(fetchMock.mock.calls.find(([url]) => url === '/api/runs')![1].body)).toEqual({ agentId: 'agent-2', prompt: 'message privé', maxTurns: 8 })
    act(() => { source().emit(makeEvent('started', 'run.started')); source().emit(makeEvent('finished', 'run.completed')) })
    expect(screen.getByText('Terminée')).toBeInTheDocument()
    await act(async () => { runResponse.resolve(json({ runId: 'run-1', status: 'running' }, 202)); await runResponse.promise })
    expect(screen.getByText('Terminée')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pause' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Prompt')).toHaveValue('')
    expect(screen.queryByText('message privé')).not.toBeInTheDocument()
  })

  it('envoie pause, reprise et arrêt selon les états SSE, sans remplacer un état plus récent', async () => {
    const pauseResponse = deferred<ReturnType<typeof json>>()
    fetchMock.mockImplementation((path: string) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([agent]))
      if (path === '/api/providers') return Promise.resolve(json([]))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
      if (path.endsWith('/pause')) return pauseResponse.promise
      if (path.endsWith('/resume') || path.endsWith('/stop')) return Promise.resolve(json({ status: 'running' }))
      throw new Error('Unexpected request')
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => source().emit(makeEvent('1', 'run.started')))
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(screen.getByRole('button', { name: 'Pause' })).toBeDisabled()
    act(() => source().emit(makeEvent('2', 'run.paused')))
    expect(screen.getByRole('button', { name: 'Reprendre' })).toBeDisabled()
    await act(async () => { pauseResponse.resolve(json({ status: 'running' })); await pauseResponse.promise })
    expect(screen.getByText('En pause')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Reprendre' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs/run-1/resume', { method: 'POST' }))
    act(() => source().emit(makeEvent('3', 'run.resumed')))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Arrêter' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Arrêter' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/runs/run-1/stop', { method: 'POST' }))
    act(() => source().emit(makeEvent('4', 'run.stopped')))
    const section = screen.getByRole('heading', { name: 'Exécutions observées' }).closest('section')!
    expect(within(section).getByText('Arrêtée')).toBeInTheDocument()
    expect(within(section).queryByRole('button')).not.toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith('/api/runs/run-1/pause', { method: 'POST' })
  })

  it('affiche les erreurs de contrôle sans changer artificiellement le statut', async () => {
    fetchMock.mockImplementation((path: string) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([agent]))
      return Promise.resolve(json({ error: 'private' }, 409))
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    act(() => source().emit(makeEvent('1', 'run.started')))
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('HTTP 409')
    expect(screen.getByText('En cours')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Pause' })).toBeEnabled()
    expect(screen.queryByText('private')).not.toBeInTheDocument()
  })

  it('connecte une clé en trois gestes : coller, choisir le modèle, tester', async () => {
    fetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([]))
      if (path === '/api/config/connect') return Promise.resolve(json({ provider: 'deepseek', models: ['deepseek-flash'] }))
      if (path === '/api/config/test') return Promise.resolve(json({ ok: true }))
      if (path === '/api/config/model-provider' && init?.method === 'POST') return Promise.resolve(json({ configured: true }))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
      throw new Error(`Unexpected request: ${path}`)
    })
    render(<App />)
    fireEvent.change(await screen.findByLabelText('Clé API'), { target: { value: 'cle-fictive' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }))
    expect(await screen.findByLabelText('Modèle')).toHaveValue('deepseek-flash')
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByText(/Fournisseur par défaut : deepseek/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Clé API')).not.toBeInTheDocument()
  })

  it('permet de choisir un nouveau fournisseur pour une clé non reconnue', async () => {
    fetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([]))
      if (path === '/api/config/model-provider' && init?.method === 'POST') return Promise.resolve(json({ configured: true }))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
      if (path === '/api/config/connect') return Promise.resolve(json(JSON.parse(String(init?.body)).provider === 'mistral'
        ? { provider: 'mistral', models: ['mistral-test'] } : { needsProvider: true }))
      if (path === '/api/config/test') return Promise.resolve(json({ ok: true }))
      throw new Error(`Unexpected request: ${path}`)
    })
    render(<App />)
    fireEvent.change(await screen.findByLabelText('Clé API'), { target: { value: 'cle-fictive' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Mistral' }))
    expect(await screen.findByLabelText('Modèle')).toHaveValue('mistral-test')
    fireEvent.click(screen.getByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByText(/Fournisseur par défaut : mistral/)).toBeInTheDocument()
  })

  it('n’enregistre pas la clé si le test échoue', async () => {
    fetchMock.mockImplementation((path: string) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([]))
      if (path === '/api/config/connect') return Promise.resolve(json({ provider: 'openai', models: ['gpt-4o'] }))
      if (path === '/api/config/test') return Promise.resolve(json({ error: 'Clé refusée.' }, 502))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: false, provider: 'openai', model: 'gpt-4o' }))
      throw new Error(`Unexpected request: ${path}`)
    })
    render(<App />)
    fireEvent.change(await screen.findByLabelText('Clé API'), { target: { value: 'cle-fictive' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continuer' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Tester et enregistrer' }))
    expect(await screen.findByText('Clé refusée.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.filter(([path, init]) => path === '/api/config/model-provider' && init?.method === 'POST')).toEqual([])
  })

  it('crée un agent DeepSeek depuis son modèle sans modifier le fournisseur par défaut', async () => {
    fetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/providers') return Promise.resolve(json([]))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: true, provider: 'openai', model: 'gpt-4o' }))
      if (path === '/api/agents' && init?.method === 'POST') return Promise.resolve(json({ id: 'agent-2', name: 'Expert', provider: 'deepseek', model: 'deepseek-flash' }, 201))
      if (path === '/api/agents') return Promise.resolve(json([{ ...agent, provider: 'openai' }]))
      throw new Error(`Unexpected request: ${path}`)
    })
    render(<App />)
    expect(await screen.findByText(/Fournisseur par défaut : openai/)).toBeInTheDocument()
    await screen.findByRole('option', { name: 'Analyste' })
    fireEvent.change(screen.getByLabelText('Nom'), { target: { value: 'Expert' } })
    fireEvent.change(screen.getByLabelText('Instructions'), { target: { value: 'Aider' } })
    fireEvent.change(screen.getByLabelText('Modèle de l’agent'), { target: { value: 'deepseek-flash' } })
    fireEvent.click(screen.getByRole('button', { name: 'Créer l’agent' }))
    expect(await screen.findByText('deepseek · deepseek-flash')).toBeInTheDocument()
    expect(screen.getByText('openai · model-test')).toBeInTheDocument()
    expect(screen.getByText(/Fournisseur par défaut : openai/)).toBeInTheDocument()
    const call = fetchMock.mock.calls.find(([path, init]) => path === '/api/agents' && init?.method === 'POST')!
    expect(JSON.parse(call[1].body)).toEqual({ name: 'Expert', instructions: 'Aider', model: 'deepseek-flash' })
    expect(screen.getByLabelText('Agent')).toHaveValue('agent-2')
  })

  it('affiche le résultat final récupéré pour un run terminé', async () => {
    fetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([agent]))
      if (path === '/api/providers') return Promise.resolve(json([]))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: true, provider: 'deepseek', model: 'deepseek-flash' }))
      if (path === '/api/runs' && init?.method === 'POST') return Promise.resolve(json({ runId: 'run-result', status: 'running' }, 202))
      if (path === '/api/runs/run-result') return Promise.resolve(json({ runId: 'run-result', status: 'completed', output: 'Bonjour, je suis prêt.' }))
      throw new Error(`Unexpected request: ${path}`)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    fireEvent.change(screen.getByLabelText('Agent'), { target: { value: agent.id } })
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Présente-toi' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(await screen.findByText('Bonjour, je suis prêt.')).toBeInTheDocument()
  })

  it('envoie les limites configurées et affiche la limite ayant échoué', async () => {
    fetchMock.mockImplementation((path: string, init?: RequestInit) => {
      if (path === '/api/health') return Promise.resolve(json({ status: 'ok' }))
      if (path === '/api/agents') return Promise.resolve(json([agent]))
      if (path === '/api/providers') return Promise.resolve(json([]))
      if (path === '/api/config/model-provider') return Promise.resolve(json({ configured: true, provider: 'openai', model: 'gpt-4o' }))
      if (path === '/api/runs' && init?.method === 'POST') return Promise.resolve(json({ runId: 'run-budget', status: 'running' }, 202))
      if (path === '/api/runs/run-budget') return Promise.resolve(json({ runId: 'run-budget', status: 'failed', error: 'Budget exceeded', limit: 'toolCalls' }))
      throw new Error(`Unexpected request: ${path}`)
    })
    render(<App />)
    await screen.findByRole('option', { name: 'Analyste' })
    fireEvent.change(screen.getByLabelText('Agent'), { target: { value: agent.id } })
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Fais le travail' } })
    fireEvent.change(screen.getByLabelText('Tokens maximum'), { target: { value: '1200' } })
    fireEvent.change(screen.getByLabelText('Durée maximum en ms'), { target: { value: '5000' } })
    fireEvent.change(screen.getByLabelText('Appels d’outil maximum'), { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('Transferts maximum'), { target: { value: '2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(await screen.findByText('Limite atteinte : appels d’outil')).toBeInTheDocument()
    const call = fetchMock.mock.calls.find(([path, init]) => path === '/api/runs' && init?.method === 'POST')
    expect(JSON.parse(call![1].body)).toEqual({
      agentId: agent.id,
      prompt: 'Fais le travail',
      maxTurns: 8,
      budget: { maxTotalTokens: 1200, maxDurationMs: 5000, maxToolCalls: 4, maxHandoffs: 2 },
    })
  })
})
