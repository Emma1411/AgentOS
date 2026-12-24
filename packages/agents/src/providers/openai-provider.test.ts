import OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import { Agent } from "../types.js";
import { OpenAIProvider } from "./openai-provider.js";

describe("OpenAIProvider", () => {
  it("converts an SDK completion into the runtime-neutral result", async () => {
    const create = vi.fn().mockResolvedValue({
      model: "gpt-test",
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "tool-1",
                type: "function",
                function: { name: "search", arguments: '{"query":"hello"}' },
              },
            ],
          },
        },
      ],
      usage: { prompt_tokens: 21, completion_tokens: 8 },
    });
    const client = {
      chat: { completions: { create } },
    } as unknown as OpenAI;
    const signal = new AbortController().signal;
    const provider = new OpenAIProvider(client);

    const result = await provider.complete({
      agent: new Agent({ model: "gpt-test" }),
      messages: [{ role: "user", content: "hello" }],
      contextVariables: {},
      signal,
    });

    expect(result).toEqual({
      message: {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "tool-1",
            function: { name: "search", arguments: '{"query":"hello"}' },
          },
        ],
      },
      model: "gpt-test",
      usage: { promptTokens: 21, completionTokens: 8 },
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-test", stream: false }),
      { signal },
    );
  });

  it("fails clearly when OpenAI returns no choices", async () => {
    const client = {
      chat: {
        completions: { create: vi.fn().mockResolvedValue({ choices: [] }) },
      },
    } as unknown as OpenAI;
    const provider = new OpenAIProvider(client);

    await expect(
      provider.complete({
        agent: new Agent(),
        messages: [],
        contextVariables: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("OpenAI returned an empty completion");
  });

  it("disables SDK retries for a budgeted provider request", async () => {
    const create = vi
      .fn()
      .mockResolvedValue({
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    const client = { chat: { completions: { create } } } as unknown as OpenAI;
    const signal = new AbortController().signal;
    await new OpenAIProvider(client).complete({
      agent: new Agent(),
      messages: [],
      contextVariables: {},
      signal,
      disableProviderRetries: true,
    });
    expect(create).toHaveBeenCalledWith(expect.anything(), {
      signal,
      maxRetries: 0,
    });
  });

  it("rejects unsupported tool calls instead of silently discarding them", async () => {
    const client = {
      chat: {
        completions: {
          create: vi.fn().mockResolvedValue({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ type: "custom" }],
                },
              },
            ],
          }),
        },
      },
    } as unknown as OpenAI;
    await expect(
      new OpenAIProvider(client).complete({
        agent: new Agent(),
        messages: [],
        contextVariables: {},
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Unsupported OpenAI tool call type");
  });
});
