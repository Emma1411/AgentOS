import { describe, expect, it } from 'vitest'
import { Agent, MonitoringRuntime, type AgentFunction } from '@agentflow/agents'
import { ConfigurableOpenAIProvider } from '../server.js'
import { isProviderId, PROVIDERS, validKey } from './providers.js'

const selectedProvider = process.env.AGENT_IA_REAL_PROVIDER

// This test makes billable network requests only when explicitly selected.
describe.skipIf(selectedProvider === undefined)('real provider tool loop', () => {
  it('executes a tool and incorporates its result into a final answer', async () => {
    if (!isProviderId(selectedProvider)) throw new Error('AGENT_IA_REAL_PROVIDER must be openai or deepseek')
    const key = process.env[selectedProvider === 'openai' ? 'OPENAI_API_KEY' : 'DEEPSEEK_API_KEY']
    if (!validKey(key)) throw new Error('The selected provider API key is missing or invalid')
    // The OpenAI SDK can otherwise redirect requests using this environment variable.
    if (selectedProvider === 'openai' && process.env.OPENAI_BASE_URL) {
      throw new Error('Unset OPENAI_BASE_URL before running the real OpenAI test')
    }
    const model = process.env.AGENT_IA_REAL_MODEL?.trim() || PROVIDERS[selectedProvider].defaultModel
    const provider = new ConfigurableOpenAIProvider(key, undefined, { provider: selectedProvider, model })
    const runtime = new MonitoringRuntime(provider)
    let toolCalls = 0
    const tool: AgentFunction = {
      name: 'read_marker',
      descriptor: { name: 'read_marker', description: 'Read the marker needed for the answer.', parameters: {} },
      func: () => { toolCalls += 1; return 'marker-47129' },
    }
    runtime.registerAgent('smoke-test', new Agent({
      model,
      instructions: 'Call read_marker exactly once, then include its exact result in your final answer.',
      functions: [tool],
      parallel_tool_calls: false,
    }))

    let result: Awaited<ReturnType<MonitoringRuntime['run']>>
    try {
      result = await runtime.run({
        agentId: 'smoke-test',
        messages: [{ role: 'user', content: 'Use read_marker and report its result exactly.' }],
        maxTurns: 3,
        timeoutMs: 50_000,
        maxRetries: 0,
        budget: { maxTotalTokens: 5_000, maxToolCalls: 1, maxDurationMs: 120_000 },
      })
    } catch {
      // SDK errors can include request details; never print them or the credential.
      throw new Error('Real provider request or tool loop failed; inspect provider status and model configuration')
    }

    expect(result.status).toBe('completed')
    expect(toolCalls).toBe(1)
    const toolMessage = result.messages.find((message) => message.role === 'tool' && message.content === 'marker-47129')
    expect(typeof toolMessage?.tool_call_id === 'string' && toolMessage.tool_call_id.length > 0).toBe(true)
    expect(result.messages.some((message) => message.role === 'assistant' && Array.isArray(message.tool_calls) &&
      message.tool_calls.some((call: { id?: unknown }) => call.id === toolMessage?.tool_call_id))).toBe(true)
    const final = result.messages.at(-1)
    expect(final?.role).toBe('assistant')
    expect(typeof final?.content === 'string' && final.content.includes('marker-47129')).toBe(true)
    const events = runtime.eventStore.list({ runId: result.runId }).reverse()
    const toolCompleted = events.findIndex((event) => event.type === 'tool.completed')
    expect(toolCompleted).toBeGreaterThan(-1)
    expect(events.slice(toolCompleted + 1).some((event) => event.type === 'model.completed')).toBe(true)
  }, 130_000)
})