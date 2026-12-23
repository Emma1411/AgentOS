/*
 * Derived from pluralityai/agents src/util.ts.
 * Upstream commit: b3016b4b813d4336948b503bf8179635f75293c7.
 * Copyright 2024 Plurality AI; licensed under Apache-2.0.
 * Adapted for ESM and hardened for malformed chunks, argument validation,
 * and prototype-sensitive object keys. See NOTICE for project attribution.
 * Upstream: https://github.com/pluralityai/agents
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- Preserve the upstream utility API for this incremental import. */
import type { FunctionDescriptor } from './types.js'

const unsafeObjectKeys = new Set(['__proto__', 'prototype', 'constructor'])

/**
 * Logs a debug message with a timestamp if debugging is enabled.
 * @param debug Whether debugging is enabled.
 * @param args The message parts to be logged.
 */
export function logDebugMessage(debug: boolean, ...args: any[]): void {
  if (!debug) return
  const now = new Date()
  const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
  const message = args.map((arg) => String(arg)).join(' ')
  console.log(`\x1b[97m[\x1b[90m${timestamp}\x1b[97m]\x1b[90m ${message}\x1b[0m`)
}

/**
 * Recursively merges fields from source into target.
 * Arrays replace existing values and strings are concatenated, matching the upstream stream-merging behavior.
 */
export function mergeFields(target: any, source: any): void {
  if (!isRecord(target) || !isRecord(source)) return

  for (const key of Object.keys(source)) {
    // Keep this explicit guard adjacent to dynamic property writes for security analysis.
    if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue

    const value = source[key]
    if (Array.isArray(value)) {
      target[key] = value
    } else if (typeof value === 'string') {
      if (typeof target[key] !== 'string') target[key] = ''
      target[key] += value
    } else if (isRecord(value)) {
      if (!isRecord(target[key])) target[key] = {}
      mergeFields(target[key], value)
    }
  }
}

/**
 * Merges a response chunk into the accumulated response without mutating the input chunk.
 */
export function mergeResponseChunk(finalResponse: Record<string, any>, delta: Record<string, any>): void {
  const deltaFields = { ...delta }
  delete deltaFields.role
  const deltaToolCalls = deltaFields.tool_calls
  delete deltaFields.tool_calls

  if (Array.isArray(deltaToolCalls)) {
    if (!Array.isArray(finalResponse.tool_calls)) finalResponse.tool_calls = []

    for (const deltaToolCall of deltaToolCalls) {
      if (!isRecord(deltaToolCall)) continue
      const index = deltaToolCall.index
      if (!Number.isInteger(index) || index < 0) continue

      if (!isRecord(finalResponse.tool_calls[index])) finalResponse.tool_calls[index] = {}
      const targetCall = finalResponse.tool_calls[index]

      if ('id' in deltaToolCall) targetCall.id = deltaToolCall.id
      if ('type' in deltaToolCall) targetCall.type = deltaToolCall.type

      if (isRecord(deltaToolCall.function)) {
        if (!isRecord(targetCall.function)) targetCall.function = {}
        mergeFields(targetCall.function, deltaToolCall.function)
      }
    }
  }

  mergeFields(finalResponse, deltaFields)
}

/**
 * Converts a function descriptor to the JSON representation expected by the OpenAI API.
 */
export function functionDescriptorToJson(descriptor: FunctionDescriptor): Record<string, any> {
  const properties = Object.fromEntries(
    Object.entries(descriptor.parameters).map(([key, parameter]) => [
      key,
      { type: parameter.type, description: parameter.description },
    ]),
  )

  return {
    type: 'function',
    function: {
      name: descriptor.name,
      description: descriptor.description,
      parameters: {
        type: 'object',
        properties,
        required: Object.keys(descriptor.parameters).filter((key) => descriptor.parameters[key].required),
      },
    },
  }
}

/**
 * Validates function arguments against the function descriptor.
 * Extra arguments are ignored. Required keys must be own properties of the input object.
 * @throws Error if an argument is missing or has an incompatible type.
 */
export function validateFunctionArguments(
  args: unknown,
  descriptor: FunctionDescriptor,
): Record<string, any> {
  if (!isRecord(args)) throw new Error('Function arguments must be an object')

  const validatedArgs: Record<string, any> = {}

  for (const [key, parameter] of Object.entries(descriptor.parameters)) {
    if (unsafeObjectKeys.has(key)) throw new Error(`Unsafe parameter name: ${key}`)

    const hasArgument = Object.prototype.hasOwnProperty.call(args, key)
    if (parameter.required && !hasArgument) {
      throw new Error(`Missing required parameter: ${key}`)
    }
    if (!hasArgument) continue

    const value = args[key]
    const expectedType = parameter.type.toLowerCase()
    const isValidType = expectedType === 'array'
      ? Array.isArray(value)
      : expectedType === 'null'
        ? value === null
        : expectedType === 'object'
          ? isRecord(value)
        : expectedType === 'integer'
          ? typeof value === 'number' && Number.isInteger(value)
          : typeof value === expectedType

    if (!isValidType) {
      const actualType = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
      throw new Error(`Invalid type for parameter '${key}': expected '${expectedType}', got '${actualType}'`)
    }

    validatedArgs[key] = value
  }

  return validatedArgs
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
