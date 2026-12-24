/*
 * Adapted from Swarm.handleToolCalls in pluralityai/agents src/core.ts.
 * Upstream commit: b3016b4b813d4336948b503bf8179635f75293c7.
 * Copyright 2024 Plurality AI; licensed under Apache-2.0.
 * This extraction adds malformed JSON/tool-call handling, avoids logging user
 * arguments and results, validates context variables, safely merges results,
 * and awaits asynchronous tool functions.
 * Upstream: https://github.com/pluralityai/agents
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- Preserve compatibility with upstream messages and context values. */
import { Agent, Response, Result, type AgentFunction } from "./types.js";
import { logDebugMessage, validateFunctionArguments } from "./util.js";

export interface AgentToolCall {
  id: string;
  function: {
    name: string;
    arguments: string;
  };
}

const unsafeKeys = new Set(["__proto__", "prototype", "constructor"]);

/** Execute model-requested tools and return their messages, context updates, and optional handoff agent. */
export async function executeToolCalls(
  toolCalls: readonly AgentToolCall[],
  functions: readonly AgentFunction[],
  contextVariables: Record<string, any>,
  debug = false,
): Promise<Response> {
  const functionMap = new Map(
    functions.map((agentFunction) => [agentFunction.name, agentFunction]),
  );
  const response = new Response({ messages: [], context_variables: {} });

  for (const toolCall of toolCalls) {
    const name = toolCall?.function?.name ?? "";
    const agentFunction = functionMap.get(name);

    if (!agentFunction) {
      logDebugMessage(debug, `Tool ${name} not found in function map.`);
      appendToolMessage(
        response,
        toolCall?.id ?? "",
        name,
        `Error: Tool ${name} not found.`,
      );
      continue;
    }

    let parsedArguments: unknown;
    try {
      parsedArguments = JSON.parse(toolCall.function.arguments);
    } catch {
      appendToolMessage(
        response,
        toolCall.id,
        name,
        "Error: Tool arguments must be valid JSON.",
      );
      continue;
    }

    if (!isRecord(parsedArguments)) {
      appendToolMessage(
        response,
        toolCall.id,
        name,
        "Error: Tool arguments must be a JSON object.",
      );
      continue;
    }

    const validationInput = { ...parsedArguments };
    if (
      Object.hasOwn(agentFunction.descriptor.parameters, "context_variables")
    ) {
      validationInput.context_variables = contextVariables;
    }

    let validatedArguments: Record<string, any>;
    try {
      validatedArguments = validateFunctionArguments(
        validationInput,
        agentFunction.descriptor,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Invalid tool arguments.";
      logDebugMessage(
        debug,
        `Argument validation failed for function ${name}: ${message}`,
      );
      appendToolMessage(response, toolCall.id, name, `Error: ${message}`);
      continue;
    }

    try {
      const result = normalizeFunctionResult(
        await agentFunction.func(validatedArguments),
      );
      appendToolMessage(response, toolCall.id, name, result.value);
      mergeContextVariables(
        response.context_variables,
        result.context_variables,
      );
      if (result.agent) response.agent = result.agent;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Tool execution failed.";
      logDebugMessage(debug, `Tool ${name} failed: ${message}`);
      appendToolMessage(
        response,
        toolCall.id,
        name,
        `Error: Tool ${name} failed.`,
      );
    }
  }

  return response;
}

function normalizeFunctionResult(value: unknown): Result {
  if (value instanceof Result) return value;
  if (value instanceof Agent) {
    return new Result({
      value: JSON.stringify({ assistant: value.name }),
      agent: value,
    });
  }

  return new Result({ value: String(value) });
}

function mergeContextVariables(
  target: Record<string, any>,
  source: Record<string, any>,
): void {
  for (const [key, value] of Object.entries(source)) {
    if (!unsafeKeys.has(key)) target[key] = value;
  }
}

function appendToolMessage(
  response: Response,
  id: string,
  name: string,
  content: string,
): void {
  response.messages.push({
    role: "tool",
    tool_call_id: id,
    tool_name: name,
    content,
  });
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
