/*
 * Adapted from Swarm.getChatCompletion in pluralityai/agents src/core.ts.
 * Upstream commit: b3016b4b813d4336948b503bf8179635f75293c7.
 * Copyright 2024 Plurality AI; licensed under Apache-2.0.
 * Extracted request preparation to an independently testable adapter.
 * Upstream: https://github.com/pluralityai/agents
 */
import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsBase,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionCreateParamsStreaming,
  ChatCompletionMessageParam,
  ChatCompletionTool,
} from "openai/resources/chat/completions";
import type { Agent } from "./types.js";
import { functionDescriptorToJson, logDebugMessage } from "./util.js";

const CONTEXT_VARIABLES_NAME = "context_variables";

export interface CompletionRequestOptions {
  agent: Agent;
  history: ChatCompletionMessageParam[];
  contextVariables?: Record<string, unknown>;
  modelOverride?: string;
  stream?: boolean;
  debug?: boolean;
  signal?: AbortSignal;
  disableProviderRetries?: boolean;
}

/** Build an OpenAI chat-completions payload without mutating agent descriptors or history. */
export function buildCompletionRequest(
  options: CompletionRequestOptions,
): ChatCompletionCreateParamsBase {
  const {
    agent,
    history,
    contextVariables = {},
    modelOverride,
    stream = false,
    debug = false,
  } = options;

  const instructions =
    typeof agent.instructions === "function"
      ? agent.instructions({ ...contextVariables })
      : agent.instructions;
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: instructions },
    ...history.map((message): ChatCompletionMessageParam => {
      if (message.role === "assistant") {
        const assistant = message as typeof message & {
          reasoning_content?: unknown;
        };
        return {
          role: "assistant",
          ...("content" in message ? { content: message.content } : {}),
          ...(message.tool_calls
            ? {
                tool_calls: message.tool_calls.map((call) => ({
                  ...call,
                  type: call.type ?? "function",
                })),
              }
            : {}),
          ...("reasoning_content" in assistant
            ? { reasoning_content: assistant.reasoning_content }
            : {}),
        } as ChatCompletionMessageParam;
      }
      if (message.role === "tool") {
        return {
          role: "tool",
          content: message.content,
          tool_call_id: message.tool_call_id,
        };
      }
      return message;
    }),
  ];

  const tools = agent.functions.map((agentFunction) => {
    const tool = functionDescriptorToJson(agentFunction.descriptor);
    const parameters = tool.function.parameters as {
      properties: Record<string, unknown>;
      required: string[];
    };

    delete parameters.properties[CONTEXT_VARIABLES_NAME];
    parameters.required = parameters.required.filter(
      (name) => name !== CONTEXT_VARIABLES_NAME,
    );
    return tool as ChatCompletionTool;
  });

  const request: ChatCompletionCreateParamsBase = {
    model: modelOverride || agent.model,
    messages,
    tools: tools.length > 0 ? tools : undefined,
    tool_choice:
      agent.tool_choice as ChatCompletionCreateParamsBase["tool_choice"],
    stream,
  };

  if (tools.length > 0 && agent.parallel_tool_calls === false)
    request.parallel_tool_calls = false;

  // Do not log prompts or context: both may contain sensitive user data.
  logDebugMessage(debug, "Prepared OpenAI chat completion request", {
    model: request.model,
    messageCount: messages.length,
    toolCount: tools.length,
    stream,
  });

  return request;
}

/** Send a prepared completion request through an injected OpenAI client. */
export function requestCompletion(
  client: OpenAI,
  options: CompletionRequestOptions & { stream: true },
): Promise<Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>>;
export function requestCompletion(
  client: OpenAI,
  options: CompletionRequestOptions & { stream?: false },
): Promise<Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>>;
export function requestCompletion(
  client: OpenAI,
  options: CompletionRequestOptions,
): Promise<Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>> {
  const request = buildCompletionRequest(options);
  if (options.stream) {
    return client.chat.completions.create(
      {
        ...request,
        stream: true,
      } as ChatCompletionCreateParamsStreaming,
      {
        signal: options.signal,
        ...(options.disableProviderRetries ? { maxRetries: 0 } : {}),
      },
    ) as Promise<Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>>;
  }

  return client.chat.completions.create(
    {
      ...request,
      stream: false,
    } as ChatCompletionCreateParamsNonStreaming,
    {
      signal: options.signal,
      ...(options.disableProviderRetries ? { maxRetries: 0 } : {}),
    },
  ) as Promise<Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>>;
}
