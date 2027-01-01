import { describe, expect, it, vi } from 'vitest'
import { MonitoringRuntime } from '@agentflow/agents'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteRunStore } from './run-store.js'
import { createMonitoringServer } from '../server.js'

describe('SQLite memory adapter', () => {
  it('conserves JSON values across reopening and isolates scopes and keys', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-ia-memory-'))
    const path = join(dir, 'memory.db')
    let store = new SqliteRunStore(path)
    try {
      await store.set('agent:a', 'fact', { facts: ['bonjour'], nested: { count: 1 } })
      await store.set('agent:b', 'fact', null)
      await store.set('agent:a', 'other', false)
      const read = await store.get('agent:a', 'fact') as { facts: string[] }
      read.facts.push('mutation')
      store.close()
      store = new SqliteRunStore(path)
      expect(await store.get('agent:a', 'fact')).toEqual({ facts: ['bonjour'], nested: { count: 1 } })
      expect(await store.get('agent:b', 'fact')).toBeNull()
      expect(await store.get('agent:a', 'other')).toBe(false)
      await store.set('agent:a', 'fact', ['updated'])
      await store.delete('agent:b', 'fact')
      await store.delete('agent:b', 'fact')
      expect(await store.get('agent:b', 'fact')).toBeUndefined()
      expect(await store.get('agent:a', 'fact')).toEqual(['updated'])
    } finally {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects invalid identifiers and values without overwriting existing data', async () => {
    const store = new SqliteRunStore()
    try {
      await store.set('global', 'key', 'original')
      const cyclic: { self?: unknown } = {}
      cyclic.self = cyclic
      for (const value of [undefined, { nested: undefined }, NaN, Infinity, 1n, cyclic, 'é'.repeat(6_001)]) {
        await expect(store.set('global', 'key', value)).rejects.toThrow()
      }
      for (const identifier of ['', '../secret', 'a/b', 'x'.repeat(129)]) {
        await expect(store.set(identifier, 'key', 'value')).rejects.toThrow()
        await expect(store.get('global', identifier)).rejects.toThrow()
        await expect(store.delete(identifier, 'key')).rejects.toThrow()
      }
      expect(await store.get('global', 'key')).toBe('original')
    } finally {
      store.close()
    }
  })
})

describe('local memory API', () => {
  it('persists values across server restarts and uses the runtime memory adapter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-ia-memory-api-'))
    const dbPath = join(dir, 'memory.db')
    let store = new SqliteRunStore(dbPath)
    const provider = { name: 'fake', complete: vi.fn() }
    let runtime = new MonitoringRuntime(provider, undefined, store)
    let server = createMonitoringServer(runtime, { store })
    const start = async () => {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    }
    const close = async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      store.close()
    }
    try {
      let base = await start()
      const path = '/api/memory?scope=agent%3Aa&key=profile'
      const put = (value: unknown) => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ value }) })
      expect((await fetch(`${base}${path}`, put({ language: 'fr' }))).status).toBe(200)
      expect(await runtime.memory.get('agent:a', 'profile')).toEqual({ language: 'fr' })
      await runtime.memory.set('agent:b', 'profile', null)
      await close()
      store = new SqliteRunStore(dbPath)
      runtime = new MonitoringRuntime(provider, undefined, store)
      server = createMonitoringServer(runtime, { store })
      base = await start()
      expect(await (await fetch(`${base}${path}`)).json()).toEqual({ scope: 'agent:a', key: 'profile', value: { language: 'fr' } })
      expect(await (await fetch(`${base}/api/memory?scope=agent%3Ab&key=profile`)).json()).toEqual({ scope: 'agent:b', key: 'profile', value: null })
      expect((await fetch(`${base}${path}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } })).status).toBe(204)
      expect((await fetch(`${base}${path}`)).status).toBe(404)
      expect((await fetch(`${base}/api/memory?scope=agent%3Ab&key=profile`)).status).toBe(200)
    } finally {
      if (server.listening) await close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('validates input, prevents cross-origin writes and masks storage failures', async () => {
    const store = new SqliteRunStore()
    const server = createMonitoringServer(undefined, { store })
    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const url = `${base}/api/memory?scope=global&key=fact`
      const json = (body: string) => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body })
      expect((await fetch(`${base}/api/memory?scope=../bad&key=fact`)).status).toBe(400)
      expect((await fetch(`${base}/api/memory?scope=global&scope=other&key=fact`)).status).toBe(400)
      expect((await fetch(url, { method: 'PUT', body: '{}' })).status).toBe(415)
      expect((await fetch(url, json('{}'))).status).toBe(400)
      expect((await fetch(url, json('{"value":1e999}'))).status).toBe(400)
      expect((await fetch(url, json(JSON.stringify({ value: 'x'.repeat(12_001) })))).status).toBe(400)
      expect((await fetch(url, { ...json('{"value":1}'), headers: { 'content-type': 'application/json', origin: 'https://example.com' } })).status).toBe(403)
      expect((await fetch(url, json('{"value":1}'))).status).toBe(200)
      expect(await store.get('global', 'fact')).toBe(1)
      vi.spyOn(store, 'get').mockRejectedValueOnce(new Error('private storage detail'))
      const failed = await fetch(url)
      expect(failed.status).toBe(503)
      expect(await failed.text()).not.toContain('private storage detail')
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
      store.close()
    }
  })
})