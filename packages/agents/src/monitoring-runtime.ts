/*
 * Agent runtime and event instrumentation for the Agent IA derivative.
 * The model request and tool-execution primitives are adapted from
 * pluralityai/agents at b3016b4b813d4336948b503bf8179635f75293c7.
 * Copyright 2024 Plurality AI; upstream portions remain Apache-2.0.
 */
import OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { Agent, Response } from "./types.js";
import type { BudgetConsumption, RunBudget } from "./budget.js";
import { requestCompletion } from "./openai-adapter.js";
import type { AgentToolCall } from "./tool-executor.js";
import {
  AgentRuntime,
  type ModelProvider,
  type RunHandle,
  type RunOptions,
  type RuntimeEvent as EngineEvent,
  type RuntimeMessage,
} from "./runtime.js";

export type RuntimeAgentStatus =
  | "idle"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "stopped";
export type RuntimeEventType =
  | "run.started"
  | "agent.started"
  | "model.requested"
  | "model.completed"
  | "model.retry"
  | "tool.started"
  | "tool.completed"
  | "tool.failed"
  | "agent.handoff"
  | "run.paused"
  | "run.resumed"
  | "run.completed"
  | "run.failed"
  | "run.stopped"
  | "run.cancelled";

export interface RuntimeEvent {
  id: string;
  runId: string;
  agentId: string;
  type: RuntimeEventType;
  timestamp: string;
  durationMs?: number;
  tokenUsage?: { input: number; output: number; total: number };
  metadata?: Record<string, string | number | boolean>;
}

export interface AgentModelProvider {
  readonly name: string;
  complete(options: {
    agent: Agent;
    history: ChatCompletionMessageParam[];
    contextVariables: Record<string, unknown>;
    signal: AbortSignal;
    modelOverride?: string;
    disableProviderRetries?: boolean;
  }): Promise<ChatCompletion>;
}

export interface AgentMemoryStore {
  get(scope: string, key: string): Promise<unknown>;
  set(scope: string, key: string, value: unknown): Promise<void>;
  delete(scope: string, key: string): Promise<void>;
}

/** Ephemeral memory adapter; durable storage can implement AgentMemoryStore. */
export class InMemoryAgentMemory implements AgentMemoryStore {
  private readonly values = new Map<string, unknown>();

  async get(scope: string, key: string): Promise<unknown> {
    const value = this.values.get(`${scope}:${key}`);
    return value === undefined ? undefined : structuredClone(value);
  }

  async set(scope: string, key: string, value: unknown): Promise<void> {
    this.values.set(`${scope}:${key}`, structuredClone(value));
  }

  async delete(scope: string, key: string): Promise<void> {
    this.values.delete(`${scope}:${key}`);
  }
}

/** Bounded in-process event store with subscriptions suitable for SSE/WebSocket adapters. */
export class InMemoryRuntimeEventStore {
  private readonly events: RuntimeEvent[] = [];
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();

  constructor(private readonly capacity = 2_000) {
    if (!Number.isInteger(capacity) || capacity < 1)
      throw new Error("Event capacity must be a positive integer");
  }

  append(event: RuntimeEvent): void {
    this.events.push(event);
    if (this.events.length > this.capacity)
      this.events.splice(0, this.events.length - this.capacity);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observer errors must not affect agent execution.
      }
    }
  }

  list(options: { runId?: string; limit?: number } = {}): RuntimeEvent[] {
    const matching = options.runId
      ? this.events.filter((event) => event.runId === options.runId)
      : this.events;
    return matching.slice(-Math.max(0, options.limit ?? 200)).reverse();
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export interface RuntimeAgentEntry {
  id: string;
  agent: Agent;
  status: RuntimeAgentStatus;
  updatedAt: string;
}

export interface AgentRunOptions {
  agentId: string;
  messages: ChatCompletionMessageParam[];
  contextVariables?: Record<string, unknown>;
  modelOverride?: string;
  maxTurns?: number;
  executeTools?: boolean;
  debug?: boolean;
  runId?: string;
  timeoutMs?: number;
  maxRetries?: number;
  budget?: RunBudget;
  budgetConsumption?: BudgetConsumption;
  signal?: AbortSignal;
  onBeforeModelRequest?: () => void | Promise<void>;
  onBeforeToolCall?: () => void | Promise<void>;
  authorizeToolCall?: (details: {
    toolCall: AgentToolCall;
    agent: Agent;
    agentId?: string;
    arguments: Record<string, unknown>;
    messages: RuntimeMessage[];
    contextVariables: Record<string, unknown>;
    remainingTurns: number;
    budget?: RunBudget;
    budgetConsumption: BudgetConsumption;
    signal: AbortSignal;
  }) => boolean | Promise<boolean>;
  onToolSettled?: (details: {
    toolCall: AgentToolCall;
    result: RuntimeMessage[];
  }) => void | Promise<void>;
  resumeApprovedTool?: AgentToolCall;
  resumeRejectedTool?: { toolCallId: string; toolName: string };
  onHistory?: (messages: RuntimeMessage[]) => void | Promise<void>;
  onCheckpoint?: (checkpoint: AgentRunCheckpoint) => void | Promise<void>;
}

export interface AgentRunCheckpoint {
  agentId: string;
  messages: RuntimeMessage[];
  contextVariables: Record<string, unknown>;
  maxTurns: number;
  remainingTurns: number;
  budgetConsumption?: BudgetConsumption;
  checkpointedAt?: number;
  eventSequence?: number;
  recoverySafe?: boolean;
  budget?: RunBudget;
  modelOverride?: string;
}

export interface RuntimeRunResult extends Response {
  runId: string;
  status: Extract<RuntimeAgentStatus, "completed" | "stopped">;
  usage: { input: number; output: number; total: number };
}

interface RunControl {
  handle?: RunHandle;
  initialEntry: RuntimeAgentEntry;
  activeAgent: Agent;
  activeAgentId: string;
  agentIds: Map<Agent, string>;
  entries: Map<string, RuntimeAgentEntry>;
  status: RuntimeAgentStatus;
  stopRequested: boolean;
  pendingPause: boolean;
  signal?: AbortSignal;
  usage: RuntimeRunResult["usage"];
  pendingUsage: Array<RuntimeRunResult["usage"] | undefined>;
}

/**
 * In-process runtime. Event and memory implementations are deliberately ephemeral;
 * production persistence and multi-process coordination are separate adapters.
 */
export class MonitoringRuntime {
  private readonly agents = new Map<string, RuntimeAgentEntry>();
  private readonly controls = new Map<string, RunControl>();
  private readonly runStatus = new Map<string, RuntimeAgentStatus>();

  constructor(
    readonly provider: AgentModelProvider,
    readonly eventStore = new InMemoryRuntimeEventStore(),
    readonly memory: AgentMemoryStore = new InMemoryAgentMemory(),
  ) {}

  registerAgent(id: string, agent: Agent): RuntimeAgentEntry {
    if (!id.trim()) throw new Error("Agent id is required");
    if (this.agents.has(id)) throw new Error(`Agent already registered: ${id}`);
    const entry: RuntimeAgentEntry = {
      id,
      agent,
      status: "idle",
      updatedAt: new Date().toISOString(),
    };
    this.agents.set(id, entry);
    return { ...entry };
  }

  unregisterAgent(id: string): boolean {
    return this.agents.delete(id);
  }

  listAgents(): RuntimeAgentEntry[] {
    return [...this.agents.values()].map((entry) => ({ ...entry }));
  }

  getAgent(id: string): RuntimeAgentEntry | undefined {
    const entry = this.agents.get(id);
    return entry ? { ...entry } : undefined;
  }

  getRunStatus(runId: string): RuntimeAgentStatus | undefined {
    return this.runStatus.get(runId);
  }

  pauseRun(runId: string): boolean {
    const control = this.controls.get(runId);
    if (
      !control ||
      control.status !== "running" ||
      control.pendingPause ||
      control.stopRequested ||
      control.signal?.aborted
    )
      return false;
    if (control.handle) control.handle.pause();
    else control.pendingPause = true;
    return true;
  }

  resumeRun(runId: string): boolean {
    const control = this.controls.get(runId);
    if (!control || control.stopRequested || control.signal?.aborted)
      return false;
    if (control.pendingPause) {
      control.pendingPause = false;
      return true;
    }
    if (control.status !== "paused" || !control.handle) return false;
    control.handle.resume();
    return true;
  }

  stopRun(runId: string): boolean {
    const control = this.controls.get(runId);
    if (
      !control ||
      control.stopRequested ||
      control.signal?.aborted ||
      control.status === "completed" ||
      control.status === "failed" ||
      control.status === "stopped"
    )
      return false;
    control.stopRequested = true;
    control.pendingPause = false;
    control.handle?.cancel("Run stopped");
    return true;
  }

  async run(options: AgentRunOptions): Promise<RuntimeRunResult> {
    const entry = this.agents.get(options.agentId);
    if (!entry) throw new Error(`Agent not found: ${options.agentId}`);

    const runId = options.runId ?? crypto.randomUUID();
    if (this.runStatus.has(runId))
      throw new Error(`Run id already used: ${runId}`);
    const control: RunControl = {
      initialEntry: entry,
      activeAgent: entry.agent,
      activeAgentId: entry.id,
      agentIds: new Map([[entry.agent, entry.id]]),
      entries: new Map([[entry.id, entry]]),
      status: "running",
      stopRequested: false,
      pendingPause: false,
      signal: options.signal,
      usage: { input: 0, output: 0, total: 0 },
      pendingUsage: [],
    };
    this.controls.set(runId, control);
    this.runStatus.set(runId, "running");
    this.refreshEntry(entry, "running");

    try {
      const provider: ModelProvider = {
        complete: async (request) => {
          this.setActiveAgent(control, request.agent);
          // Legacy providers may only inspect agent.model; do not mutate the registered agent.
          const providerAgent: Agent = request.modelOverride
            ? Object.assign(
                Object.create(Object.getPrototypeOf(request.agent)) as Agent,
                request.agent,
                { model: request.modelOverride },
              )
            : request.agent;
          const completion = await this.provider.complete({
            agent: providerAgent,
            history:
              request.messages as unknown as ChatCompletionMessageParam[],
            contextVariables: request.contextVariables,
            modelOverride: request.modelOverride,
            signal: request.signal,
            ...(request.disableProviderRetries
              ? { disableProviderRetries: true }
              : {}),
          });
          const message = completion.choices[0]?.message;
          if (!message)
            throw new Error("Model provider returned an empty completion");
          if (message.tool_calls?.some((call) => call.type !== "function")) {
            throw new Error("Unsupported tool call type");
          }
          const providerUsage = completion.usage;
          const usage =
            providerUsage &&
            [
              providerUsage.prompt_tokens,
              providerUsage.completion_tokens,
              providerUsage.total_tokens,
            ].every((value) => Number.isSafeInteger(value) && value >= 0)
              ? {
                  input: providerUsage.prompt_tokens,
                  output: providerUsage.completion_tokens,
                  total: providerUsage.total_tokens,
                }
              : undefined;
          if (!request.signal.aborted) {
            control.pendingUsage.push(usage);
            if (usage) {
              control.usage.input += usage.input;
              control.usage.output += usage.output;
              control.usage.total += usage.total;
            }
          }
          return {
            message: message as unknown as RuntimeMessage,
            usage: usage && {
              promptTokens: usage.input,
              completionTokens: usage.output,
            },
            model: completion.model,
          };
        },
      };
      const runtime = new AgentRuntime(provider, {
        publish: (event) => this.forwardEvent(runId, control, event),
      });
      const runOptions: RunOptions = {
        runId,
        agent: entry.agent,
        messages: options.messages as unknown as RuntimeMessage[],
        contextVariables: options.contextVariables,
        modelOverride: options.modelOverride,
        maxTurns: options.maxTurns,
        executeTools: options.executeTools,
        debug: options.debug,
        timeoutMs: options.timeoutMs,
        maxRetries: options.maxRetries,
        budget: options.budget,
        budgetConsumption: options.budgetConsumption,
        signal: options.signal,
        onBeforeModelRequest: options.onBeforeModelRequest,
        onBeforeToolCall: options.onBeforeToolCall,
        authorizeToolCall:
          options.authorizeToolCall &&
          ((details) =>
            options.authorizeToolCall!({
              ...details,
              agentId: control.agentIds.get(details.agent),
            })),
        onToolSettled: options.onToolSettled,
        resumeApprovedTool: options.resumeApprovedTool,
        resumeRejectedTool: options.resumeRejectedTool,
        onHistory: options.onHistory,
        onCheckpoint:
          options.onCheckpoint &&
          ((checkpoint) => {
            this.setActiveAgent(control, checkpoint.agent);
            return options.onCheckpoint!({
              agentId: control.activeAgentId,
              messages: checkpoint.messages,
              contextVariables: checkpoint.contextVariables,
              maxTurns: options.maxTurns ?? 8,
              remainingTurns: checkpoint.remainingTurns,
              ...(checkpoint.budgetConsumption
                ? { budgetConsumption: checkpoint.budgetConsumption }
                : {}),
              ...(checkpoint.checkpointedAt === undefined
                ? {}
                : { checkpointedAt: checkpoint.checkpointedAt }),
              ...(options.budget ? { budget: { ...options.budget } } : {}),
              ...(options.modelOverride
                ? { modelOverride: options.modelOverride }
                : {}),
            });
          }),
      };
      const handle = runtime.start(runOptions);
      control.handle = handle;
      if (control.stopRequested) handle.cancel("Run stopped");
      else if (control.pendingPause && !options.signal?.aborted) {
        control.pendingPause = false;
        handle.pause();
      }
      const result = await handle.promise;
      return {
        ...result.response,
        runId,
        status: "completed",
        usage: { ...control.usage },
      };
    } catch (error) {
      if (control.stopRequested && control.handle?.status === "cancelled") {
        return {
          ...control.handle.snapshot(),
          runId,
          status: "stopped",
          usage: { ...control.usage },
        };
      }
      if (control.status !== "failed" && control.status !== "stopped") {
        this.setRunStatus(runId, control, "failed");
      }
      throw error;
    } finally {
      this.controls.delete(runId);
    }
  }

  private setActiveAgent(control: RunControl, agent: Agent): void {
    if (agent === control.activeAgent) return;
    const previous = control.entries.get(control.activeAgentId);
    let id = control.agentIds.get(agent);
    if (!id) {
      const entry = [...this.agents.values()].find(
        (candidate) => candidate.agent === agent,
      );
      if (entry) {
        id = entry.id;
        control.entries.set(id, entry);
      } else {
        do {
          id = crypto.randomUUID();
        } while (this.agents.has(id) || control.entries.has(id));
      }
      control.agentIds.set(agent, id);
    }
    control.activeAgent = agent;
    control.activeAgentId = id;
    if (previous) this.refreshEntry(previous, "idle");
    const current = control.entries.get(id);
    if (current) this.refreshEntry(current, control.status);
  }

  private setRunStatus(
    runId: string,
    control: RunControl,
    status: RuntimeAgentStatus,
  ): void {
    control.status = status;
    this.runStatus.set(runId, status);
    const active = control.entries.get(control.activeAgentId);
    if (active) this.refreshEntry(active, status);
    if (status === "completed" || status === "failed" || status === "stopped") {
      this.refreshEntry(control.initialEntry, status);
    }
  }

  private refreshEntry(
    entry: RuntimeAgentEntry,
    fallback: RuntimeAgentStatus,
  ): void {
    // An entry can participate in several runs; a terminal run must not mask an active one.
    const statuses = [...this.controls.values()]
      .filter((run) => run.entries.get(run.activeAgentId) === entry)
      .map((run) => run.status);
    entry.status = statuses.includes("running")
      ? "running"
      : statuses.includes("paused")
        ? "paused"
        : fallback;
    entry.updatedAt = new Date().toISOString();
  }

  private forwardEvent(
    runId: string,
    control: RunControl,
    event: EngineEvent,
  ): void {
    const previousAgentId = control.activeAgentId;
    if (event.type === "agent.handoff") {
      const agent = control.handle?.snapshot().agent;
      if (agent && agent !== control.activeAgent)
        this.setActiveAgent(control, agent);
    }
    const status: Partial<Record<EngineEvent["type"], RuntimeAgentStatus>> = {
      "run.started": "running",
      "run.paused": "paused",
      "run.resumed": "running",
      "run.completed": "completed",
      "run.failed": "failed",
      "run.cancelled": "stopped",
    };
    const nextStatus = status[event.type];
    if (nextStatus) this.setRunStatus(runId, control, nextStatus);

    const metadata: NonNullable<RuntimeEvent["metadata"]> = {};
    for (const [key, value] of Object.entries(event.metadata ?? {})) {
      if (value !== null) metadata[key] = value;
    }
    if (event.toolName !== undefined) metadata.tool = event.toolName;
    if (event.type === "agent.handoff") metadata.fromAgentId = previousAgentId;
    const usage =
      event.type === "model.completed"
        ? control.pendingUsage.shift()
        : event.type === "run.completed" ||
            event.type === "run.failed" ||
            event.type === "run.cancelled"
          ? { ...control.usage }
          : undefined;
    this.eventStore.append({
      id: event.id,
      runId,
      agentId: control.activeAgentId,
      type:
        event.type === "run.cancelled" && control.stopRequested
          ? "run.stopped"
          : event.type,
      timestamp: event.timestamp,
      durationMs: event.durationMs,
      tokenUsage:
        usage ??
        (event.inputTokens !== undefined || event.outputTokens !== undefined
          ? {
              input: event.inputTokens ?? 0,
              output: event.outputTokens ?? 0,
              total: (event.inputTokens ?? 0) + (event.outputTokens ?? 0),
            }
          : undefined),
      metadata: Object.keys(metadata).length ? metadata : undefined,
    });
  }
}

/** OpenAI-backed implementation of the provider contract. Other vendors can implement AgentModelProvider. */
export class OpenAIModelProvider implements AgentModelProvider {
  readonly name = "openai";

  constructor(private readonly client: OpenAI) {}

  async complete(
    options: Parameters<AgentModelProvider["complete"]>[0],
  ): Promise<ChatCompletion> {
    const completion = await requestCompletion(this.client, {
      agent: options.agent,
      history: options.history,
      contextVariables: options.contextVariables,
      modelOverride: options.modelOverride,
      signal: options.signal,
      ...(options.disableProviderRetries
        ? { disableProviderRetries: true }
        : {}),
    });
    return completion as ChatCompletion;
  }
}

export interface WorkflowStep {
  agentId: string;
  messages: ChatCompletionMessageParam[];
  contextVariables?: Record<string, unknown>;
  maxTurns?: number;
}

/** Minimal sequential/parallel workflow helpers, built on the runtime. */
export class AgentWorkflow {
  constructor(private readonly runtime: MonitoringRuntime) {}

  async runSequential(steps: WorkflowStep[]): Promise<RuntimeRunResult[]> {
    const results: RuntimeRunResult[] = [];
    let priorContent: unknown;
    for (const step of steps) {
      const messages =
        priorContent === undefined
          ? step.messages
          : [
              ...step.messages,
              { role: "assistant" as const, content: String(priorContent) },
            ];
      const result = await this.runtime.run({ ...step, messages });
      results.push(result);
      priorContent = result.messages.at(-1)?.content;
    }
    return results;
  }

  async runParallel(steps: WorkflowStep[]): Promise<RuntimeRunResult[]> {
    return Promise.all(steps.map((step) => this.runtime.run(step)));
  }
}

export function createOpenAIClient(apiKey?: string, baseURL?: string): OpenAI {
  if (!apiKey && !process.env.OPENAI_API_KEY) {
    throw new Error(
      "OpenAI API key not found. Set OPENAI_API_KEY or pass a key explicitly.",
    );
  }
  return new OpenAI({
    apiKey: apiKey ?? process.env.OPENAI_API_KEY,
    ...(baseURL ? { baseURL } : {}),
  });
}
