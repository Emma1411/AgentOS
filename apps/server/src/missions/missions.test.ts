import { Agent, MonitoringRuntime, type AgentModelProvider } from '@agentflow/agents'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MissionService, parsePlan } from './missions.js'
import { OrganizationService } from '../organization/organization.js'
import { SqliteRunStore } from '../persistence/run-store.js'
import { toolCatalog } from '../extensions/tools.js'

let store: SqliteRunStore
afterEach(() => store.close())

const plan = JSON.stringify({ tasks: [
  { key: 't1', agentId: 'dev', description: 'code', dependsOn: [] },
  { key: 't2', agentId: 'qa', description: 'teste', dependsOn: [] },
] })

/** Faux modèle : aucun appel réseau. */
function setup(failing?: string) {
  store = new SqliteRunStore()
  const prompts: string[] = []
  const provider: AgentModelProvider = {
    name: 'fake',
    complete: async ({ agent, history }) => {
      if (agent.name === failing) throw new Error('panne')
      const prompt = String(history[0]?.content)
      prompts.push(prompt)
      const content = prompt.startsWith('Découpe') ? plan : `ok ${agent.name}`
      return {
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      } as never
    },
  }
  const runtime = new MonitoringRuntime(provider)
  const organization = new OrganizationService(store.connection)
  const { id } = organization.createWorkspace('A')
  for (const name of ['ceo', 'dev', 'qa']) {
    store.saveAgent({ id: name, name, instructions: 'x', model: 'm' })
    runtime.registerAgent(name, new Agent({ name }))
    organization.saveProfile(id, name, { role: name })
  }
  return { workspaceId: id, service: new MissionService(store, runtime), prompts }
}

async function runMission(failing?: string, budget?: object) {
  const { workspaceId, service } = setup(failing)
  const { id } = service.create(workspaceId, { objective: 'livrer', coordinatorId: 'ceo', budget })
  service.start(workspaceId, id)
  await service.wait(id)
  return service.get(workspaceId, id)
}

describe('missions', () => {
  it('planifie, délègue et synthétise', async () => {
    const mission = await runMission()
    expect(mission.status).toBe('completed')
    expect(mission.result).toBe('ok ceo')
    expect(mission.consumption.tokens).toBe(40)
  })

  it('demande une synthèse sans nouvelle approbation', async () => {
    const { workspaceId, service, prompts } = setup()
    const { id } = service.create(workspaceId, { objective: 'livrer', coordinatorId: 'ceo' })
    service.start(workspaceId, id)
    await service.wait(id)
    expect(prompts.at(-1)).toContain('La mission est déjà approuvée et terminée : ne demande aucune approbation ni confirmation.')
  })

  it('signale un échec partiel', async () => {
    const mission = await runMission('qa')
    expect(mission.status).toBe('partial')
    expect(mission.tasks.map((t) => t.status)).toEqual(['completed', 'failed'])
    expect(mission.tasks[1].attempts).toBe(2)
  })

  it('arrête la mission quand le budget est dépassé', async () => {
    const mission = await runMission(undefined, { maxTotalTokens: 15 })
    expect(mission.status).toBe('failed')
    expect(mission.error).toContain('tokens')
  })

  it('transmet le contexte et conserve les livrables créés par une tâche', async () => {
    store = new SqliteRunStore()
    const outputDir = mkdtempSync(join(tmpdir(), 'mission-output-'))
    const provider: AgentModelProvider = {
      name: 'fake',
      complete: async ({ agent, history }) => {
        const prompt = String(history[0]?.content)
        if (prompt.startsWith('Découpe')) return {
          choices: [{ message: { role: 'assistant', content: JSON.stringify({ tasks: [
            { key: 't1', agentId: 'dev', description: 'créer le rapport', dependsOn: [] },
          ] }) } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        } as never
        if (agent.name === 'dev' && !history.some((message) => message.role === 'tool')) return {
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{
            id: 'create-1', type: 'function', function: { name: 'create_file', arguments: JSON.stringify({ path: 'rapport.txt', content: 'contenu' }) },
          }] } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        } as never
        return {
          choices: [{ message: { role: 'assistant', content: `ok ${agent.name}` } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        } as never
      },
    }
    const runtime = new MonitoringRuntime(provider)
    const organization = new OrganizationService(store.connection)
    const workspaceId = organization.createWorkspace('A').id
    for (const name of ['ceo', 'dev']) {
      store.saveAgent({ id: name, name, instructions: 'x', model: 'm', tools: name === 'dev' ? ['create_file'] : [] })
      const agent = new Agent({ name })
      if (name === 'dev') agent.functions = toolCatalog({ outputDir }).filter(({ name: toolName }) => toolName === 'create_file')
      runtime.registerAgent(name, agent)
      organization.saveProfile(workspaceId, name, { role: name })
      store.replaceToolPolicies(name, [{ toolName: 'create_file', decision: 'allow' }])
    }
    const service = new MissionService(store, runtime)
    const mission = service.create(workspaceId, { objective: 'rapport', coordinatorId: 'ceo' })
    service.start(workspaceId, mission.id)
    await service.wait(mission.id)
    const completed = service.get(workspaceId, mission.id)
    expect(completed.status).toBe('completed')
    expect(completed.files).toEqual([{ path: 'rapport.txt', size: 7 }])
    expect(readFileSync(join(outputDir, workspaceId, mission.id, 'rapport.txt'), 'utf8')).toBe('contenu')
    rmSync(outputDir, { recursive: true, force: true })
  })

  it('annule une mission en cours', async () => {
    const { workspaceId, service } = setup()
    const { id } = service.create(workspaceId, { objective: 'x', coordinatorId: 'ceo' })
    service.start(workspaceId, id)
    service.cancel(workspaceId, id)
    await service.wait(id)
    expect(service.get(workspaceId, id).status).toBe('cancelled')
  })

  it('refuse un plan hors du workspace ou avec une dépendance future', () => {
    store = new SqliteRunStore()
    expect(() => parsePlan(plan, new Set(['dev']))).toThrow('invalide')
    const cycle = '{"tasks":[{"key":"a","agentId":"dev","description":"x","dependsOn":["a"]}]}'
    expect(() => parsePlan(cycle, new Set(['dev']))).toThrow('invalide')
  })
})