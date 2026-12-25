import { Agent, MonitoringRuntime, type AgentModelProvider } from '@agent-ia/agents'
import { afterEach, describe, expect, it } from 'vitest'
import { MissionService, parsePlan } from './missions.js'
import { OrganizationService } from '../organization/organization.js'
import { SqliteRunStore } from '../persistence/run-store.js'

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