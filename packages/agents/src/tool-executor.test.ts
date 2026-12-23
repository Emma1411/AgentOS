import { describe, expect, it, vi } from 'vitest'
import { Agent, Result, type AgentFunction, type FunctionDescriptor } from './types.js'
import { executeToolCalls, type AgentToolCall } from './tool-executor.js'

const descriptor: FunctionDescriptor = {
  name: 'lookup',
  description: 'Looks up information',
  parameters: {
    query: { type: 'string', required: true, description: 'Search query' },
    context_variables: { type: 'object', required: false, description: 'Runtime context' },
  },
}

function call(name: string, argumentsJson: string, id = 'call-1'): AgentToolCall {
  return { id, function: { name, arguments: argumentsJson } }
}

describe('executeToolCalls', () => {
  it('executes a registered function with validated arguments and injected context', () => {
    const context = { traceId: 'trace-1' }
    const func = vi.fn(({ query, context_variables }) => `${query}:${context_variables.traceId}`)
    const agentFunction: AgentFunction = { name: 'lookup', func, descriptor }

    const result = executeToolCalls([call('lookup', '{"query":"hello","ignored":true}')], [agentFunction], context)

    expect(func).toHaveBeenCalledWith({ query: 'hello', context_variables: context })
    expect(result.messages).toEqual([{
      role: 'tool',
      tool_call_id: 'call-1',
      tool_name: 'lookup',
      content: 'hello:trace-1',
    }])
  })

  it('returns a tool error for an unknown function without invoking anything', () => {
    const result = executeToolCalls([call('missing', '{}')], [], {})

    expect(result.messages[0]).toMatchObject({
      role: 'tool',
      tool_name: 'missing',
      content: 'Error: Tool missing not found.',
    })
  })

  it('handles malformed JSON and non-object JSON without throwing', () => {
    const func: AgentFunction = { name: 'lookup', func: () => 'should not execute', descriptor }

    const result = executeToolCalls([
      call('lookup', '{bad'),
      call('lookup', '[]', 'call-2'),
      call('lookup', 'null', 'call-3'),
    ], [func], {})

    expect(result.messages.map((message: { content: string }) => message.content)).toEqual([
      'Error: Tool arguments must be valid JSON.',
      'Error: Tool arguments must be a JSON object.',
      'Error: Tool arguments must be a JSON object.',
    ])
  })

  it('returns validation errors as tool messages', () => {
    const func: AgentFunction = { name: 'lookup', func: () => 'should not execute', descriptor }

    const result = executeToolCalls([call('lookup', '{}')], [func], {})

    expect(result.messages[0].content).toBe('Error: Missing required parameter: query')
  })

  it('catches tool failures and does not expose thrown details to the model', () => {
    const func: AgentFunction = {
      name: 'lookup',
      func: () => { throw new Error('private credential from implementation') },
      descriptor,
    }

    const result = executeToolCalls([call('lookup', '{"query":"hello"}')], [func], {})

    expect(result.messages[0].content).toBe('Error: Tool lookup failed.')
    expect(result.messages[0].content).not.toContain('private credential')
  })

  it('converts an Agent return into a handoff result', () => {
    const nextAgent = new Agent({ name: 'Specialist' })
    const func: AgentFunction = { name: 'lookup', func: () => nextAgent, descriptor }

    const result = executeToolCalls([call('lookup', '{"query":"hello"}')], [func], {})

    expect(result.agent).toBe(nextAgent)
    expect(result.messages[0].content).toBe('{"assistant":"Specialist"}')
  })

  it('merges Result context updates without allowing prototype keys', () => {
    const output = JSON.parse('{"safe":"yes","__proto__":{"polluted":true}}') as Record<string, unknown>
    const resultValue = new Result({ value: 'done', context_variables: output })
    const func: AgentFunction = {
      name: 'lookup',
      func: () => resultValue as unknown as string,
      descriptor,
    }

    const result = executeToolCalls([call('lookup', '{"query":"hello"}')], [func], {})

    expect(result.context_variables).toEqual({ safe: 'yes' })
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })

  it('does not log raw arguments or function results', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const func: AgentFunction = { name: 'lookup', func: () => 'private output', descriptor }

    executeToolCalls([call('lookup', '{"query":"private input"}')], [func], {})

    expect(log).not.toHaveBeenCalled()
  })
})
