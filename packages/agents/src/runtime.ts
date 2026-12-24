import { randomUUID } from "node:crypto";
import { Agent, Response, type AgentFunction } from "./types.js";
import { executeToolCalls, type AgentToolCall } from "./tool-executor.js";
import {
  BudgetExceededError,
  BudgetTracker,
  type BudgetConsumption,
  type RunBudget,
} from "./budget.js";
import { validateFunctionArguments } from "./util.js";

export type RunStatus =
  | "queued"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled";

export type RuntimeEventType =
  | "run.started"
  | "run.paused"
  | "run.resumed"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "agent.started"
  | "agent.handoff"
  | "model.requested"
  | "model.completed"
  | "model.retry"
  | "tool.started"
  | "tool.completed"
  | "tool.failed";

export interface RuntimeEvent {
  id: string;
  runId: string;
  type: RuntimeEventType;
  timestamp: string;
  agentId?: string;
  toolName?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface RuntimeEventSink {
  publish(event: RuntimeEvent): void;
}

export interface RuntimeMessage {
  role: string;
  content?: string | null;
  tool_calls?: AgentToolCall[] | null;
  [key: string]: unknown;
}

export interface ModelRequest {
  agent: Agent;
  messages: RuntimeMessage[];
  contextVariables: Record<string, unknown>;
  modelOverride?: string;
  signal: AbortSignal;
  /** Request that the provider disable automatic retries when usage cannot be reconciled. */
  disableProviderRetries?: boolean;
}

export interface ModelResult {
  message: RuntimeMessage;
  usage?: { promptTokens?: number; completionTokens?: number };
  model?: string;
}

export interface ModelProvider {
  complete(request: ModelRequest): Promise<ModelResult>;
}

export interface RunCheckpoint {
  agent: Agent;
  messages: RuntimeMessage[];
  contextVariables: Record<string, unknown>;
  remainingTurns: number;
  budgetConsumption?: BudgetConsumption;
  checkpointedAt?: number;
}

export interface RunOptions {
  runId?: string;
  agent: Agent;
  messages: RuntimeMessage[];
  contextVariables?: Record<string, unknown>;
  modelOverride?: string;
  maxTurns?: number;
  executeTools?: boolean;
  debug?: boolean;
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
  onCheckpoint?: (checkpoint: RunCheckpoint) => void | Promise<void>;
}

export interface RunResult {
  runId: string;
  response: Response;
  status: "completed";
}

export interface RunHandle {
  id: string;
  readonly status: RunStatus;
  readonly promise: Promise<RunResult>;
  snapshot(): Response;
  pause(): void;
  resume(): void;
  cancel(reason?: string): void;
}

/** Small in-memory event sink. Production persistence/transport can implement RuntimeEventSink. */
export class InMemoryEventStore implements RuntimeEventSink {
  private readonly events: RuntimeEvent[] = [];
  private readonly listeners = new Set<(event: RuntimeEvent) => void>();

  publish(event: RuntimeEvent): void {
    this.events.push({
      ...event,
      metadata: event.metadata ? { ...event.metadata } : undefined,
    });
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken monitoring consumer must not interrupt an agent run.
      }
    }
  }

  list(runId?: string): RuntimeEvent[] {
    return this.events
      .filter((event) => runId === undefined || event.runId === runId)
      .map((event) => ({
        ...event,
        metadata: event.metadata ? { ...event.metadata } : undefined,
      }));
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

interface RunControl {
  status: RunStatus;
  controller: AbortController;
  paused: boolean;
  externalSignal?: AbortSignal;
  externalAbortListener?: () => void;
  resumeGate?: Promise<void>;
  openResumeGate?: () => void;
  snapshot?: () => Response;
}

/** Provider-agnostic, in-process agent runtime with bounded turns and observable lifecycle events. */
export class AgentRuntime {
  private readonly controls = new Map<string, RunControl>();

  constructor(
    private readonly provider: ModelProvider,
    private readonly events: RuntimeEventSink = new InMemoryEventStore(),
  ) {}

  start(options: RunOptions): RunHandle {
    const id = options.runId ?? randomUUID();
    if (!id.trim() || this.controls.has(id))
      throw new Error("Run id must be unique and nonempty");
    const controller = new AbortController();
    const control: RunControl = {
      status: "queued",
      controller,
      paused: false,
      externalSignal: options.signal,
    };
    this.controls.set(id, control);

    if (options.signal) {
      if (options.signal.aborted) controller.abort(options.signal.reason);
      else {
        control.externalAbortListener = () => {
          controller.abort(options.signal?.reason);
          control.openResumeGate?.();
        };
        options.signal.addEventListener(
          "abort",
          control.externalAbortListener,
          { once: true },
        );
      }
    }

    const handle: RunHandle = {
      id,
      get status() {
        return control.status;
      },
      promise: this.execute(id, options, control),
      snapshot: () =>
        control.snapshot?.() ?? new Response({ agent: options.agent }),
      pause: () => this.pause(id),
      resume: () => this.resume(id),
      cancel: (reason) => this.cancel(id, reason),
    };
    return handle;
  }

  pause(runId: string): void {
    const control = this.getControl(runId);
    if (control.status !== "running" || control.paused) return;
    control.paused = true;
    control.status = "paused";
    control.resumeGate = new Promise((resolve) => {
      control.openResumeGate = resolve;
    });
    this.publish(runId, "run.paused");
  }

  resume(runId: string): void {
    const control = this.getControl(runId);
    if (!control.paused) return;
    control.paused = false;
    control.status = "running";
    control.openResumeGate?.();
    control.resumeGate = undefined;
    control.openResumeGate = undefined;
    this.publish(runId, "run.resumed");
  }

  cancel(runId: string, reason = "Run cancelled by caller"): void {
    const control = this.getControl(runId);
    if (["completed", "failed", "cancelled"].includes(control.status)) return;
    control.controller.abort(new Error(reason));
    control.openResumeGate?.();
  }

  private async execute(
    runId: string,
    options: RunOptions,
    control: RunControl,
  ): Promise<RunResult> {
    const startedAt = Date.now();
    let activeAgent = options.agent;
    const contextVariables = { ...(options.contextVariables ?? {}) };
    const initialMessages = structuredClone(options.messages);
    const history = structuredClone(options.messages);
    const maxTurns = options.maxTurns ?? 8;
    let tracker: BudgetTracker;
    let durationTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    control.snapshot = () =>
      new Response({
        messages: structuredClone(history.slice(initialMessages.length)),
        agent: activeAgent,
        context_variables: { ...contextVariables },
      });

    try {
      if (!Number.isInteger(maxTurns) || maxTurns < 1)
        throw new Error("maxTurns must be a positive integer");
      tracker = new BudgetTracker(options.budget, options.budgetConsumption);
      if (tracker.remainingDurationMs !== undefined) {
        durationTimer = setTimeout(() => {
          control.controller.abort(new BudgetExceededError("duration"));
          control.openResumeGate?.();
        }, tracker.remainingDurationMs);
      }
      control.status = "running";
      this.publish(runId, "run.started", activeAgent.name);
      this.publish(runId, "agent.started", activeAgent.name);

      if (options.resumeApprovedTool) {
        const toolCall = options.resumeApprovedTool;
        const tool = activeAgent.functions.find(
          (item: AgentFunction) => item.name === toolCall.function.name,
        );
        if (!tool) throw new Error("Approved tool is no longer registered");
        tracker.assertCanContinue();
        await options.onBeforeToolCall?.();
        tracker.useToolCall();
        this.publish(runId, "tool.started", activeAgent.name, undefined, {
          toolName: tool.name,
        });
        const result = await this.awaitWithAbort(
          executeToolCalls([toolCall], [tool], contextVariables, options.debug),
          control.controller.signal,
        );
        history.push(...(result.messages as RuntimeMessage[]));
        this.mergeContext(contextVariables, result.context_variables);
        await options.onHistory?.(structuredClone(history));
        await options.onToolSettled?.({
          toolCall,
          result: structuredClone(result.messages as RuntimeMessage[]),
        });
        this.publish(
          runId,
          result.messages[0]?.content?.startsWith("Error:")
            ? "tool.failed"
            : "tool.completed",
          activeAgent.name,
          undefined,
          { toolName: tool.name },
        );
        if (result.agent && result.agent !== activeAgent) {
          tracker.useHandoff();
          const previousAgent = activeAgent;
          activeAgent = result.agent;
          this.publish(runId, "agent.handoff", activeAgent.name, undefined, {
            from: previousAgent.name,
            to: activeAgent.name,
          });
          this.publish(runId, "agent.started", activeAgent.name);
        }
      } else if (options.resumeRejectedTool) {
        history.push({
          role: "tool",
          tool_call_id: options.resumeRejectedTool.toolCallId,
          tool_name: options.resumeRejectedTool.toolName,
          content:
            "Error: Tool call rejected or expired; the tool was not executed.",
        });
        await options.onHistory?.(structuredClone(history));
      }

      for (
        let turn =
          options.resumeApprovedTool || options.resumeRejectedTool ? 1 : 0;
        turn < maxTurns;
        turn += 1
      ) {
        await this.waitUntilRunning(control);
        this.throwIfAborted(control.controller.signal);
        tracker.assertCanContinue();
        await options.onBeforeModelRequest?.();
        this.publish(runId, "model.requested", activeAgent.name, undefined, {
          turn: turn + 1,
        });
        const modelStartedAt = Date.now();
        const completion = await this.completeWithRetry(
          runId,
          options,
          activeAgent,
          history,
          contextVariables,
          control,
          turn,
        );
        await this.waitUntilRunning(control);
        this.throwIfAborted(control.controller.signal);
        this.publish(
          runId,
          "model.completed",
          activeAgent.name,
          Date.now() - modelStartedAt,
          {
            ...(completion.usage?.promptTokens === undefined
              ? {}
              : { inputTokens: completion.usage.promptTokens }),
            ...(completion.usage?.completionTokens === undefined
              ? {}
              : { outputTokens: completion.usage.completionTokens }),
            ...(completion.model === undefined
              ? {}
              : { model: completion.model }),
          },
        );

        const assistantMessage: RuntimeMessage = {
          ...completion.message,
          role: "assistant",
          sender: activeAgent.name,
        };
        history.push(assistantMessage);
        await options.onHistory?.(structuredClone(history));
        tracker.addTokens(
          completion.usage?.promptTokens,
          completion.usage?.completionTokens,
        );
        const toolCalls = assistantMessage.tool_calls;
        if (options.executeTools === false || !toolCalls?.length) {
          finished = true;
          break;
        }
        const turnAgent = activeAgent;

        for (const toolCall of toolCalls) {
          await this.waitUntilRunning(control);
          this.throwIfAborted(control.controller.signal);
          tracker.assertCanContinue();
          const toolName = toolCall.function.name;
          const tool = turnAgent.functions.find(
            (item: AgentFunction) => item.name === toolName,
          );
          let authorizationArguments: Record<string, unknown> | undefined;
          if (tool && options.authorizeToolCall) {
            try {
              const parsed: unknown = JSON.parse(toolCall.function.arguments);
              const input =
                parsed !== null &&
                typeof parsed === "object" &&
                !Array.isArray(parsed)
                  ? { ...(parsed as Record<string, unknown>) }
                  : parsed;
              if (
                input !== null &&
                typeof input === "object" &&
                !Array.isArray(input) &&
                Object.hasOwn(tool.descriptor.parameters, "context_variables")
              ) {
                (input as Record<string, unknown>).context_variables =
                  contextVariables;
              }
              authorizationArguments = validateFunctionArguments(
                input,
                tool.descriptor,
              );
            } catch {
              // Let the executor report malformed arguments without granting access to a tool.
            }
          }
          const allowed =
            !options.authorizeToolCall || !tool || !authorizationArguments
              ? !options.authorizeToolCall
              : await options.authorizeToolCall({
                  toolCall,
                  agent: turnAgent,
                  remainingTurns: maxTurns - turn,
                  budget: options.budget,
                  budgetConsumption: tracker.snapshot(),
                  signal: control.controller.signal,
                  arguments: authorizationArguments,
                  messages: structuredClone(history),
                  contextVariables: structuredClone(contextVariables),
                });
          if (!allowed) {
            history.push({
              role: "tool",
              tool_call_id: toolCall.id,
              tool_name: toolName,
              content: "Error: Tool call denied by policy or approval.",
            });
            await options.onHistory?.(structuredClone(history));
            this.publish(runId, "tool.failed", turnAgent.name, undefined, {
              toolName,
            });
            continue;
          }

          tracker.assertCanContinue();
          await options.onBeforeToolCall?.();
          tracker.useToolCall();
          this.publish(runId, "tool.started", turnAgent.name, undefined, {
            toolName,
          });
          const toolStartedAt = Date.now();
          const result = await this.awaitWithAbort(
            executeToolCalls(
              [toolCall],
              tool ? [tool] : [],
              contextVariables,
              options.debug,
            ),
            control.controller.signal,
          );
          await this.waitUntilRunning(control);
          this.throwIfAborted(control.controller.signal);
          history.push(...(result.messages as RuntimeMessage[]));
          await options.onHistory?.(structuredClone(history));
          this.mergeContext(contextVariables, result.context_variables);
          await options.onToolSettled?.({
            toolCall,
            result: structuredClone(result.messages as RuntimeMessage[]),
          });
          this.publish(
            runId,
            result.messages[0]?.content?.startsWith("Error:")
              ? "tool.failed"
              : "tool.completed",
            turnAgent.name,
            Date.now() - toolStartedAt,
            { toolName },
          );
          if (result.agent && result.agent !== activeAgent) {
            tracker.useHandoff();
            const previousAgent = activeAgent;
            activeAgent = result.agent;
            this.publish(runId, "agent.handoff", activeAgent.name, undefined, {
              from: previousAgent.name,
              to: activeAgent.name,
            });
            this.publish(runId, "agent.started", activeAgent.name);
          }
        }
        this.throwIfAborted(control.controller.signal);
        if (options.onCheckpoint) {
          await options.onCheckpoint({
            agent: activeAgent,
            messages: structuredClone(history),
            contextVariables: structuredClone(contextVariables),
            remainingTurns: maxTurns - turn - 1,
            ...(options.budget
              ? {
                  budgetConsumption: tracker.snapshot(),
                  checkpointedAt: Date.now(),
                }
              : {}),
          });
        }
      }

      if (!finished) throw new BudgetExceededError("turns");
      this.throwIfAborted(control.controller.signal);
      control.status = "completed";
      this.publish(
        runId,
        "run.completed",
        activeAgent.name,
        Date.now() - startedAt,
      );
      return {
        runId,
        status: "completed",
        response: new Response({
          messages: history.slice(initialMessages.length),
          agent: activeAgent,
          context_variables: contextVariables,
        }),
      };
    } catch (error) {
      const reason = control.controller.signal.reason;
      if (
        control.controller.signal.aborted &&
        !(reason instanceof BudgetExceededError)
      ) {
        control.status = "cancelled";
        this.publish(
          runId,
          "run.cancelled",
          activeAgent.name,
          Date.now() - startedAt,
        );
      } else {
        control.status = "failed";
        this.publish(
          runId,
          "run.failed",
          activeAgent.name,
          Date.now() - startedAt,
          {
            error:
              error instanceof Error ? error.name : "Unknown runtime error",
            ...(error instanceof BudgetExceededError
              ? { limit: error.limit }
              : {}),
          },
        );
      }
      throw error;
    } finally {
      if (durationTimer !== undefined) clearTimeout(durationTimer);
      if (control.externalSignal && control.externalAbortListener) {
        control.externalSignal.removeEventListener(
          "abort",
          control.externalAbortListener,
        );
      }
      this.controls.delete(runId);
    }
  }

  private async waitUntilRunning(control: RunControl): Promise<void> {
    while (control.paused) {
      await control.resumeGate;
      this.throwIfAborted(control.controller.signal);
    }
    if (control.status === "queued") control.status = "running";
  }

  private async completeWithRetry(
    runId: string,
    options: RunOptions,
    agent: Agent,
    messages: RuntimeMessage[],
    contextVariables: Record<string, unknown>,
    control: RunControl,
    turn: number,
  ): Promise<ModelResult> {
    const retries = options.maxRetries ?? 0;
    if (!Number.isInteger(retries) || retries < 0 || retries > 5) {
      throw new Error("maxRetries must be an integer between 0 and 5");
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1)
    ) {
      throw new Error("timeoutMs must be a positive integer");
    }

    for (let attempt = 0; ; attempt += 1) {
      await this.waitUntilRunning(control);
      this.throwIfAborted(control.controller.signal);
      const requestController = new AbortController();
      const abortFromRun = () =>
        requestController.abort(control.controller.signal.reason);
      control.controller.signal.addEventListener("abort", abortFromRun, {
        once: true,
      });
      const timeout =
        options.timeoutMs === undefined
          ? undefined
          : setTimeout(
              () =>
                requestController.abort(new Error("Model request timed out")),
              options.timeoutMs,
            );

      try {
        const result = await this.awaitWithAbort(
          this.provider.complete({
            agent,
            messages,
            contextVariables,
            modelOverride: options.modelOverride,
            signal: requestController.signal,
            ...(options.budget?.maxTotalTokens === undefined
              ? {}
              : { disableProviderRetries: true }),
          }),
          requestController.signal,
        );
        this.throwIfAborted(control.controller.signal);
        return result;
      } catch (error) {
        this.throwIfAborted(control.controller.signal);
        if (
          requestController.signal.aborted &&
          options.timeoutMs !== undefined
        ) {
          throw new Error("Model request timed out");
        }
        if (options.budget?.maxTotalTokens !== undefined || attempt >= retries)
          throw error;
        this.publish(runId, "model.retry", agent.name, undefined, {
          turn: turn + 1,
          attempt: attempt + 1,
        });
        await this.awaitWithAbort(
          new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min(250 * 2 ** attempt, 2_000)),
          ),
          control.controller.signal,
        );
      } finally {
        control.controller.signal.removeEventListener("abort", abortFromRun);
        if (timeout !== undefined) clearTimeout(timeout);
      }
    }
  }

  private awaitWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted)
      return Promise.reject(signal.reason ?? new Error("Operation aborted"));
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener("abort", onAbort);
        reject(signal.reason ?? new Error("Operation aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private getControl(runId: string): RunControl {
    const control = this.controls.get(runId);
    if (!control) throw new Error(`Unknown or finished run: ${runId}`);
    return control;
  }

  private throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw signal.reason ?? new Error("Run cancelled");
  }

  private mergeContext(
    target: Record<string, unknown>,
    updates: Record<string, unknown>,
  ): void {
    for (const [key, value] of Object.entries(updates)) {
      if (key !== "__proto__" && key !== "prototype" && key !== "constructor")
        target[key] = value;
    }
  }

  private publish(
    runId: string,
    type: RuntimeEventType,
    agentId?: string,
    durationMs?: number,
    metadata?: RuntimeEvent["metadata"],
  ): void {
    const { toolName, inputTokens, outputTokens, ...safeMetadata } =
      metadata ?? {};
    const event: RuntimeEvent = {
      id: randomUUID(),
      runId,
      type,
      timestamp: new Date().toISOString(),
      agentId,
      durationMs,
      toolName: typeof toolName === "string" ? toolName : undefined,
      inputTokens: typeof inputTokens === "number" ? inputTokens : undefined,
      outputTokens: typeof outputTokens === "number" ? outputTokens : undefined,
      metadata: Object.keys(safeMetadata).length > 0 ? safeMetadata : undefined,
    };
    this.events.publish(event);
  }
}
