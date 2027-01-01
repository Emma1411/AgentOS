import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { MonitoringRuntime, type AgentModelProvider } from '@agentflow/agents'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { localApiProxy } from '../apps/dashboard/vite.config.js'
import { SqliteRunStore } from '../apps/server/src/persistence/run-store.js'
import { createMonitoringServer } from '../apps/server/src/server.js'

// The parent supplies a fresh directory, never a path from the environment.
const directory = process.argv[2]
if (!directory || !process.send) throw new Error('E2E helper requires an isolated directory and IPC')
const dashboard = fileURLToPath(new URL('../apps/dashboard/', import.meta.url))
const store = new SqliteRunStore(join(directory, 'e2e.sqlite'))
const provider: AgentModelProvider = {
  name: 'e2e-fake',
  async complete({ agent, history }) {
    if (agent.name !== 'Agent navigateur' || history[0]?.content !== 'Quelle est la réponse de test ?') {
      throw new Error('Requête inattendue au faux fournisseur')
    }
    return {
      id: 'e2e-completion', object: 'chat.completion', created: 0, model: 'e2e-model',
      choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content: 'Réponse du fournisseur de test.', refusal: null } }],
      usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 },
    }
  },
}
const denyExternalFetch: typeof fetch = async () => { throw new Error('External provider access is disabled in E2E') }
const backend = createMonitoringServer(new MonitoringRuntime(provider), { store, modelFetch: denyExternalFetch })
let vite: ViteDevServer | undefined
let closing = false

async function close(): Promise<void> {
  if (closing) return
  closing = true
  try {
    await vite?.close()
  } finally {
    backend.closeAllConnections()
    await new Promise<void>((done, reject) => backend.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
      else done()
    }))
    store.close()
  }
}

async function main(): Promise<void> {
  await new Promise<void>((done, reject) => {
    backend.once('error', reject)
    backend.listen(0, '127.0.0.1', done)
  })
  const backendPort = (backend.address() as AddressInfo).port
  vite = await createViteServer({
    configFile: false,
    envFile: false,
    root: dashboard,
    cacheDir: resolve(directory, 'vite-cache'),
    plugins: [react()],
    server: {
      host: '127.0.0.1', port: 0, strictPort: true,
      proxy: { '/api': localApiProxy(`http://127.0.0.1:${backendPort}`) },
    },
  })
  await vite.listen()
  const port = (vite.httpServer!.address() as AddressInfo).port
  process.send!({ origin: `http://127.0.0.1:${port}` })
}

process.on('message', (message) => {
  if (message === 'shutdown') void close().then(() => process.exit(0), (error) => { console.error(error); process.exit(1) })
})
process.on('disconnect', () => { void close().then(() => process.exit(0), () => process.exit(1)) })
main().catch(async (error: unknown) => {
  console.error(error)
  try { await close() } catch (cleanupError) { console.error(cleanupError) }
  process.exit(1)
})