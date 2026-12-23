import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Agent, BudgetExceededError, MonitoringRuntime, createOpenAIClient, OpenAIModelProvider, type AgentModelProvider, type InMemoryRuntimeEventStore, type MonitoringRuntimeEvent, type RunBudget } from '@agent-ia/agents'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'
import { SqliteRunStore, type StoredRun } from './run-store.js'

const MAX_BODY_BYTES = 16_384
const MAX_KEY_BYTES = 4_096
const MAX_FINISHED_RUNS = 100
export type ModelProviderId = 'openai' | 'deepseek'
const DEFAULT_MODELS: Record<ModelProviderId, string> = { openai: 'gpt-4o', deepseek: 'deepseek-flash' }
export interface ModelProviderConfiguration {
  apiKey: string
  provider: ModelProviderId
  model: string
}

type RunResult = StoredRun

/** Credentials stay in process memory; validity is checked by the selected provider on use. */
export class ConfigurableOpenAIProvider implements AgentModelProvider {
  private provider?: AgentModelProvider
  private apiKey?: string
  private selectedProvider: ModelProviderId = 'openai'
  private selectedModel = DEFAULT_MODELS.openai
  private activeRuns = 0

  constructor(
    initialKey?: string,
    private readonly createProvider: (key: string, provider: ModelProviderId) => AgentModelProvider = (key, provider) =>
      new OpenAIModelProvider(createOpenAIClient(key, provider === 'deepseek' ? 'https://api.deepseek.com' : undefined)),
    initialSettings?: { provider?: ModelProviderId; model?: string },
  ) {
    if (initialSettings?.provider === 'deepseek') this.selectedProvider = 'deepseek'
    this.selectedModel = initialSettings?.model?.trim() || DEFAULT_MODELS[this.selectedProvider]
    if (validKey(initialKey)) this.provider = this.createProvider(initialKey, this.selectedProvider)
    if (validKey(initialKey)) this.apiKey = initialKey
  }

  get name(): string { return this.selectedProvider }
  get configured(): boolean { return this.provider !== undefined }
  get model(): string { return this.selectedModel }

  publicConfiguration(): { configured: boolean; provider: ModelProviderId; model: string } {
    return { configured: this.configured, provider: this.selectedProvider, model: this.selectedModel }
  }

  configure(configuration: Omit<ModelProviderConfiguration, 'apiKey'> & { apiKey?: string }): boolean {
    if (this.activeRuns > 0) return false
    const apiKey = configuration.apiKey ?? this.apiKey
    if (!validKey(apiKey)) throw new Error('API key is required')
    const nextProvider = this.createProvider(apiKey, configuration.provider)
    this.provider = nextProvider
    this.apiKey = apiKey
    this.selectedProvider = configuration.provider
    this.selectedModel = configuration.model.trim()
    return true
  }

  setKey(key: string): boolean {
    return this.configure({ apiKey: key, provider: this.selectedProvider, model: this.selectedModel })
  }

  beginRun(): void { this.activeRuns += 1 }
  endRun(): void { this.activeRuns -= 1 }

  complete(options: Parameters<AgentModelProvider['complete']>[0]): ReturnType<AgentModelProvider['complete']> {
    if (!this.provider) return Promise.reject(new Error('Provider not configured'))
    return this.provider.complete(options)
  }
}

export function createMonitoringServer(
  runtime: MonitoringRuntime = createRuntime(),
  options: { openAIConfig?: ConfigurableOpenAIProvider; store?: SqliteRunStore } = {},
) {
  const config = options.openAIConfig ?? (runtime.provider instanceof ConfigurableOpenAIProvider ? runtime.provider : undefined)
  if (config && runtime.provider !== config) throw new Error('Le fournisseur configurable doit être celui du runtime.')
  const results = new Map<string, RunResult>()
  const finished = new Map<string, true>()
  const store = options.store ?? new SqliteRunStore()
  let serverClosed = false
  store.markInterrupted()
  const unsubscribe = runtime.eventStore.subscribe((event) => {
    try { store.appendEvent(safeEvent(event)) } catch { console.error('Événement non enregistré.') }
  })

  const finish = (result: RunResult): void => {
    results.set(result.runId, result)
    finished.set(result.runId, true)
    if (finished.size > MAX_FINISHED_RUNS) {
      const oldest = finished.keys().next().value
      if (oldest !== undefined) {
        finished.delete(oldest)
        results.delete(oldest)
      }
    }
    config?.endRun()
    if (!serverClosed) {
      try { store.saveRun(result) } catch { console.error('Exécution non enregistrée.') }
    }
  }

  const server = createServer(async (request, response) => {
    setCommonHeaders(response)
    const host = request.headers.host ?? ''
    const origin = request.headers.origin
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) || (origin && origin !== `http://${host}`) || request.headers['sec-fetch-site'] === 'cross-site') {
      sendJson(response, 403, { error: 'Origine ou hôte interdit.' })
      return
    }
    const url = new URL(request.url ?? '/', 'http://localhost')

    if (request.method === 'OPTIONS') {
      response.writeHead(204).end()
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/health') {
      sendJson(response, 200, { status: 'ok', provider: runtime.provider.name })
      return
    }

    if (config && (url.pathname === '/api/config/openai-key' || url.pathname === '/api/config/model-provider')) {
      if (request.method === 'GET') {
        sendJson(response, 200, config.publicConfiguration())
        return
      }
      if (request.method === 'POST') {
        if (!/^application\/json\s*(?:;|$)/i.test(request.headers['content-type'] ?? '')) {
          sendJson(response, 415, { error: 'Le type de contenu doit être application/json.' })
          return
        }
        const body = await readJson(request, response)
        if (!body) return
        const provider = body.provider ?? 'openai'
        const model = body.model ?? DEFAULT_MODELS[provider as ModelProviderId]
        if ((body.apiKey !== undefined && !validKey(body.apiKey)) || (provider !== 'openai' && provider !== 'deepseek') || typeof model !== 'string' || !model.trim() || model.trim().length > 120 || /[\r\n]/.test(model)) {
          sendJson(response, 400, { error: 'Le fournisseur, la clé ou le modèle est invalide.' })
          return
        }
        try {
          const previous = config.publicConfiguration()
          if (!config.configure({ ...(body.apiKey === undefined ? {} : { apiKey: body.apiKey as string }), provider, model: model.trim() })) {
            sendJson(response, 409, { error: 'La clé ne peut pas être modifiée pendant une exécution.' })
            return
          }
          for (const entry of runtime.listAgents()) {
            if (entry.agent.model === previous.model) entry.agent.model = model.trim()
          }
        } catch {
          sendJson(response, 400, { error: 'Impossible de configurer le fournisseur.' })
          return
        }
        sendJson(response, 200, { configured: true })
        return
      }
    }

    if (request.method === 'GET' && url.pathname === '/api/agents') {
      sendJson(response, 200, runtime.listAgents().map(({ id, agent, status, updatedAt }) => ({
        id,
        name: agent.name,
        model: agent.model,
        status,
        updatedAt,
      })))
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/agents') {
      const body = await readJson(request, response)
      if (!body) return
      const { name, instructions, model } = body
      if (typeof name !== 'string' || name.trim().length < 1 || name.length > 80) {
        sendJson(response, 400, { error: 'Le nom doit contenir entre 1 et 80 caractères.' })
        return
      }
      if (typeof instructions !== 'string' || instructions.trim().length < 1 || instructions.length > 8_000) {
        sendJson(response, 400, { error: 'Les instructions doivent contenir entre 1 et 8 000 caractères.' })
        return
      }
      if (model !== undefined && (typeof model !== 'string' || model.length > 120)) {
        sendJson(response, 400, { error: 'Le modèle est invalide.' })
        return
      }
      const id = crypto.randomUUID()
      const entry = runtime.registerAgent(id, new Agent({ name: name.trim(), instructions: instructions.trim(), model: model ?? config?.model }))
      sendJson(response, 201, { id: entry.id, name: entry.agent.name, model: entry.agent.model, status: entry.status })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/events') {
      const limitValue = Number(url.searchParams.get('limit') ?? 100)
      const limit = Number.isFinite(limitValue) ? Math.min(Math.max(1, Math.floor(limitValue)), 500) : 100
      try {
        sendJson(response, 200, store.listEvents(url.searchParams.get('runId') ?? undefined, limit))
      } catch {
        sendJson(response, 503, { error: 'Historique des événements indisponible.' })
      }
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/events/stream') {
      openEventStream(response, runtime.eventStore)
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/runs') {
      const body = await readJson(request, response)
      if (!body) return
      const { agentId, prompt, maxTurns } = body
      if (typeof agentId !== 'string' || !runtime.getAgent(agentId)) {
        sendJson(response, 404, { error: 'Agent introuvable.' })
        return
      }
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8_000) {
        sendJson(response, 400, { error: 'Le message doit contenir entre 1 et 8 000 caractères.' })
        return
      }
      const budget = parseRunBudget(body.budget)
      if (body.budget !== undefined && budget === null) {
        sendJson(response, 400, { error: 'Le budget d’exécution est invalide.' })
        return
      }
      if (config && !config.configured) {
        sendJson(response, 503, { error: 'Configurez une clé OpenAI avant de lancer une exécution.' })
        return
      }
      const runId = crypto.randomUUID()
      const boundedMaxTurns = typeof maxTurns === 'number' && Number.isFinite(maxTurns)
        ? Math.min(Math.max(1, Math.floor(maxTurns)), 12)
        : 8
      try {
        store.saveRun({ runId, status: 'running' })
      } catch {
        sendJson(response, 503, { error: 'Enregistrement de l’exécution impossible.' })
        return
      }
      results.set(runId, { runId, status: 'running' })
      config?.beginRun()
      void runtime.run({
        agentId,
        runId,
        messages: [{ role: 'user', content: prompt.trim() }],
        maxTurns: boundedMaxTurns,
        ...(budget ? { budget } : {}),
      }).then((result) => {
        const last: unknown = result.messages.at(-1)
        const output = result.status === 'completed' && isRecord(last) && last.role === 'assistant' && typeof last.content === 'string' && (!Array.isArray(last.tool_calls) || last.tool_calls.length === 0)
          ? last.content : undefined
        finish({ runId, status: result.status, ...(output === undefined ? {} : { output }) })
      }, (error: unknown) => {
        finish({
          runId,
          status: 'failed',
          error: safeError(error),
          ...(error instanceof BudgetExceededError ? { limit: error.limit } : {}),
        })
      })
      sendJson(response, 202, { runId, status: 'running' })
      return
    }

    const runLookup = url.pathname.match(/^\/api\/runs\/([a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12})$/i)
    if (request.method === 'GET' && runLookup) {
      let result: RunResult | undefined
      try {
        result = results.get(runLookup[1]) ?? store.getRun(runLookup[1])
      } catch {
        sendJson(response, 503, { error: 'Historique des exécutions indisponible.' })
        return
      }
      if (!result) {
        sendJson(response, 404, { error: 'Exécution introuvable.' })
      } else if (result.status === 'running') {
        // A terminal event may precede settlement of runtime.run().
        sendJson(response, 200, { runId: result.runId, status: runtime.getRunStatus(result.runId) === 'paused' ? 'paused' : 'running' })
      } else {
        sendJson(response, 200, result)
      }
      return
    }

    const runAction = url.pathname.match(/^\/api\/runs\/([a-f\d-]+)\/(pause|resume|stop)$/i)
    if (request.method === 'POST' && runAction) {
      const [, runId, action] = runAction
      const succeeded = action === 'pause'
        ? runtime.pauseRun(runId)
        : action === 'resume'
          ? runtime.resumeRun(runId)
          : runtime.stopRun(runId)
      sendJson(response, succeeded ? 200 : 409, {
        status: runtime.getRunStatus(runId) ?? 'unknown',
        ...(succeeded ? {} : { error: 'Cette exécution n’accepte pas cette action dans son état actuel.' }),
      })
      return
    }

    sendJson(response, 404, { error: 'Route introuvable.' })
  })
  server.once('close', () => {
    serverClosed = true
    unsubscribe()
    if (!options.store) store.close()
  })
  return server
}

function setCommonHeaders(response: ServerResponse): void {
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('x-content-type-options', 'nosniff')
  response.setHeader('cache-control', 'no-store')
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode).end(JSON.stringify(body))
}

function validKey(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !/[\r\n]/.test(value) && Buffer.byteLength(value, 'utf8') <= MAX_KEY_BYTES
}

function safeError(error: unknown): string {
  if (error instanceof BudgetExceededError) return `La limite d’exécution « ${error.limit} » a été atteinte.`
  if (isRecord(error)) {
    const status = error.status
    if (status === 401) return 'Le fournisseur a refusé l’authentification (401). Vérifiez la configuration.'
    if (status === 403) return 'Le fournisseur a refusé l’accès (403). Vérifiez les autorisations.'
    if (status === 429) return 'Le fournisseur a limité la requête (429). Réessayez plus tard.'
    if (typeof status === 'number' && status >= 500 && status <= 599) return 'Le service du fournisseur est indisponible. Réessayez plus tard.'
    if (typeof error.code === 'string' && ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(error.code)) {
      return 'La connexion au fournisseur a échoué. Vérifiez le réseau et réessayez.'
    }
    if (error.name === 'APIConnectionError' || error.name === 'APIConnectionTimeoutError') return 'La connexion au fournisseur a échoué. Vérifiez le réseau et réessayez.'
  }
  return 'L’exécution a échoué. Vérifiez la configuration et réessayez.'
}

function parseRunBudget(value: unknown): RunBudget | null {
  if (!isRecord(value)) return null
  const allowed: Record<keyof RunBudget, number> = {
    maxTotalTokens: 1,
    maxDurationMs: 1,
    maxToolCalls: 0,
    maxHandoffs: 0,
  }
  const parsed: RunBudget = {}
  for (const [key, min] of Object.entries(allowed)) {
    const candidate = value[key]
    if (candidate === undefined) continue
    if (typeof candidate !== 'number' || !Number.isInteger(candidate) || candidate < min) return null
    parsed[key as keyof RunBudget] = candidate
  }
  if (Object.keys(value).some((key) => !Object.hasOwn(allowed, key))) return null
  return parsed
}

function safeEvent(event: MonitoringRuntimeEvent): MonitoringRuntimeEvent {
  if (event.type !== 'run.failed') return event
  const safe = { ...event }
  delete safe.metadata
  return safe
}

async function readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.byteLength
    if (size > MAX_BODY_BYTES) {
      sendJson(response, 413, { error: 'La requête est trop volumineuse.' })
      return null
    }
    chunks.push(buffer)
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!isRecord(value)) throw new Error('Expected object')
    return value
  } catch {
    sendJson(response, 400, { error: 'Le corps doit être un objet JSON valide.' })
    return null
  }
}

function openEventStream(response: ServerResponse, store: InMemoryRuntimeEventStore): void {
  response.setHeader('content-type', 'text/event-stream; charset=utf-8')
  response.setHeader('connection', 'keep-alive')
  response.setHeader('x-accel-buffering', 'no')
  response.writeHead(200)
  for (const event of store.list({ limit: 100 }).reverse()) {
    response.write(`id: ${event.id}\nevent: runtime\ndata: ${JSON.stringify(safeEvent(event))}\n\n`)
  }
  const unsubscribe = store.subscribe((event) => {
    response.write(`id: ${event.id}\nevent: runtime\ndata: ${JSON.stringify(safeEvent(event))}\n\n`)
  })
  const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 20_000)
  response.on('close', () => {
    clearInterval(heartbeat)
    unsubscribe()
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export async function listenOnLoopback(server = createMonitoringServer()): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(process.env.PORT ?? 8787), '127.0.0.1', resolve)
  })
  return server.address() as AddressInfo
}

function createRuntime(): MonitoringRuntime {
  const provider = process.env.MODEL_PROVIDER === 'deepseek' ? 'deepseek' : 'openai'
  return new MonitoringRuntime(new ConfigurableOpenAIProvider(process.env.OPENAI_API_KEY, undefined, {
    provider,
    model: process.env.MODEL_NAME || DEFAULT_MODELS[provider],
  }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const store = new SqliteRunStore(process.env.DB_PATH ?? 'agent-ia.db')
  const server = createMonitoringServer(createRuntime(), { store })
  server.once('close', () => store.close())
  void listenOnLoopback(server).then((address) => {
    console.info(`Agent IA Monitor disponible sur http://127.0.0.1:${address.port}`)
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Impossible de démarrer le serveur.')
    process.exitCode = 1
  })
}
