/*
 * Agent runtime and event instrumentation for the Agent IA derivative.
 * The model request and tool-execution primitives are adapted from
 * pluralityai/agents at b3016b4b813d4336948b503bf8179635f75293c7.
 * Copyright 2024 Plurality AI; upstream portions remain Apache-2.0.
 */
import OpenAI from 'openai'
import type { ChatCompletion, ChatCompletionMessageParam } from 'openai/resources/chat/completions'
import { Agent, Response } from './types.js'
import { requestCompletion } from './openai-adapter.js'
import { executeToolCalls } from './tool-executor.js'

export type RuntimeAgentStatus = 'idle' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped'
export type RuntimeEventType =
  | 'run.started'
  | 'agent.started'
  | 'model.requested'
  | 'tool.started'
  | 'tool.completed'
  | 'agent.handoff'
  | 'run.paused'
  | 'run.resumed'
  | 'run.completed'
  | 'run.failed'
  | 'run.stopped'

export interface RuntimeEvent {
  id: string
  runId: string
  agentId: string
  type: RuntimeEventType
  timestamp: string
  durationMs?: number
  tokenUsage?: { input: number; output: number; total: number }
  metadata?: Record<string, string | number | boolean>
}

export interface AgentModelProvider {
  readonly name: string
  complete(options: {
    agent: Agent
    history: ChatCompletionMessageParam[]
    contextVariables: Record<string, unknown>
    signal: AbortSignal
  }): Promise<ChatCompletion>
}

export interface AgentMemoryStore {
  get(scope: string, key: string): Promise<unknown>
  set(scope: string, key: string, value: unknown): Promise<void>
  delete(scope: string, key: string): Promise<void>
}

/** Ephemeral memory adapter; durable storage can implement AgentMemoryStore. */
export class InMemoryAgentMemory implements AgentMemoryStore {
  private readonly values = new Map<string, unknown>()

  async get(scope: string, key: string): Promise<unknown> {
    const value = this.values.get(`${scope}:${key}`)
    return value === undefined ? undefined : structuredClone(value)
  }

  async set(scope: string, key: string, value: unknown): Promise<void> {
    this.values.set(`${scope}:${key}`, structuredClone(value))
  }

  async delete(scope: string, key: string): Promise<void> {
    this.values.delete(`${scope}:${key}`)
  }
}

/** Bounded in-process event store with subscriptions suitable for SSE/WebSocket adapters. */
export class InMemoryRuntimeEventStore {
  private readonly events: RuntimeEvent[] = []
  private readonly listeners = new Set<(event: RuntimeEvent) => void>()

  constructor(private readonly capacity = 2_000) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error('Event capacity must be a positive integer')
  }

  append(event: RuntimeEvent): void {
    this.events.push(event)
    if (this.events.length > this.capacity) this.events.splice(0, this.events.length - this.capacity)
    for (const listener of this.listeners) {
      try {
        listener(event)
      } catch {
        // Observer errors must not affect agent execution.
      }
    }
  }

  list(options: { runId?: string; limit?: number } = {}): RuntimeEvent[] {
    const matching = options.runId ? this.events.filter((event) => event.runId === options.runId) : this.events
    return matching.slice(-Math.max(0, options.limit ?? 200)).reverse()
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export interface RuntimeAgentEntry {
  id: string
  agent: Agent
  status: RuntimeAgentStatus
  updatedAt: string
}

export interface AgentRunOptions {
  agentId: string
  messages: ChatCompletionMessageParam[]
  contextVariables?: Record<string, unknown>
  modelOverride?: string
  maxTurns?: number
  executeTools?: boolean
  debug?: boolean
  runId?: string
}

export interface RuntimeRunResult extends Response {
  runId: string
  status: Extract<RuntimeAgentStatus, 'completed' | 'stopped'>
  usage: { input: number; output: number; total: number }
}

interface RunControl {
  paused: boolean
  stopped: boolean
  waiters: Array<() => void>
  abortController: AbortController
}

/**
 * In-process runtime. Event and memory implementations are deliberately ephemeral;
 * production persistence and multi-process coordination are separate adapters.
 */
export class MonitoringRuntime {
  private readonly agents = new Map<string, RuntimeAgentEntry>()
  private readonly controls = new Map<string, RunControl>()
  private readonly runStatus = new Map<string, RuntimeAgentStatus>()

  constructor(
    readonly provider: AgentModelProvider,
    readonly eventStore = new InMemoryRuntimeEventStore(),
    readonly memory: AgentMemoryStore = new InMemoryAgentMemory(),
  ) {}

  registerAgent(id: string, agent: Agent): RuntimeAgentEntry {
    if (!id.trim()) throw new Error('Agent id is required')
    if (this.agents.has(id)) throw new Error(`Agent already registered: ${id}`)
    const entry: RuntimeAgentEntry = { id, agent, status: 'idle', updatedAt: new Date().toISOString() }
    this.agents.set(id, entry)
    return { ...entry }
  }

  unregisterAgent(id: string): boolean {
    return this.agents.delete(id)
  }

  listAgents(): RuntimeAgentEntry[] {
    return [...this.agents.values()].map((entry) => ({ ...entry }))
  }

  getAgent(id: string): RuntimeAgentEntry | undefined {
    const entry = this.agents.get(id)
    return entry ? { ...entry } : undefined
  }

  getRunStatus(runId: string): RuntimeAgentStatus | undefined {
    return this.runStatus.get(runId)
  }

  pauseRun(runId: string): boolean {
    const control = this.controls.get(runId)
    if (!control || control.stopped || control.paused) return false
    control.paused = true
    this.runStatus.set(runId, 'paused')
    this.emit(runId, '', 'run.paused')
    return true
  }

  resumeRun(runId: string): boolean {
    const control = this.controls.get(runId)
    if (!control || control.stopped || !control.paused) return false
    control.paused = false
    this.runStatus.set(runId, 'running')
    this.emit(runId, '', 'run.resumed')
    for (const wake of control.waiters.splice(0)) wake()
    return true
  }

  stopRun(runId: string): boolean {
    const control = this.controls.get(runId)
    if (!control || control.stopped) return false
    control.stopped = true
    control.abortController.abort(new Error('Run stopped'))
    for (const wake of control.waiters.splice(0)) wake()
    return true
  }

  async run(options: AgentRunOptions): Promise<RuntimeRunResult> {
    const entry = this.agents.get(options.agentId)
    if (!entry) throw new Error(`Agent not found: ${options.agentId}`)

    const runId = options.runId ?? crypto.randomUUID()
    if (this.controls.has(runId)) throw new Error(`Run already active: ${runId}`)
    const control: RunControl = { paused: false, stopped: false, waiters: [], abortController: new AbortController() }
    this.controls.set(runId, control)
    this.runStatus.set(runId, 'running')
    entry.status = 'running'
    entry.updatedAt = new Date().toISOString()
    const contextVariables = { ...(options.contextVariables ?? {}) }
    const history = structuredClone(options.messages)
    const initialHistoryLength = history.length
    const usage = { input: 0, output: 0, total: 0 }
    const runStartedAt = Date.now()
    let activeEntry = entry
    let turn = 0

    this.emit(runId, entry.id, 'run.started')
    this.emit(runId, entry.id, 'agent.started')

    try {
      while (turn < Math.max(1, options.maxTurns ?? 8) && !control.stopped) {
        await this.waitUntilRunnable(control)
        if (control.stopped) break
        turn += 1

        this.emit(runId, activeEntry.id, 'model.requested', {
          turn,
          model: options.modelOverride ?? activeEntry.agent.model,
        })
        const completion = await this.provider.complete({
          agent: activeEntry.agent,
          history,
          contextVariables,
          signal: control.abortController.signal,
        })
        await this.waitUntilRunnable(control)
        if (control.stopped) break
        this.addUsage(usage, completion.usage)

        const message = completion.choices[0]?.message
        if (!message) throw new Error('Model provider returned an empty completion')
        history.push(message)

        if (message.tool_calls?.some((call) => !('function' in call))) {
          throw new Error('Unsupported tool call type')
        }
        const calls = (message.tool_calls ?? []).filter((call) => 'function' in call)
        if (calls.length === 0 || options.executeTools === false) break

        for (const call of calls) this.emit(runId, activeEntry.id, 'tool.started', { tool: call.function.name })
        const toolResponse = executeToolCalls(calls, activeEntry.agent.functions, contextVariables, options.debug)
        history.push(...toolResponse.messages)
        Object.assign(contextVariables, toolResponse.context_variables)
        for (const call of calls) this.emit(runId, activeEntry.id, 'tool.completed', { tool: call.function.name })

        if (toolResponse.agent) {
          const nextEntry = [...this.agents.values()].find((candidate) => candidate.agent === toolResponse.agent)
          if (nextEntry) {
            const previousAgentId = activeEntry.id
            activeEntry = nextEntry
            entry.status = 'idle'
            activeEntry.status = 'running'
            this.emit(runId, activeEntry.id, 'agent.handoff', { fromAgentId: previousAgentId })
            this.emit(runId, activeEntry.id, 'agent.started')
          }
        }
      }

      const status = control.stopped ? 'stopped' : 'completed'
      entry.status = status
      entry.updatedAt = new Date().toISOString()
      activeEntry.status = status
      activeEntry.updatedAt = entry.updatedAt
      this.runStatus.set(runId, status)
      this.emit(runId, activeEntry.id, control.stopped ? 'run.stopped' : 'run.completed', {
        turns: turn,
        durationMs: Date.now() - runStartedAt,
        inputTokens: usage.input,
        outputTokens: usage.output,
        totalTokens: usage.total,
      })

      return {
        ...new Response({
          messages: history.slice(initialHistoryLength),
          agent: activeEntry.agent,
          context_variables: contextVariables,
        }),
        runId,
        status,
        usage,
      }
    } catch (error) {
      entry.status = control.stopped ? 'stopped' : 'failed'
      entry.updatedAt = new Date().toISOString()
      activeEntry.status = entry.status
      activeEntry.updatedAt = entry.updatedAt
      this.runStatus.set(runId, entry.status)
      if (control.stopped) {
        this.emit(runId, activeEntry.id, 'run.stopped')
        return {
          ...new Response({ messages: history.slice(initialHistoryLength), agent: activeEntry.agent, context_variables: contextVariables }),
          runId,
          status: 'stopped',
          usage,
        }
      }
      this.emit(runId, activeEntry.id, 'run.failed', { error: error instanceof Error ? error.name : 'Error' })
      throw error
    } finally {
      this.controls.delete(runId)
    }
  }

  private async waitUntilRunnable(control: RunControl): Promise<void> {
    while (control.paused && !control.stopped) {
      await new Promise<void>((resolve) => control.waiters.push(resolve))
    }
  }

  private emit(
    runId: string,
    agentId: string,
    type: RuntimeEventType,
    metadata?: RuntimeEvent['metadata'],
  ): void {
    this.eventStore.append({
      id: crypto.randomUUID(),
      runId,
      agentId,
      type,
      timestamp: new Date().toISOString(),
      metadata,
    })
  }

  private addUsage(target: RuntimeRunResult['usage'], source: ChatCompletion['usage']): void {
    if (!source) return
    target.input += source.prompt_tokens
    target.output += source.completion_tokens
    target.total += source.total_tokens
  }
}

/** OpenAI-backed implementation of the provider contract. Other vendors can implement AgentModelProvider. */
export class OpenAIModelProvider implements AgentModelProvider {
  readonly name = 'openai'

  constructor(private readonly client: OpenAI) {}

  async complete(options: Parameters<AgentModelProvider['complete']>[0]): Promise<ChatCompletion> {
    const completion = await requestCompletion(this.client, {
      agent: options.agent,
      history: options.history,
      contextVariables: options.contextVariables,
      signal: options.signal,
    })
    return completion as ChatCompletion
  }
}

export interface WorkflowStep {
  agentId: string
  messages: ChatCompletionMessageParam[]
  contextVariables?: Record<string, unknown>
  maxTurns?: number
}

/** Minimal sequential/parallel workflow helpers, built on the runtime. */
export class AgentWorkflow {
  constructor(private readonly runtime: MonitoringRuntime) {}

  async runSequential(steps: WorkflowStep[]): Promise<RuntimeRunResult[]> {
    const results: RuntimeRunResult[] = []
    let priorContent: unknown
    for (const step of steps) {
      const messages = priorContent === undefined
        ? step.messages
        : [...step.messages, { role: 'assistant' as const, content: String(priorContent) }]
      const result = await this.runtime.run({ ...step, messages })
      results.push(result)
      priorContent = result.messages.at(-1)?.content
    }
    return results
  }

  async runParallel(steps: WorkflowStep[]): Promise<RuntimeRunResult[]> {
    return Promise.all(steps.map((step) => this.runtime.run(step)))
  }
}

export function createOpenAIClient(apiKey?: string): OpenAI {
  if (!apiKey && !process.env.OPENAI_API_KEY) {
    throw new Error('OpenAI API key not found. Set OPENAI_API_KEY or pass a key explicitly.')
  }
  return new OpenAI({ apiKey: apiKey ?? process.env.OPENAI_API_KEY })
}
