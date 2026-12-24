import OpenAI from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import type { ModelProvider, ModelRequest, ModelResult } from "../runtime.js";
import { buildCompletionRequest } from "../openai-adapter.js";

/** OpenAI Chat Completions implementation of the provider-neutral runtime contract. */
export class OpenAIProvider implements ModelProvider {
  constructor(private readonly client: OpenAI) {}

  async complete(request: ModelRequest): Promise<ModelResult> {
    const payload = buildCompletionRequest({
      agent: request.agent,
      history: request.messages as ChatCompletionMessageParam[],
      contextVariables: request.contextVariables,
      modelOverride: request.modelOverride,
    });
    const completion = await this.client.chat.completions.create(
      { ...payload, stream: false },
      {
        signal: request.signal,
        ...(request.disableProviderRetries ? { maxRetries: 0 } : {}),
      },
    );
    const choice = completion.choices[0];
    if (!choice) throw new Error("OpenAI returned an empty completion");

    return {
      message: {
        role: choice.message.role,
        content: choice.message.content,
        tool_calls: choice.message.tool_calls?.map((toolCall) => {
          if (toolCall.type !== "function")
            throw new Error("Unsupported OpenAI tool call type");
          return {
            id: toolCall.id,
            function: {
              name: toolCall.function.name,
              arguments: toolCall.function.arguments,
            },
          };
        }),
      },
      model: completion.model,
      usage: completion.usage
        ? {
            promptTokens: completion.usage.prompt_tokens,
            completionTokens: completion.usage.completion_tokens,
          }
        : undefined,
    };
  }
}
