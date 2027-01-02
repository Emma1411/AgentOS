import { Agent, MonitoringRuntime, type AgentModelProvider } from '@agentflow/agents'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OrganizationService } from '../organization/organization.js'
import { SqliteRunStore } from '../persistence/run-store.js'
import { handleMissions, MissionError, MissionService, type Task } from './missions.js'

let store: SqliteRunStore
let service: MissionService
afterEach(() => { service.shutdown(); store.close() })

function setup(concurrency = 0) {
  store = new SqliteRunStore()
  const prompts: string[] = []
  const provider: AgentModelProvider = { name: 'fake', complete: async ({ history }) => {
    prompts.push(String(history[0]?.content))
    return { choices: [{ message: { role: 'assistant', content: 'nouveau résultat' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } as never
  } }
  const runtime = new MonitoringRuntime(provider)
  const org = new OrganizationService(store.connection)
  const workspaceId = org.createWorkspace('A').id
  for (const id of ['ceo', 'dev']) {
    store.saveAgent({ id, name: id, instructions: 'x', model: 'm' })
    runtime.registerAgent(id, new Agent({ name: id }))
    org.saveProfile(workspaceId, id, { role: id })
  }
  let ready = true
  service = new MissionService(store, runtime, { ready: () => ready, begin: () => {}, end: () => {} }, concurrency)
  const task = (key: string, dependsOn: string[] = []): Task => ({ key, agentId: 'dev', description: key, dependsOn, status: 'completed', attempts: 2, runIds: ['ancien'], result: `ancien ${key}` })
  const mission = service.create(workspaceId, { objective: 'x', coordinatorId: 'ceo' }, [task('a'), task('b', ['a']), task('c', ['b']), task('d')])
  const update = (patch: object) => {
    const current = service.get(workspaceId, mission.id)
    store.connection.prepare('UPDATE missions SET data = ? WHERE id = ?').run(JSON.stringify({ ...current, ...patch }), mission.id)
  }
  return { workspaceId, id: mission.id, update, prompts, setReady: (value: boolean) => { ready = value } }
}

describe('relance sélective', () => {
  it('réinitialise la fermeture transitive sans modifier les autres tâches ni le budget consommé', () => {
    const { workspaceId, id, update } = setup()
    const original = service.get(workspaceId, id)
    original.tasks[1] = { ...original.tasks[1], status: 'skipped', notNeeded: true, replaced: true, sideEffect: 'write', error: 'erreur' }
    update({ status: 'partial', tasks: original.tasks, consumption: { tokens: 42, toolCalls: 2 }, result: 'ancienne synthèse', error: 'erreur', unverifiedSources: ['x'] })
    const next = service.rerun(workspaceId, id, 'a')
    expect(next.status).toBe('queued')
    expect(next.consumption).toEqual({ tokens: 42, toolCalls: 2 })
    expect(next.tasks.slice(0, 3)).toEqual(expect.arrayContaining(['a', 'b', 'c'].map((key) => expect.objectContaining({ key, status: 'pending', attempts: 0, runIds: ['ancien'] }))))
    expect(next.tasks[1]).not.toHaveProperty('sideEffect')
    expect(next.tasks[1]).not.toHaveProperty('notNeeded')
    expect(next.tasks[1]).not.toHaveProperty('replaced')
    expect(next.tasks[1]).not.toHaveProperty('error')
    expect(next.tasks[0]).not.toHaveProperty('result')
    expect(next.tasks[3]).toEqual(original.tasks[3])
    expect(next).not.toHaveProperty('result')
    expect(next).not.toHaveProperty('error')
  })

  it('vérifie état, existence et fournisseur avant toute modification', () => {
    const { workspaceId, id, update, setReady } = setup()
    expect(() => service.rerun(workspaceId, id, 'a')).toThrowError(expect.objectContaining({ status: 409 }))
    update({ status: 'failed' })
    expect(() => service.rerun(workspaceId, id, 'absent')).toThrowError(expect.objectContaining({ status: 404 }))
    setReady(false)
    expect(() => service.rerun(workspaceId, id, 'a')).toThrowError(expect.objectContaining({ status: 503 }))
    expect(service.get(workspaceId, id).status).toBe('failed')
    expect(() => service.rerun('autre', id, 'a')).toThrow(MissionError)
  })

  it('exécute les tâches concernées puis synthétise', async () => {
    const { workspaceId, id, update, prompts } = setup(1)
    update({ status: 'completed' })
    service.rerun(workspaceId, id, 'b')
    await service.wait(id)
    const result = service.get(workspaceId, id)
    expect(result.status).toBe('completed')
    expect(result.tasks.map((t) => t.result)).toEqual(['ancien a', 'nouveau résultat', 'nouveau résultat', 'ancien d'])
    expect(prompts).toHaveLength(3)
  })

  it('expose la route JSON et ses erreurs', async () => {
    const { workspaceId, id, update } = setup()
    update({ status: 'completed' })
    const send = vi.fn()
    const http = { readJson: async () => ({}), send }
    const response = {} as ServerResponse
    const path = `/api/workspaces/${workspaceId}/missions/${id}/tasks/a/rerun`
    const request = (contentType?: string) => ({ method: 'POST', headers: contentType ? { 'content-type': contentType } : {} }) as IncomingMessage
    expect(await handleMissions(request(), response, path, service, http)).toBe(true)
    expect(send.mock.lastCall?.[1]).toBe(415)
    await handleMissions(request('application/json'), response, path.replace('/a/', '/absent/'), service, http)
    expect(send.mock.lastCall?.[1]).toBe(404)
    await handleMissions(request('application/json'), response, path, service, http)
    expect(send.mock.lastCall?.[1]).toBe(202)
    await handleMissions(request('application/json'), response, path, service, http)
    expect(send.mock.lastCall?.[1]).toBe(409)
  })
})
