import { describe, expect, it } from 'vitest'
import { Agent, Response, Result, ToolFunction } from './types.js'

describe('upstream agent types', () => {
  it('uses the upstream Agent defaults', () => {
    const agent = new Agent()

    expect(agent.name).toBe('Agent')
    expect(agent.model).toBe('gpt-4o')
    expect(agent.instructions).toBe('You are a helpful agent.')
    expect(agent.functions).toEqual([])
    expect(agent.parallel_tool_calls).toBe(true)
  })

  it('preserves supplied Agent configuration', () => {
    const agent = new Agent({
      name: 'Researcher',
      model: 'gpt-test',
      instructions: 'Find reliable sources.',
      parallel_tool_calls: false,
    })

    expect(agent.name).toBe('Researcher')
    expect(agent.model).toBe('gpt-test')
    expect(agent.instructions).toBe('Find reliable sources.')
    expect(agent.parallel_tool_calls).toBe(false)
  })

  it('initializes response, result and tool-call values', () => {
    expect(new Response()).toMatchObject({ messages: [], context_variables: {} })
    expect(new Result()).toMatchObject({ value: '', context_variables: {} })
    expect(new ToolFunction()).toMatchObject({ arguments: '', name: '' })
  })

  it('accepts provided response and result data', () => {
    const agent = new Agent({ name: 'Helper' })
    const messages = [{ role: 'assistant', content: 'Done' }]
    const context_variables = { requestId: 'req-1' }

    expect(new Response({ messages, agent, context_variables })).toMatchObject({
      messages,
      agent,
      context_variables,
    })
    expect(new Result({ value: 'Done', agent, context_variables })).toMatchObject({
      value: 'Done',
      agent,
      context_variables,
    })
    expect(new ToolFunction({ arguments: '{"ok":true}', name: 'finish' })).toMatchObject({
      arguments: '{"ok":true}',
      name: 'finish',
    })
  })
})
