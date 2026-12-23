import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createOpenAIClient, MonitoringRuntime, type AgentModelProvider } from '@agent-ia/agents'
import type { AddressInfo } from 'node:net'
import { get, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ConfigurableOpenAIProvider, createMonitoringServer } from './server.js'
import { SqliteRunStore } from './run-store.js'

describe('monitoring server', () => {
  let server: Server
  let base: string
  const provider: AgentModelProvider = {
    name: 'mock',
    complete: vi.fn().mockResolvedValue({
      choices: [{ message: { role: 'assistant', content: 'done' } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  }

  beforeEach(async () => {
    server = createMonitoringServer(new MonitoringRuntime(provider))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  })

  it('creates an agent and runs it with a mocked provider', async () => {
    const health = await fetch(`${base}/api/health`)
    expect(await health.json()).toEqual({ status: 'ok', provider: 'mock' })
    const created = await fetch(`${base}/api/agents`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Helper', instructions: 'Be helpful.' }),
    })
    expect(created.status).toBe(201)
    const agent = await created.json() as { id: string }
    const run = await fetch(`${base}/api/runs`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: agent.id, prompt: 'hello' }),
    })
    expect(run.status).toBe(202)
    const { runId } = await run.json() as { runId: string }
    await vi.waitFor(async () => {
      const events = await (await fetch(`${base}/api/events?runId=${runId}`)).json() as Array<{ type: string }>
      expect(events.some((event) => event.type === 'run.completed')).toBe(true)
    })
  })

  it('rejects invalid input and unknown agents', async () => {
    const invalid = await fetch(`${base}/api/agents`, { method: 'POST', body: '{' })
    expect(invalid.status).toBe(400)
    const missing = await fetch(`${base}/api/runs`, { method: 'POST', body: JSON.stringify({ agentId: 'missing' }) })
    expect(missing.status).toBe(404)
  })

  it('pauses, resumes and stops a run through the shared engine', async () => {
    vi.mocked(provider.complete).mockImplementationOnce(() => new Promise(() => {}))
    const created = await fetch(`${base}/api/agents`, {
      method: 'POST', body: JSON.stringify({ name: 'Helper', instructions: 'Be helpful.' }),
    })
    const agent = await created.json() as { id: string }
    const started = await fetch(`${base}/api/runs`, {
      method: 'POST', body: JSON.stringify({ agentId: agent.id, prompt: 'hello' }),
    })
    const { runId } = await started.json() as { runId: string }
    for (const [action, expected] of [['pause', 'paused'], ['resume', 'running'], ['stop', 'running']]) {
      const response = await fetch(`${base}/api/runs/${runId}/${action}`, { method: 'POST' })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ status: expected })
    }
    await vi.waitFor(async () => {
      const events = await (await fetch(`${base}/api/events?runId=${runId}`)).json() as Array<{ type: string }>
      expect(events.some((event) => event.type === 'run.stopped')).toBe(true)
    })
  })

  it('rejects cross-origin and nonlocal host requests', async () => {
    expect((await fetch(`${base}/api/agents`, { headers: { origin: 'https://example.com' } })).status).toBe(403)
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(`${base}/api/health`, { headers: { host: 'attacker.example' } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      }).on('error', reject)
    })
    expect(status).toBe(403)
    expect((await fetch(`${base}/api/health`, { headers: { origin: base } })).status).toBe(200)
  })
})

describe('configuration locale et résultats', () => {
  let server: Server
  let base: string
  let runtime: MonitoringRuntime
  let config: ConfigurableOpenAIProvider
  let agentId: string
  const complete = vi.fn()
  const makeProvider = vi.fn((): AgentModelProvider => ({ name: 'fake', complete }))
  const secret = 'valeur-fictive-confidentielle'
  const json = (body: unknown) => ({ method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

  async function configure(key: unknown = secret): Promise<globalThis.Response> {
    return fetch(`${base}/api/config/openai-key`, json({ apiKey: key }))
  }

  async function start(prompt = 'prompt privé'): Promise<string> {
    const response = await fetch(`${base}/api/runs`, json({ agentId, prompt }))
    expect(response.status).toBe(202)
    return (await response.json() as { runId: string }).runId
  }

  async function result(runId: string): Promise<{ runId: string; status: string; output?: string; error?: string }> {
    return (await fetch(`${base}/api/runs/${runId}`)).json()
  }

  async function waitResult(runId: string, status: string) {
    await vi.waitFor(async () => expect((await result(runId)).status).toBe(status))
    return result(runId)
  }

  beforeEach(async () => {
    complete.mockReset().mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'réponse finale' } }] })
    makeProvider.mockClear()
    config = new ConfigurableOpenAIProvider(undefined, makeProvider)
    runtime = new MonitoringRuntime(config)
    server = createMonitoringServer(runtime, { openAIConfig: config })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    const created = await fetch(`${base}/api/agents`, json({ name: 'Test', instructions: 'Répondre.' }))
    agentId = (await created.json() as { id: string }).id
  })

  afterEach(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    vi.restoreAllMocks()
  })

  it('démarre sans clé et accepte une clé quelconque sans la renvoyer ni la journaliser', async () => {
    const logs = [vi.spyOn(console, 'log'), vi.spyOn(console, 'info'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')]
    expect(await (await fetch(`${base}/api/config/model-provider`)).json()).toEqual({ configured: false, provider: 'openai', model: 'gpt-4o' })
    expect((await fetch(`${base}/api/runs`, json({ agentId, prompt: 'bonjour' }))).status).toBe(503)
    const configured = await configure()
    expect(configured.status).toBe(200)
    expect(await configured.json()).toEqual({ configured: true })
    expect(await (await fetch(`${base}/api/config/openai-key`)).json()).toEqual({ configured: true, provider: 'openai', model: 'gpt-4o' })
    expect(makeProvider).toHaveBeenCalledWith(secret, 'openai')
    const runId = await start()
    expect(await waitResult(runId, 'completed')).toEqual({ runId, status: 'completed', output: 'réponse finale' })
    const allEvents = await (await fetch(`${base}/api/events`)).text()
    expect(allEvents).not.toContain(secret)
    for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(secret)
  })

  it('configures DeepSeek with its default model and applies that model to agents and runs', async () => {
    const response = await fetch(`${base}/api/config/model-provider`, json({ apiKey: secret, provider: 'deepseek' }))
    expect(response.status).toBe(200)
    expect(makeProvider).toHaveBeenCalledWith(secret, 'deepseek')
    expect(await response.json()).toEqual({ configured: true })
    expect(await (await fetch(`${base}/api/config/model-provider`)).json()).toEqual({
      configured: true, provider: 'deepseek', model: 'deepseek-flash',
    })
    expect(runtime.getAgent(agentId)?.agent.model).toBe('deepseek-flash')
    const created = await fetch(`${base}/api/agents`, json({ name: 'DeepSeek agent', instructions: 'Répondre.' }))
    const value = await created.json() as { id: string; model: string }
    expect(value.model).toBe('deepseek-flash')
    expect(runtime.getAgent(value.id)?.agent.model).toBe('deepseek-flash')
    const runId = await start()
    await waitResult(runId, 'completed')
    expect(complete).toHaveBeenCalledWith(expect.objectContaining({ agent: expect.objectContaining({ model: 'deepseek-flash' }) }))
  })

  it('transmet le budget reçu à l’exécution et renvoie la limite atteinte dans le résultat', async () => {
    complete.mockResolvedValueOnce({ choices: [{ message: {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'tool-call', type: 'function', function: { name: 'work', arguments: '{}' } }],
    } }] })
    await configure()
    const response = await fetch(`${base}/api/runs`, json({ agentId, prompt: 'bonjour', maxTurns: 3, budget: { maxToolCalls: 0 } }))
    expect(response.status).toBe(202)
    const { runId } = await response.json() as { runId: string }
    await expect(waitResult(runId, 'failed')).resolves.toMatchObject({
      error: expect.stringContaining('toolCalls'),
      limit: 'toolCalls',
    })
    expect((await fetch(`${base}/api/runs`, json({ agentId, prompt: 'bonjour', budget: { maxToolCalls: -1 } }))).status).toBe(400)
  })

  it('accepts a custom provider model and rejects unknown providers or invalid models', async () => {
    expect((await fetch(`${base}/api/config/model-provider`, json({ apiKey: secret, provider: 'deepseek', model: 'deepseek-reasoner' }))).status).toBe(200)
    expect((await fetch(`${base}/api/config/model-provider`).then((response) => response.json())).model).toBe('deepseek-reasoner')
    expect((await fetch(`${base}/api/config/model-provider`, json({ provider: 'openai', model: 'gpt-4o-mini' }))).status).toBe(200)
    expect((await fetch(`${base}/api/config/model-provider`).then((response) => response.json())).model).toBe('gpt-4o-mini')
    expect((await fetch(`${base}/api/config/model-provider`, json({ apiKey: secret, provider: 'other' }))).status).toBe(400)
    expect((await fetch(`${base}/api/config/model-provider`, json({ apiKey: secret, provider: 'deepseek', model: '  ' }))).status).toBe(400)
  })

  it('valide le type et la taille, bloque les requêtes cross-site et ne modifie pas une clé valide', async () => {
    expect((await configure()).status).toBe(200)
    for (const key of ['', '  ', 'a\rb', 'a\nb', 'x'.repeat(4097), 12, null]) {
      expect((await configure(key)).status).toBe(400)
    }
    expect((await fetch(`${base}/api/config/openai-key`, { method: 'POST', body: JSON.stringify({ apiKey: secret }) })).status).toBe(415)
    expect((await fetch(`${base}/api/config/openai-key`, { ...json({ apiKey: 'autre' }), headers: { 'content-type': 'application/json', origin: 'https://exemple.fr' } })).status).toBe(403)
    expect((await fetch(`${base}/api/config/openai-key`, { ...json({ apiKey: 'autre' }), headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect(makeProvider).toHaveBeenCalledTimes(1)
    expect(await (await fetch(`${base}/api/config/openai-key`)).json()).toEqual({ configured: true, provider: 'openai', model: 'gpt-4o' })
  })

  it.each([
    [401, 'authentification'], [403, 'autorisations'], [429, 'limité'], [503, 'indisponible'],
  ])('assainit les erreurs HTTP %i', async (status, expected) => {
    const error = Object.assign(new Error(`détail ${secret}`), { status, name: secret })
    complete.mockRejectedValueOnce(error)
    await configure()
    const runId = await start()
    const response = await waitResult(runId, 'failed')
    expect(response.error).toContain(expected)
    expect(JSON.stringify(response)).not.toContain(secret)
    const events = await (await fetch(`${base}/api/events?runId=${runId}`)).text()
    expect(events).not.toContain(secret)
    const stream = await fetch(`${base}/api/events/stream`)
    const reader = stream.body!.getReader()
    let data = ''
    while (!data.includes('run.failed')) {
      const chunk = await reader.read()
      if (chunk.done) break
      data += new TextDecoder().decode(chunk.value)
    }
    await reader.cancel()
    expect(data).not.toContain(secret)
  })

  it.each([
    [{ code: 'ECONNRESET' }, 'connexion'],
    [{ name: 'APIConnectionError' }, 'connexion'],
    [{ status: 400, message: secret }, 'exécution a échoué'],
  ])('classe prudemment les autres erreurs', async (failure, expected) => {
    complete.mockRejectedValueOnce(failure)
    await configure()
    const response = await waitResult(await start(), 'failed')
    expect(response.error).toContain(expected)
    expect(JSON.stringify(response)).not.toContain(secret)
  })

  it('bloque une modification pendant une exécution et autorise une nouvelle clé après arrêt', async () => {
    complete.mockImplementationOnce(() => new Promise(() => {}))
    await configure('clé initiale')
    const runId = await start()
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1))
    expect(await result(runId)).toEqual({ runId, status: 'running' })
    expect((await configure('clé suivante')).status).toBe(409)
    expect(makeProvider).toHaveBeenCalledTimes(1)
    expect((await fetch(`${base}/api/runs/${runId}/stop`, { method: 'POST' })).status).toBe(200)
    expect(await waitResult(runId, 'stopped')).toEqual({ runId, status: 'stopped' })
    expect((await configure('clé suivante')).status).toBe(200)
    expect(makeProvider).toHaveBeenLastCalledWith('clé suivante', 'openai')
    expect(await waitResult(await start(), 'completed')).toMatchObject({ output: 'réponse finale' })
  })

  it('reste en cours après un événement terminal tant que la promesse du runtime est en attente', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const run = runtime.run.bind(runtime)
    vi.spyOn(runtime, 'run').mockImplementation(async (options) => {
      const value = await run(options)
      await gate
      return value
    })
    await configure()
    const runId = await start()
    await vi.waitFor(() => expect(runtime.getRunStatus(runId)).toBe('completed'))
    expect(await result(runId)).toEqual({ runId, status: 'running' })
    expect((await configure('nouvelle clé')).status).toBe(409)
    release()
    expect(await waitResult(runId, 'completed')).toEqual({ runId, status: 'completed', output: 'réponse finale' })
  })

  it('retrouve les anciens résultats persistés sans évincer les exécutions actives', async () => {
    await configure()
    complete.mockImplementationOnce(() => new Promise(() => {}))
    const active = await start()
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1))
    const ids: string[] = []
    for (let i = 0; i < 101; i++) {
      const id = await start()
      ids.push(id)
      await waitResult(id, 'completed')
    }
    expect((await result(ids[0])).status).toBe('completed')
    expect((await result(ids[1])).status).toBe('completed')
    expect((await result(active)).status).toBe('running')
    expect((await fetch(`${base}/api/runs/${active}`, { headers: { origin: 'https://exemple.fr' } })).status).toBe(403)
    expect((await fetch(`${base}/api/runs/${active}`, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    await fetch(`${base}/api/runs/${active}/stop`, { method: 'POST' })
    await waitResult(active, 'stopped')
  }, 20_000)

  it('prend en charge une clé initiale et refuse une configuration reliée à un autre runtime', () => {
    expect(new ConfigurableOpenAIProvider('clé initiale', makeProvider).configured).toBe(true)
    expect(new ConfigurableOpenAIProvider('', makeProvider).configured).toBe(false)
    expect(() => createMonitoringServer(runtime, { openAIConfig: new ConfigurableOpenAIProvider() })).toThrow()
  })

  it('pointe le client compatible DeepSeek vers son endpoint officiel', () => {
    expect(createOpenAIClient(secret, 'https://api.deepseek.com').baseURL).toBe('https://api.deepseek.com')
  })
})

describe('démarrage par défaut', () => {
  it('crée et démarre un serveur sans variable de clé', async () => {
    const oldKey = process.env.OPENAI_API_KEY
    delete process.env.OPENAI_API_KEY
    const server = createMonitoringServer()
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      expect(await (await fetch(`${base}/api/config/openai-key`)).json()).toEqual({ configured: false, provider: 'openai', model: 'gpt-4o' })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      if (oldKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = oldKey
    }
  })
})

describe('persistance SQLite', () => {
  it('refuse de lancer une exécution lorsque son enregistrement initial échoue', async () => {
    const store = new SqliteRunStore()
    const complete = vi.fn()
    const server = createMonitoringServer(new MonitoringRuntime({ name: 'fake', complete }), { store })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const agent = await (await fetch(`${base}/api/agents`, {
        method: 'POST', body: JSON.stringify({ name: 'Test', instructions: 'Répondre' }),
      })).json() as { id: string }
      vi.spyOn(store, 'saveRun').mockImplementation(() => { throw new Error('détail confidentiel') })
      const response = await fetch(`${base}/api/runs`, {
        method: 'POST', body: JSON.stringify({ agentId: agent.id, prompt: 'bonjour' }),
      })
      expect(response.status).toBe(503)
      expect(await response.text()).not.toContain('détail confidentiel')
      expect(complete).not.toHaveBeenCalled()
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      store.close()
    }
  })

  it('conserve les exécutions et événements après recréation du serveur et marque les runs interrompus', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-ia-test-'))
    const dbPath = join(dir, 'runs.db')
    const secret = 'secret-fictif-non-persistant'
    const provider: AgentModelProvider = {
      name: 'fake',
      complete: vi.fn().mockResolvedValue({ choices: [{ message: { role: 'assistant', content: 'résultat enregistré' } }] }),
    }
    const config = new ConfigurableOpenAIProvider(secret, () => provider)
    let store = new SqliteRunStore(dbPath)
    let server = createMonitoringServer(new MonitoringRuntime(config), { store })
    const startServer = async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }
    const closeServer = async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      store.close()
    }
    try {
      let base = await startServer()
      const created = await fetch(`${base}/api/agents`, {
        method: 'POST', body: JSON.stringify({ name: 'Test', instructions: 'Répondre' }),
      })
      const { id: agentId } = await created.json() as { id: string }
      const started = await fetch(`${base}/api/runs`, {
        method: 'POST', body: JSON.stringify({ agentId, prompt: 'bonjour' }),
      })
      const { runId } = await started.json() as { runId: string }
      await vi.waitFor(async () => {
        expect(await (await fetch(`${base}/api/runs/${runId}`)).json()).toMatchObject({ status: 'completed', output: 'résultat enregistré' })
      })
      const eventsBefore = await (await fetch(`${base}/api/events?runId=${runId}`)).json() as Array<{ id: string; type: string }>
      expect(eventsBefore.map((event) => event.type)).toContain('run.completed')
      const interruptedId = crypto.randomUUID()
      const pausedId = crypto.randomUUID()
      store.saveRun({ runId: interruptedId, status: 'running' })
      store.saveRun({ runId: pausedId, status: 'paused' })
      await closeServer()
      expect(readFileSync(dbPath).includes(Buffer.from(secret))).toBe(false)

      store = new SqliteRunStore(dbPath)
      server = createMonitoringServer(new MonitoringRuntime(provider), { store })
      base = await startServer()
      expect(await (await fetch(`${base}/api/runs/${runId}`)).json()).toEqual({ runId, status: 'completed', output: 'résultat enregistré' })
      expect(await (await fetch(`${base}/api/events?runId=${runId}`)).json()).toEqual(eventsBefore)
      expect(await (await fetch(`${base}/api/events?runId=${runId}&limit=1`)).json()).toEqual(eventsBefore.slice(0, 1))
      for (const id of [interruptedId, pausedId]) {
        expect(await (await fetch(`${base}/api/runs/${id}`)).json()).toEqual({
          runId: id, status: 'failed', error: 'Exécution interrompue par un redémarrage.',
        })
      }
      expect(await (await fetch(`${base}/api/agents`)).json()).toEqual([])
    } finally {
      if (server.listening) await closeServer()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})