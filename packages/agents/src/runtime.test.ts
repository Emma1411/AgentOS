import { describe, expect, it, vi } from "vitest";
import { Agent, Result, type AgentFunction } from "./types.js";
import {
  AgentRuntime,
  InMemoryEventStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResult,
} from "./runtime.js";

function providerWith(...results: ModelResult[]): ModelProvider {
  return {
    complete: vi.fn(async () => {
      const result = results.shift();
      if (!result) throw new Error("No mocked completion available");
      return result;
    }),
  };
}

describe("AgentRuntime", () => {
  it("runs a tool-call loop, updates context and emits observable events", async () => {
    const eventStore = new InMemoryEventStore();
    const weather: AgentFunction = {
      name: "weather",
      descriptor: {
        name: "weather",
        description: "Get weather",
        parameters: {
          city: { type: "string", required: true, description: "City" },
          context_variables: {
            type: "object",
            required: false,
            description: "Context",
          },
        },
      },
      func: ({ city }) =>
        new Result({
          value: `Sunny in ${city}`,
          context_variables: { lastCity: city },
        }),
    };
    const agent = new Agent({ name: "Weather", functions: [weather] });
    const provider = providerWith(
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "tool-1",
              function: { name: "weather", arguments: '{"city":"Paris"}' },
            },
          ],
        },
        model: "mock-model",
        usage: { promptTokens: 12, completionTokens: 4 },
      },
      {
        message: { role: "assistant", content: "Sunny in Paris" },
        usage: { promptTokens: 16, completionTokens: 5 },
      },
    );
    const runtime = new AgentRuntime(provider, eventStore);

    const result = await runtime.start({
      agent,
      messages: [{ role: "user", content: "Weather in Paris?" }],
      contextVariables: { requestId: "req-1" },
    }).promise;

    expect(result.status).toBe("completed");
    expect(result.response.messages).toHaveLength(3);
    expect(result.response.messages[1]).toMatchObject({
      role: "tool",
      content: "Sunny in Paris",
    });
    expect(result.response.context_variables).toEqual({
      requestId: "req-1",
      lastCity: "Paris",
    });
    expect(eventStore.list(result.runId).map((event) => event.type)).toEqual([
      "run.started",
      "agent.started",
      "model.requested",
      "model.completed",
      "tool.started",
      "tool.completed",
      "model.requested",
      "model.completed",
      "run.completed",
    ]);
    expect(
      eventStore
        .list(result.runId)
        .find((event) => event.type === "model.completed"),
    ).toMatchObject({
      inputTokens: 12,
      outputTokens: 4,
    });
  });

  it("hands off to an agent returned from a tool", async () => {
    const specialist = new Agent({ name: "Specialist" });
    const transfer: AgentFunction = {
      name: "transfer",
      descriptor: { name: "transfer", description: "Transfer", parameters: {} },
      func: () => specialist,
    };
    const provider = providerWith(
      {
        message: {
          role: "assistant",
          tool_calls: [
            {
              id: "handoff-1",
              function: { name: "transfer", arguments: "{}" },
            },
          ],
        },
      },
      { message: { role: "assistant", content: "Specialist response" } },
    );
    const events = new InMemoryEventStore();
    const result = await new AgentRuntime(provider, events).start({
      agent: new Agent({ name: "Coordinator", functions: [transfer] }),
      messages: [{ role: "user", content: "Help" }],
    }).promise;

    expect(result.response.agent).toBe(specialist);
    expect(
      events.list(result.runId).some((event) => event.type === "agent.handoff"),
    ).toBe(true);
    expect(
      events.list(result.runId).find((event) => event.type === "agent.handoff")
        ?.metadata,
    ).toEqual({ from: "Coordinator", to: "Specialist" });
  });

  it("does not grant an extra model turn when resuming an approved tool", async () => {
    const tool = vi.fn(() => "done");
    const provider = providerWith({
      message: { role: "assistant", content: "unexpected" },
    });
    const handle = new AgentRuntime(provider).start({
      agent: new Agent({
        functions: [
          {
            name: "work",
            func: tool,
            descriptor: { name: "work", description: "work", parameters: {} },
          },
        ],
      }),
      messages: [],
      maxTurns: 1,
      resumeApprovedTool: {
        id: "tool-1",
        function: { name: "work", arguments: "{}" },
      },
    });
    await expect(handle.promise).rejects.toMatchObject({ limit: "turns" });
    expect(tool).toHaveBeenCalledOnce();
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it("preserves a handoff returned by a resumed approved tool", async () => {
    const specialist = new Agent({ name: "Specialist" });
    const provider = providerWith({
      message: { role: "assistant", content: "done" },
    });
    const events = new InMemoryEventStore();
    const result = await new AgentRuntime(provider, events).start({
      agent: new Agent({
        name: "Coordinator",
        functions: [
          {
            name: "transfer",
            func: () => specialist,
            descriptor: {
              name: "transfer",
              description: "transfer",
              parameters: {},
            },
          },
        ],
      }),
      messages: [],
      maxTurns: 2,
      resumeApprovedTool: {
        id: "tool-1",
        function: { name: "transfer", arguments: "{}" },
      },
    }).promise;
    expect(result.response.agent).toBe(specialist);
    expect(provider.complete).toHaveBeenCalledOnce();
    expect(
      events.list(result.runId).some((event) => event.type === "agent.handoff"),
    ).toBe(true);
  });

  it("awaits an asynchronous tool before the next model turn", async () => {
    let release!: (value: string) => void;
    const tool = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const provider = providerWith(
      {
        message: {
          role: "assistant",
          tool_calls: [
            { id: "tool-1", function: { name: "async-tool", arguments: "{}" } },
          ],
        },
      },
      { message: { role: "assistant", content: "done" } },
    );
    const handle = new AgentRuntime(provider).start({
      agent: new Agent({
        functions: [
          {
            name: "async-tool",
            func: tool,
            descriptor: {
              name: "async-tool",
              description: "async",
              parameters: {},
            },
          },
        ],
      }),
      messages: [],
    });
    await vi.waitFor(() => expect(tool).toHaveBeenCalledOnce());
    expect(provider.complete).toHaveBeenCalledTimes(1);
    release("resolved result");
    const result = await handle.promise;
    expect(result.response.messages).toContainEqual(
      expect.objectContaining({ role: "tool", content: "resolved result" }),
    );
    expect(provider.complete).toHaveBeenCalledTimes(2);
  });

  it("cancels a run waiting for an asynchronous tool without waiting for the tool", async () => {
    const tool = vi.fn(() => new Promise<string>(() => {}));
    const provider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "tool-1", function: { name: "slow", arguments: "{}" } },
        ],
      },
    });
    const handle = new AgentRuntime(provider).start({
      agent: new Agent({
        functions: [
          {
            name: "slow",
            func: tool,
            descriptor: { name: "slow", description: "slow", parameters: {} },
          },
        ],
      }),
      messages: [],
    });
    await vi.waitFor(() => expect(tool).toHaveBeenCalledOnce());
    handle.cancel("stop while waiting");
    await expect(handle.promise).rejects.toThrow("stop while waiting");
    expect(handle.status).toBe("cancelled");
  });

  it("enforces a finite turn limit", async () => {
    const provider = providerWith(
      { message: { role: "assistant", content: "first" } },
      { message: { role: "assistant", content: "second" } },
    );
    const result = await new AgentRuntime(provider).start({
      agent: new Agent(),
      messages: [{ role: "user", content: "start" }],
      maxTurns: 1,
    }).promise;

    expect(result.response.messages).toHaveLength(1);
    expect(provider.complete).toHaveBeenCalledOnce();
  });

  it("fails with the turns limit when the last turn still requests tools", async () => {
    const events = new InMemoryEventStore();
    const tool = vi.fn(() => "called");
    const provider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "call", function: { name: "work", arguments: "{}" } },
        ],
      },
    });
    const handle = new AgentRuntime(provider, events).start({
      agent: new Agent({
        functions: [
          {
            name: "work",
            func: tool,
            descriptor: { name: "work", description: "work", parameters: {} },
          },
        ],
      }),
      messages: [],
      maxTurns: 1,
    });

    await expect(handle.promise).rejects.toMatchObject({
      name: "BudgetExceededError",
      limit: "turns",
    });
    expect(handle.status).toBe("failed");
    expect(tool).toHaveBeenCalledOnce();
    expect(events.list(handle.id).at(-1)).toMatchObject({
      type: "run.failed",
      metadata: { limit: "turns" },
    });
  });

  it("enforces the token budget before executing more tools", async () => {
    const tool = vi.fn(() => "called");
    const provider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "call", function: { name: "work", arguments: "{}" } },
        ],
      },
      usage: { promptTokens: 7, completionTokens: 3 },
    });
    const handle = new AgentRuntime(provider).start({
      agent: new Agent({
        functions: [
          {
            name: "work",
            func: tool,
            descriptor: { name: "work", description: "work", parameters: {} },
          },
        ],
      }),
      messages: [],
      budget: { maxTotalTokens: 10 },
    });

    await expect(handle.promise).rejects.toMatchObject({
      name: "BudgetExceededError",
      limit: "tokens",
    });
    expect(tool).not.toHaveBeenCalled();
  });

  it.each([
    undefined,
    { promptTokens: 1 },
    { promptTokens: -1, completionTokens: 2 },
    { promptTokens: NaN, completionTokens: 2 },
    { promptTokens: 1.5, completionTokens: 2 },
    { promptTokens: Number.MAX_SAFE_INTEGER, completionTokens: 1 },
  ])(
    "stops token-budgeted runs before tools when provider usage is unusable: %j",
    async (usage) => {
      const tool = vi.fn(() => "called");
      const provider = providerWith({
        message: {
          role: "assistant",
          tool_calls: [
            { id: "call", function: { name: "work", arguments: "{}" } },
          ],
        },
        usage,
      });
      const events = new InMemoryEventStore();
      const handle = new AgentRuntime(provider, events).start({
        agent: new Agent({
          functions: [
            {
              name: "work",
              func: tool,
              descriptor: { name: "work", description: "work", parameters: {} },
            },
          ],
        }),
        messages: [],
        budget: { maxTotalTokens: 10 },
      });
      await expect(handle.promise).rejects.toMatchObject({
        name: "BudgetUsageUnavailableError",
      });
      expect(tool).not.toHaveBeenCalled();
      expect(provider.complete).toHaveBeenCalledOnce();
      expect(events.list(handle.id).map((event) => event.type)).toContain(
        "model.completed",
      );
    },
  );

  it("accepts explicitly reported zero token usage and allows missing usage without a token budget", async () => {
    const zero = providerWith({
      message: { role: "assistant", content: "ok" },
      usage: { promptTokens: 0, completionTokens: 0 },
    });
    await expect(
      new AgentRuntime(zero).start({
        agent: new Agent(),
        messages: [],
        budget: { maxTotalTokens: 1 },
      }).promise,
    ).resolves.toMatchObject({ status: "completed" });
    const absent = providerWith({
      message: { role: "assistant", content: "ok" },
    });
    await expect(
      new AgentRuntime(absent).start({
        agent: new Agent(),
        messages: [],
        budget: { maxToolCalls: 1 },
      }).promise,
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("rejects budgets exceeding safe integer precision", async () => {
    const provider = providerWith({
      message: { role: "assistant", content: "not called" },
    });
    const handle = new AgentRuntime(provider).start({
      agent: new Agent(),
      messages: [],
      budget: { maxTotalTokens: Number.MAX_SAFE_INTEGER + 1 },
    });
    await expect(handle.promise).rejects.toThrow("maxTotalTokens");
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it("aborts a run when its duration budget expires", async () => {
    const provider: ModelProvider = {
      complete: vi.fn(() => new Promise<ModelResult>(() => {})),
    };
    const events = new InMemoryEventStore();
    const handle = new AgentRuntime(provider, events).start({
      agent: new Agent(),
      messages: [],
      budget: { maxDurationMs: 20 },
    });

    await expect(handle.promise).rejects.toMatchObject({
      name: "BudgetExceededError",
      limit: "duration",
    });
    expect(handle.status).toBe("failed");
    expect(events.list(handle.id).at(-1)).toMatchObject({
      type: "run.failed",
      metadata: { limit: "duration" },
    });
  });

  it("enforces the tool-call budget before invoking the next tool", async () => {
    const tool = vi.fn(() => "called");
    const provider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "call", function: { name: "work", arguments: "{}" } },
        ],
      },
    });
    const handle = new AgentRuntime(provider).start({
      agent: new Agent({
        functions: [
          {
            name: "work",
            func: tool,
            descriptor: { name: "work", description: "work", parameters: {} },
          },
        ],
      }),
      messages: [],
      budget: { maxToolCalls: 0 },
    });

    await expect(handle.promise).rejects.toMatchObject({
      name: "BudgetExceededError",
      limit: "toolCalls",
    });
    expect(tool).not.toHaveBeenCalled();
  });

  it("does not call the model or tools when their preflight persistence hook fails", async () => {
    const modelProvider = providerWith({
      message: { role: "assistant", content: "unexpected" },
    });
    const modelRun = new AgentRuntime(modelProvider).start({
      agent: new Agent(),
      messages: [],
      onBeforeModelRequest: () => {
        throw new Error("persistence failed");
      },
    });
    await expect(modelRun.promise).rejects.toThrow("persistence failed");
    expect(modelProvider.complete).not.toHaveBeenCalled();

    const tool = vi.fn(() => "unexpected");
    const toolProvider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "call", function: { name: "work", arguments: "{}" } },
        ],
      },
    });
    const toolRun = new AgentRuntime(toolProvider).start({
      agent: new Agent({
        functions: [
          {
            name: "work",
            func: tool,
            descriptor: { name: "work", description: "work", parameters: {} },
          },
        ],
      }),
      messages: [],
      onBeforeToolCall: () => {
        throw new Error("persistence failed");
      },
    });
    await expect(toolRun.promise).rejects.toThrow("persistence failed");
    expect(tool).not.toHaveBeenCalled();
  });

  it("enforces the handoff budget when a tool transfers control", async () => {
    const specialist = new Agent({ name: "Specialist" });
    const provider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "call", function: { name: "transfer", arguments: "{}" } },
        ],
      },
    });
    const handle = new AgentRuntime(provider).start({
      agent: new Agent({
        functions: [
          {
            name: "transfer",
            func: () => specialist,
            descriptor: {
              name: "transfer",
              description: "transfer",
              parameters: {},
            },
          },
        ],
      }),
      messages: [],
      budget: { maxHandoffs: 0 },
    });

    await expect(handle.promise).rejects.toMatchObject({
      name: "BudgetExceededError",
      limit: "handoffs",
    });
  });

  it("keeps processing a tool batch with the agent that requested it after a handoff", async () => {
    const specialist = new Agent({ name: "Specialist" });
    const followingTool = vi.fn(() => "coordinator tool result");
    const provider = providerWith(
      {
        message: {
          role: "assistant",
          tool_calls: [
            { id: "handoff", function: { name: "transfer", arguments: "{}" } },
            {
              id: "following",
              function: { name: "coordinator-only", arguments: "{}" },
            },
          ],
        },
      },
      { message: { role: "assistant", content: "done" } },
    );
    const result = await new AgentRuntime(provider).start({
      agent: new Agent({
        name: "Coordinator",
        functions: [
          {
            name: "transfer",
            func: () => specialist,
            descriptor: {
              name: "transfer",
              description: "transfer",
              parameters: {},
            },
          },
          {
            name: "coordinator-only",
            func: followingTool,
            descriptor: {
              name: "coordinator-only",
              description: "coordinator only",
              parameters: {},
            },
          },
        ],
      }),
      messages: [],
    }).promise;

    expect(followingTool).toHaveBeenCalledOnce();
    expect(result.response.messages).toContainEqual(
      expect.objectContaining({
        role: "tool",
        content: "coordinator tool result",
      }),
    );
  });

  it("does not execute tools when executeTools is disabled", async () => {
    const tool = vi.fn(() => "should not execute");
    const agent = new Agent({
      functions: [
        {
          name: "dangerous",
          func: tool,
          descriptor: {
            name: "dangerous",
            description: "tool",
            parameters: {},
          },
        },
      ],
    });
    const provider = providerWith({
      message: {
        role: "assistant",
        tool_calls: [
          { id: "call", function: { name: "dangerous", arguments: "{}" } },
        ],
      },
    });

    await new AgentRuntime(provider).start({
      agent,
      messages: [],
      executeTools: false,
    }).promise;

    expect(tool).not.toHaveBeenCalled();
  });

  it("supports pause and resume between model turns", async () => {
    let resolveFirst!: (result: ModelResult) => void;
    const first = new Promise<ModelResult>((resolve) => {
      resolveFirst = resolve;
    });
    const provider: ModelProvider = {
      complete: vi
        .fn()
        .mockReturnValueOnce(first)
        .mockResolvedValueOnce({
          message: { role: "assistant", content: "done" },
        }),
    };
    const events = new InMemoryEventStore();
    const handle = new AgentRuntime(provider, events).start({
      agent: new Agent(),
      messages: [],
    });
    await vi.waitFor(() => expect(provider.complete).toHaveBeenCalledOnce());
    handle.pause();
    resolveFirst({ message: { role: "assistant", content: "first" } });

    await vi.waitFor(() => expect(handle.status).toBe("paused"));
    expect(provider.complete).toHaveBeenCalledOnce();
    handle.resume();
    await handle.promise;

    expect(events.list(handle.id).map((event) => event.type)).toContain(
      "run.paused",
    );
    expect(events.list(handle.id).map((event) => event.type)).toContain(
      "run.resumed",
    );
  });

  it("cancels a run and emits a cancellation event", async () => {
    const provider: ModelProvider = {
      complete: vi.fn(
        (request: ModelRequest) =>
          new Promise<ModelResult>((_resolve, reject) => {
            request.signal.addEventListener(
              "abort",
              () => reject(request.signal.reason),
              { once: true },
            );
          }),
      ),
    };
    const events = new InMemoryEventStore();
    const handle = new AgentRuntime(provider, events).start({
      agent: new Agent(),
      messages: [],
    });
    handle.cancel("operator stop");

    await expect(handle.promise).rejects.toThrow("operator stop");
    expect(handle.status).toBe("cancelled");
    expect(events.list(handle.id).at(-1)?.type).toBe("run.cancelled");
  });

  it("emits failure without exposing messages in event metadata", async () => {
    const events = new InMemoryEventStore();
    const runtime = new AgentRuntime(
      {
        complete: async () => {
          throw new Error("provider unavailable");
        },
      },
      events,
    );
    const handle = runtime.start({
      agent: new Agent(),
      messages: [{ role: "user", content: "private prompt" }],
    });

    await expect(handle.promise).rejects.toThrow("provider unavailable");
    const failure = events.list(handle.id).at(-1);
    expect(failure?.type).toBe("run.failed");
    expect(JSON.stringify(failure)).not.toContain("private prompt");
  });

  it("retries a failed provider request and emits a retry event", async () => {
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "ok" },
      });
    const events = new InMemoryEventStore();
    const handle = new AgentRuntime({ complete }, events).start({
      agent: new Agent(),
      messages: [],
      maxRetries: 1,
    });
    await expect(handle.promise).resolves.toMatchObject({
      status: "completed",
    });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(
      events.list(handle.id).some((event) => event.type === "model.retry"),
    ).toBe(true);
  });

  it("does not retry a failed model call when a token budget is active", async () => {
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error("provider failed"))
      .mockResolvedValueOnce({
        message: { role: "assistant", content: "unexpected" },
        usage: { promptTokens: 1, completionTokens: 1 },
      });
    const events = new InMemoryEventStore();
    const handle = new AgentRuntime({ complete }, events).start({
      agent: new Agent(),
      messages: [],
      maxRetries: 3,
      budget: { maxTotalTokens: 100 },
    });
    await expect(handle.promise).rejects.toThrow("provider failed");
    expect(complete).toHaveBeenCalledOnce();
    expect(complete.mock.calls[0][0]).toMatchObject({
      disableProviderRetries: true,
    });
    expect(
      events.list(handle.id).some((event) => event.type === "model.retry"),
    ).toBe(false);
  });

  it("does not retry a timed-out model call with a token budget", async () => {
    const complete = vi.fn(() => new Promise<ModelResult>(() => {}));
    const handle = new AgentRuntime({ complete }).start({
      agent: new Agent(),
      messages: [],
      timeoutMs: 20,
      maxRetries: 2,
      budget: { maxTotalTokens: 100 },
    });
    await expect(handle.promise).rejects.toThrow("Model request timed out");
    expect(complete).toHaveBeenCalledOnce();
  });

  it("retains configured retries for other budget types", async () => {
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce({ message: { role: "assistant", content: "ok" } });
    const handle = new AgentRuntime({ complete }).start({
      agent: new Agent(),
      messages: [],
      maxRetries: 1,
      budget: { maxToolCalls: 1 },
    });
    await expect(handle.promise).resolves.toMatchObject({
      status: "completed",
    });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[0][0]).not.toHaveProperty(
      "disableProviderRetries",
    );
  });

  it("times out even when the provider ignores cancellation", async () => {
    const complete = vi.fn(() => new Promise<ModelResult>(() => {}));
    const handle = new AgentRuntime({ complete }).start({
      agent: new Agent(),
      messages: [],
      timeoutMs: 20,
    });
    await expect(handle.promise).rejects.toThrow("Model request timed out");
    expect(handle.status).toBe("failed");
  });

  it("cancels a paused run when the external signal aborts", async () => {
    let resolveCompletion!: (result: ModelResult) => void;
    const complete = vi.fn(
      () =>
        new Promise<ModelResult>((resolve) => {
          resolveCompletion = resolve;
        }),
    );
    const controller = new AbortController();
    const handle = new AgentRuntime({ complete }).start({
      agent: new Agent(),
      messages: [],
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    handle.pause();
    resolveCompletion({
      message: { role: "assistant", content: "not yet processed" },
    });
    controller.abort(new Error("external stop"));
    await expect(handle.promise).rejects.toThrow("external stop");
    expect(handle.status).toBe("cancelled");
  });
});
