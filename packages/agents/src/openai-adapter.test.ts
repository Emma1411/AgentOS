import OpenAI from 'openai'
import type { ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { describe, expect, it, vi } from 'vitest'
import { Agent, type AgentFunction } from './types.js'
import { buildCompletionRequest, requestCompletion } from './openai-adapter.js'

const functionDescriptor = {
  name: 'search',
  description: 'Search records',
  parameters: {
    query: { type: 'string', required: true, description: 'Search query' },
    context_variables: { type: 'object', required: true, description: 'Private runtime context' },
  },
}

function createFakeClient() {
  const create = vi.fn().mockResolvedValue({ id: 'completion-1' })
  const client = {
    chat: {
      completions: { create },
    },
  } as unknown as OpenAI
  return { client, create }
}

describe('buildCompletionRequest', () => {
  it('prepares messages, model override, tools and stream options', () => {
    const fn: AgentFunction = {
      name: 'search',
      descriptor: functionDescriptor,
      func: () => 'unused',
    }
    const contextVariables = { tenant: 'tenant-a' }
    const agent = new Agent({
      name: 'Researcher',
      model: 'gpt-default',
      instructions: (context) => `Find information for ${context.tenant}`,
      functions: [fn],
      parallel_tool_calls: false,
    })
    const history = [{ role: 'user' as const, content: 'Find a report' }]

    const request = buildCompletionRequest({
      agent,
      history,
      contextVariables,
      modelOverride: 'gpt-override',
      stream: true,
    })

    expect(request).toMatchObject({
      model: 'gpt-override',
      messages: [
        { role: 'system', content: 'Find information for tenant-a' },
        { role: 'user', content: 'Find a report' },
      ],
      tools: [{
        type: 'function',
        function: {
          name: 'search',
          parameters: {
            properties: { query: { type: 'string', description: 'Search query' } },
            required: ['query'],
          },
        },
      }],
      parallel_tool_calls: false,
      stream: true,
    })
    expect(fn.descriptor).toEqual(functionDescriptor)
    expect(history).toEqual([{ role: 'user', content: 'Find a report' }])
    expect(contextVariables).toEqual({ tenant: 'tenant-a' })
  })

  it('omits tools and parallel settings when no functions are registered', () => {
    const request = buildCompletionRequest({ agent: new Agent(), history: [] })

    expect(request.model).toBe('gpt-4o')
    expect(request.tools).toBeUndefined()
    expect(request.parallel_tool_calls).toBeUndefined()
  })

  it('converts runtime tool history into valid OpenAI message shapes', () => {
    const history = [
      { role: 'assistant', content: null, sender: 'Agent', tool_calls: [{ id: 'one', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'one', tool_name: 'search', content: 'result' },
    ] as unknown as ChatCompletionMessageParam[]
    const request = buildCompletionRequest({ agent: new Agent(), history })
    expect(request.messages.slice(1)).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'one', type: 'function', function: { name: 'search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'one', content: 'result' },
    ])
  })

  it('logs only safe request metadata when debug mode is enabled', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    buildCompletionRequest({
      agent: new Agent({ instructions: 'secret prompt text' }),
      history: [{ role: 'user', content: 'private user message' }],
      contextVariables: { token: 'private-token' },
      debug: true,
    })

    const logged = String(log.mock.calls[0][0])
    expect(logged).toContain('Prepared OpenAI chat completion request')
    expect(logged).not.toContain('secret prompt text')
    expect(logged).not.toContain('private user message')
    expect(logged).not.toContain('private-token')
  })
})

describe('requestCompletion', () => {
  it('sends a non-streaming request through the injected SDK client', async () => {
    const { client, create } = createFakeClient()

    await requestCompletion(client, {
      agent: new Agent({ model: 'gpt-test' }),
      history: [{ role: 'user', content: 'hello' }],
    })

    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      model: 'gpt-test',
      stream: false,
      messages: [
        { role: 'system', content: 'You are a helpful agent.' },
        { role: 'user', content: 'hello' },
      ],
    }), { signal: undefined })
  })

  it('sends a streaming request through the injected SDK client', async () => {
    const { client, create } = createFakeClient()

    await requestCompletion(client, {
      agent: new Agent(),
      history: [],
      stream: true,
    })

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ stream: true }), { signal: undefined })
  })
})
