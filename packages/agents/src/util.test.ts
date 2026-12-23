import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FunctionDescriptor } from './types.js'
import {
  functionDescriptorToJson,
  logDebugMessage,
  mergeFields,
  mergeResponseChunk,
  validateFunctionArguments,
} from './util.js'

const descriptor: FunctionDescriptor = {
  name: 'lookup',
  description: 'Looks up a record',
  parameters: {
    query: { type: 'string', required: true, description: 'Search text' },
    limit: { type: 'integer', required: false, description: 'Maximum results' },
    tags: { type: 'array', required: false, description: 'Filter tags' },
  },
}

afterEach(() => vi.restoreAllMocks())

describe('logDebugMessage', () => {
  it('does not log when debug mode is disabled', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logDebugMessage(false, 'hidden')

    expect(log).not.toHaveBeenCalled()
  })

  it('logs a timestamp and stringified message parts when enabled', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    logDebugMessage(true, 'request', 42)

    expect(log).toHaveBeenCalledOnce()
    expect(log.mock.calls[0][0]).toContain(`${String.fromCharCode(27)}[90m`)
    expect(log.mock.calls[0][0]).toContain('request 42')
  })
})

describe('mergeFields', () => {
  it('concatenates streamed strings, replaces arrays and merges nested objects', () => {
    const target = { content: 'Hel', tags: ['old'], function: { name: 'get', arguments: '{' } }

    mergeFields(target, { content: 'lo', tags: ['new'], function: { arguments: '}' } })

    expect(target).toEqual({ content: 'Hello', tags: ['new'], function: { name: 'get', arguments: '{}' } })
  })

  it('does not copy prototype-sensitive keys', () => {
    const target: Record<string, unknown> = {}
    const source = JSON.parse('{"safe":"yes","__proto__":{"polluted":true}}') as Record<string, unknown>

    mergeFields(target, source)

    expect(target).toEqual({ safe: 'yes' })
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined()
  })
})

describe('mergeResponseChunk', () => {
  it('combines content and incremental tool calls without mutating the chunk', () => {
    const response: Record<string, unknown> = { content: 'Hel' }
    const firstChunk = {
      role: 'assistant',
      content: 'lo',
      tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{' } }],
    }

    mergeResponseChunk(response, firstChunk)
    mergeResponseChunk(response, { tool_calls: [{ index: 0, function: { arguments: '}' } }] })

    expect(response).toEqual({
      content: 'Hello',
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
    })
    expect(firstChunk.role).toBe('assistant')
  })

  it('ignores malformed tool-call entries without throwing', () => {
    const response: Record<string, unknown> = { content: '' }

    expect(() => mergeResponseChunk(response, { tool_calls: [null, {}, { index: -1 }] })).not.toThrow()
    expect(response).toEqual({ content: '', tool_calls: [] })
  })
})

describe('functionDescriptorToJson', () => {
  it('converts parameter metadata and required keys to the API schema', () => {
    expect(functionDescriptorToJson(descriptor)).toEqual({
      type: 'function',
      function: {
        name: 'lookup',
        description: 'Looks up a record',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search text' },
            limit: { type: 'integer', description: 'Maximum results' },
            tags: { type: 'array', description: 'Filter tags' },
          },
          required: ['query'],
        },
      },
    })
  })
})

describe('validateFunctionArguments', () => {
  it('returns only declared arguments that pass type checks', () => {
    expect(validateFunctionArguments({ query: 'weather', limit: 3, tags: ['local'], extra: true }, descriptor))
      .toEqual({ query: 'weather', limit: 3, tags: ['local'] })
  })

  it('rejects missing required values and incompatible types', () => {
    expect(() => validateFunctionArguments({}, descriptor)).toThrow('Missing required parameter: query')
    expect(() => validateFunctionArguments({ query: 3 }, descriptor)).toThrow("expected 'string', got 'number'")
    expect(() => validateFunctionArguments({ query: 'ok', limit: 1.5 }, descriptor)).toThrow("expected 'integer', got 'number'")
    expect(() => validateFunctionArguments({ query: 'ok', tags: {} }, descriptor)).toThrow("expected 'array', got 'object'")
    const objectDescriptor: FunctionDescriptor = {
      ...descriptor,
      parameters: { payload: { type: 'object', required: true, description: 'JSON object' } },
    }
    expect(() => validateFunctionArguments({ payload: null }, objectDescriptor)).toThrow("expected 'object', got 'null'")
  })

  it('requires an object and checks own properties rather than inherited values', () => {
    expect(() => validateFunctionArguments(null, descriptor)).toThrow('Function arguments must be an object')
    const inherited = Object.create({ query: 'inherited' }) as Record<string, unknown>

    expect(() => validateFunctionArguments(inherited, descriptor)).toThrow('Missing required parameter: query')
  })

  it('rejects prototype-sensitive descriptor keys', () => {
    const unsafeDescriptor = {
      ...descriptor,
      parameters: {
        ...descriptor.parameters,
        ['__proto__']: { type: 'string', required: false, description: 'unsafe' },
      },
    } as FunctionDescriptor

    expect(() => validateFunctionArguments({ query: 'ok' }, unsafeDescriptor)).toThrow('Unsafe parameter name: __proto__')
  })
})
