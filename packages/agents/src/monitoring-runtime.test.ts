import { describe, expect, it, vi } from 'vitest'
import type { ChatCompletion } from 'openai/resources/chat/completions'
import { Agent, Result, type AgentFunction } from './types.js'
import {
  MonitoringRuntime,
  AgentWorkflow,
  InMemoryAgentMemory,
  InMemoryRuntimeEventStore,
  type AgentModelProvider,
} from './monitoring-runtime.js'

function completion(content: string, options: { toolCalls?: ChatCompletion['choices'][0]['message']['tool_calls']; usage?: ChatCompletion['usage'] } = {}): ChatCompletion {
  return {
    id: 'completion-id',
    object: 'chat.completion',
    created: 1,
    model: 'test-model',
    choices: [{
      index: 0,
      finish_reason: options.toolCalls ? 'tool_calls' : 'stop',
      logprobs: null,
      message: { role: 'assistant', content, refusal: null, annotations: [], tool_calls: options.toolCalls ?? [] },
    }],
    usage: options.usage ?? { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }
}

function makeRuntime(complete: AgentModelProvider['complete'], store = new InMemoryRuntimeEventStore()) {
  const provider: AgentModelProvider = { name: 'test', complete }
  return new MonitoringRuntime(provider, store)
}

describe('MonitoringRuntime', () => {
  it('registers agents and rejects duplicate or empty identifiers', () => {
    const runtime = makeRuntime(async () => completion('ok'))
    const agent = new Agent({ name: 'Helper' })

    expect(runtime.registerAgent('helper', agent).status).toBe('idle')
    expect(runtime.listAgents()).toHaveLength(1)
    expect(() => runtime.registerAgent('helper', agent)).toThrow('Agent already registered')
    expect(() => runtime.registerAgent(' ', agent)).toThrow('Agent id is required')
    expect(runtime.unregisterAgent('helper')).toBe(true)
  })

  it('runs an agent, reports token use and records lifecycle events without message content', async () => {
    const store = new InMemoryRuntimeEventStore()
    const runtime = makeRuntime(async () => completion('A private answer'), store)
    runtime.registerAgent('assistant', new Agent({ name: 'Assistant' }))

    const result = await runtime.run({
      agentId: 'assistant',
      runId: 'run-1',
      messages: [{ role: 'user', content: 'private prompt' }],
    })

    expect(result).toMatchObject({
      runId: 'run-1',
      status: 'completed',
      usage: { input: 4, output: 2, total: 6 },
      messages: [{ content: 'A private answer' }],
    })
    expect(runtime.getRunStatus('run-1')).toBe('completed')
    expect(runtime.getAgent('assistant')?.status).toBe('completed')
    const events = store.list({ runId: 'run-1' })
    expect(events.map((event) => event.type)).toContain('run.started')
    expect(events.map((event) => event.type)).toContain('run.completed')
    expect(JSON.stringify(events)).not.toContain('private prompt')
    expect(JSON.stringify(events)).not.toContain('A private answer')
  })

  it('executes tools and emits tool events before requesting the next turn', async () => {
    const func: AgentFunction = {
      name: 'lookup',
      descriptor: {
        name: 'lookup', description: 'Lookup',
        parameters: { key: { type: 'string', required: true, description: 'Key' } },
      },
      func: ({ key }) => new Result({ value: `value:${key}`, context_variables: { lookedUp: true } }),
    }
    const provider = vi.fn<AgentModelProvider['complete']>()
      .mockResolvedValueOnce(completion('', { toolCalls: [{
        id: 'call-1', type: 'function', index: 0,
        function: { name: 'lookup', arguments: '{"key":"safe"}' },
      }] }))
      .mockResolvedValueOnce(completion('done'))
    const store = new InMemoryRuntimeEventStore()
    const runtime = makeRuntime(provider, store)
    runtime.registerAgent('assistant', new Agent({ functions: [func] }))

    const result = await runtime.run({ agentId: 'assistant', runId: 'tools-1', messages: [] })

    expect(provider).toHaveBeenCalledTimes(2)
    expect(result.context_variables).toMatchObject({ lookedUp: true })
    expect(result.messages.some((message) => message.role === 'tool' && message.content === 'value:safe')).toBe(true)
    expect(store.list({ runId: 'tools-1' }).map((event) => event.type)).toContain('tool.completed')
  })

  it('records safe failure metadata and rethrows provider errors', async () => {
    const store = new InMemoryRuntimeEventStore()
    const runtime = makeRuntime(async () => { throw new Error('secret prompt leaked in provider error') }, store)
    runtime.registerAgent('assistant', new Agent())

    await expect(runtime.run({ agentId: 'assistant', runId: 'failed-1', messages: [] }))
      .rejects.toThrow('secret prompt leaked in provider error')
    expect(runtime.getRunStatus('failed-1')).toBe('failed')
    expect(JSON.stringify(store.list({ runId: 'failed-1' }))).not.toContain('secret prompt')
  })

  it('pauses and resumes between model turns', async () => {
    let releaseFirst!: (value: ChatCompletion) => void
    const firstCompletion = new Promise<ChatCompletion>((resolve) => { releaseFirst = resolve })
    const continueTool: AgentFunction = {
      name: 'continue',
      descriptor: { name: 'continue', description: 'Continue', parameters: {} },
      func: vi.fn(() => 'continued'),
    }
    const provider = vi.fn<AgentModelProvider['complete']>()
      .mockReturnValueOnce(firstCompletion)
      .mockResolvedValueOnce(completion('finished'))
    const runtime = makeRuntime(provider)
    runtime.registerAgent('assistant', new Agent({ functions: [continueTool] }))

    const run = runtime.run({ agentId: 'assistant', runId: 'pause-1', messages: [] })
    await vi.waitFor(() => expect(provider).toHaveBeenCalledOnce())
    expect(runtime.pauseRun('pause-1')).toBe(true)
    releaseFirst(completion('', { toolCalls: [{
      id: 'call-continue', type: 'function', index: 0,
      function: { name: 'continue', arguments: '{}' },
    }] }))
    await vi.waitFor(() => expect(runtime.getRunStatus('pause-1')).toBe('paused'))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(continueTool.func).not.toHaveBeenCalled()
    expect(provider).toHaveBeenCalledOnce()
    expect(runtime.resumeRun('pause-1')).toBe(true)
    expect((await run).status).toBe('completed')
    expect(continueTool.func).toHaveBeenCalledOnce()
    expect(provider).toHaveBeenCalledTimes(2)
  })

  it('stops an active run through the provider abort signal', async () => {
    let started!: () => void
    const providerStarted = new Promise<void>((resolve) => { started = resolve })
    const runtime = makeRuntime(async ({ signal }) => {
      started()
      return new Promise<ChatCompletion>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    })
    runtime.registerAgent('assistant', new Agent())

    const run = runtime.run({ agentId: 'assistant', runId: 'stop-1', messages: [] })
    await providerStarted
    expect(runtime.stopRun('stop-1')).toBe(true)
    expect((await run).status).toBe('stopped')
    expect(runtime.getRunStatus('stop-1')).toBe('stopped')
  })
})

describe('InMemoryRuntimeEventStore', () => {
  it('caps event history, filters by run and unsubscribes listeners', () => {
    const store = new InMemoryRuntimeEventStore(2)
    const received: string[] = []
    const unsubscribe = store.subscribe((event) => received.push(event.id))
    const base = { runId: 'run', agentId: 'agent', timestamp: new Date().toISOString() }

    store.append({ ...base, id: '1', type: 'run.started' })
    store.append({ ...base, id: '2', type: 'agent.started' })
    store.append({ ...base, id: '3', type: 'run.completed' })
    unsubscribe()
    store.append({ ...base, id: '4', type: 'run.started' })

    expect(store.list({ limit: 10 }).map((event) => event.id)).toEqual(['4', '3'])
    expect(store.list({ runId: 'missing' })).toEqual([])
    expect(received).toEqual(['1', '2', '3'])
  })
})

describe('InMemoryAgentMemory', () => {
  it('isolates scopes and returns cloned values', async () => {
    const memory = new InMemoryAgentMemory()
    const value = { facts: ['one'] }
    await memory.set('agent-a', 'memory', value)
    value.facts.push('mutated')

    const loaded = await memory.get('agent-a', 'memory') as { facts: string[] }
    loaded.facts.push('read mutation')

    expect(await memory.get('agent-a', 'memory')).toEqual({ facts: ['one'] })
    expect(await memory.get('agent-b', 'memory')).toBeUndefined()
    await memory.delete('agent-a', 'memory')
    expect(await memory.get('agent-a', 'memory')).toBeUndefined()
  })
})

describe('AgentWorkflow', () => {
  it('runs sequential steps, passing prior output to the next agent', async () => {
    const provider = vi.fn<AgentModelProvider['complete']>()
      .mockResolvedValueOnce(completion('research result'))
      .mockResolvedValueOnce(completion('final result'))
    const runtime = makeRuntime(provider)
    runtime.registerAgent('research', new Agent({ name: 'Research' }))
    runtime.registerAgent('writer', new Agent({ name: 'Writer' }))

    const results = await new AgentWorkflow(runtime).runSequential([
      { agentId: 'research', messages: [{ role: 'user', content: 'research' }] },
      { agentId: 'writer', messages: [{ role: 'user', content: 'write report' }] },
    ])

    expect(results).toHaveLength(2)
    expect(provider.mock.calls[1][0].history).toContainEqual({ role: 'assistant', content: 'research result' })
  })

  it('runs parallel steps concurrently', async () => {
    const started: string[] = []
    const provider: AgentModelProvider = {
      name: 'parallel-test',
      async complete({ agent }) {
        started.push(agent.name)
        await Promise.resolve()
        return completion(agent.name)
      },
    }
    const runtime = new MonitoringRuntime(provider)
    runtime.registerAgent('one', new Agent({ name: 'One' }))
    runtime.registerAgent('two', new Agent({ name: 'Two' }))

    const results = await new AgentWorkflow(runtime).runParallel([
      { agentId: 'one', messages: [] },
      { agentId: 'two', messages: [] },
    ])

    expect(started).toEqual(['One', 'Two'])
    expect(results).toHaveLength(2)
  })
})
