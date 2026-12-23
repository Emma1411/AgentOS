import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MonitoringRuntime, type AgentModelProvider } from '@agent-ia/agents'
import type { AddressInfo } from 'node:net'
import { get, type Server } from 'node:http'
import { createMonitoringServer } from './server.js'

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