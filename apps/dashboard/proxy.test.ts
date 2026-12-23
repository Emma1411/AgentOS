// @vitest-environment node
import { createServer as createHttpServer, get, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createServer as createViteServer, type ViteDevServer } from 'vite'
import { afterEach, describe, expect, it } from 'vitest'
import { localApiProxy } from './vite.config'

describe('local dashboard proxy', () => {
  let backend: Server | undefined
  let vite: ViteDevServer | undefined

  afterEach(async () => {
    await vite?.close()
    if (backend) {
      backend.closeAllConnections()
      await new Promise<void>((resolve, reject) => backend!.close((error) => error ? reject(error) : resolve()))
    }
    backend = undefined
    vite = undefined
  })

  it('proxies same-origin requests and streams but rejects hostile origins and hosts', async () => {
    const calls: string[] = []
    backend = createHttpServer((request, response) => {
      calls.push(request.url ?? '')
      response.setHeader('content-type', request.url === '/api/events/stream' ? 'text/event-stream' : 'application/json')
      if (request.url === '/api/events/stream') response.end('event: runtime\ndata: {"id":"1"}\n\n')
      else response.end(JSON.stringify({ host: request.headers.host, origin: request.headers.origin }))
    })
    await new Promise<void>((resolve) => backend!.listen(0, '127.0.0.1', resolve))
    const target = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`
    vite = await createViteServer({
      configFile: false,
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { host: '127.0.0.1', proxy: { '/api': localApiProxy(target) } },
    })
    await vite.listen(0)
    const origin = `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`

    const response = await fetch(`${origin}/api/agents`, { method: 'POST', headers: { origin } })
    expect(await response.json()).toEqual({ host: new URL(target).host, origin: target })
    expect(await (await fetch(`${origin}/api/events/stream`)).text()).toContain('event: runtime')
    expect((await fetch(`${origin}/api/runs`, { method: 'POST', headers: { origin: 'https://evil.example' } })).status).toBe(403)
    expect((await fetch(`${origin}/api/runs`, { method: 'POST' })).status).toBe(403)
    expect((await fetch(`${origin}/api/runs`, { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(`${origin}/api/health`, { headers: { host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode) }).on('error', reject)
    })
    expect(status).toBe(403)
    expect(calls).toEqual(['/api/agents', '/api/events/stream'])
  })

  it('does not allow a nonlocal proxy target', () => {
    expect(() => localApiProxy('https://example.com')).toThrow('loopback')
  })
})