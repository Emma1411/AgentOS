import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Agent, MonitoringRuntime, createOpenAIClient, OpenAIModelProvider, type InMemoryRuntimeEventStore } from '@agent-ia/agents'
import type { AddressInfo } from 'node:net'
import { pathToFileURL } from 'node:url'

const MAX_BODY_BYTES = 16_384

export function createMonitoringServer(runtime: MonitoringRuntime) {
  return createServer(async (request, response) => {
    setCommonHeaders(response)
    const host = request.headers.host ?? ''
    const origin = request.headers.origin
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) || (origin && origin !== `http://${host}`)) {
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
      const entry = runtime.registerAgent(id, new Agent({ name: name.trim(), instructions: instructions.trim(), model }))
      sendJson(response, 201, { id: entry.id, name: entry.agent.name, model: entry.agent.model, status: entry.status })
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/events') {
      const limitValue = Number(url.searchParams.get('limit') ?? 100)
      const limit = Number.isFinite(limitValue) ? Math.min(Math.max(1, Math.floor(limitValue)), 500) : 100
      sendJson(response, 200, runtime.eventStore.list({ runId: url.searchParams.get('runId') ?? undefined, limit }))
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
      const runId = crypto.randomUUID()
      const boundedMaxTurns = typeof maxTurns === 'number' && Number.isFinite(maxTurns)
        ? Math.min(Math.max(1, Math.floor(maxTurns)), 12)
        : 8
      void runtime.run({
        agentId,
        runId,
        messages: [{ role: 'user', content: prompt.trim() }],
        maxTurns: boundedMaxTurns,
      }).catch(() => undefined)
      sendJson(response, 202, { runId, status: 'running' })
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
}

function setCommonHeaders(response: ServerResponse): void {
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('x-content-type-options', 'nosniff')
  response.setHeader('cache-control', 'no-store')
}

function sendJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode).end(JSON.stringify(body))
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
    response.write(`id: ${event.id}\nevent: runtime\ndata: ${JSON.stringify(event)}\n\n`)
  }
  const unsubscribe = store.subscribe((event) => {
    response.write(`id: ${event.id}\nevent: runtime\ndata: ${JSON.stringify(event)}\n\n`)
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

export async function listenOnLoopback(server = createMonitoringServer(createRuntime())): Promise<AddressInfo> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(Number(process.env.PORT ?? 8787), '127.0.0.1', resolve)
  })
  return server.address() as AddressInfo
}

function createRuntime(): MonitoringRuntime {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY est nécessaire pour démarrer le serveur de supervision.')
  }
  return new MonitoringRuntime(new OpenAIModelProvider(createOpenAIClient()))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void listenOnLoopback().then((address) => {
    console.info(`Agent IA Monitor disponible sur http://127.0.0.1:${address.port}`)
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Impossible de démarrer le serveur.')
    process.exitCode = 1
  })
}
