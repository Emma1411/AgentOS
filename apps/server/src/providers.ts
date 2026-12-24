/** Legacy providers remain available, but neither has been verified in a real tool loop. */
export const PROVIDERS = {
  openai: {
    name: "OpenAI",
    defaultModel: "gpt-4o",
    modelsUrl: "https://api.openai.com/v1/models",
  },
  deepseek: {
    name: "DeepSeek",
    defaultModel: "deepseek-flash",
    modelsUrl: "https://api.deepseek.com/models",
  },
} as const;

export type ModelProviderId = keyof typeof PROVIDERS;

export function isProviderId(value: unknown): value is ModelProviderId {
  return value === "openai" || value === "deepseek";
}

/** DeepSeek models identify their compatible endpoint; other models use OpenAI by default. */
export function providerForModel(
  model: string,
  fallback: ModelProviderId = "openai",
): ModelProviderId {
  const value = model.trim();
  if (!value) return fallback;
  return /^deepseek(?:-|$)/i.test(value) ? "deepseek" : "openai";
}

export function validKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 4096 &&
    /^[\x21-\x7e]+$/.test(value)
  );
}

export function publicProviders() {
  return (Object.keys(PROVIDERS) as ModelProviderId[]).map((id) => ({
    id,
    name: PROVIDERS[id].name,
    defaultModel: PROVIDERS[id].defaultModel,
    realToolLoopTested: false,
  }));
}

/** The key must be explicitly supplied for this request, never taken from stored configuration. */
export async function listModels(
  provider: ModelProviderId,
  key: string,
  fetcher: typeof fetch = fetch,
): Promise<string[]> {
  const response = await fetcher(PROVIDERS[provider].modelsUrl, {
    method: "GET",
    headers: { authorization: `Bearer ${key}`, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Model listing failed");
  }
  const maxBytes = 1_048_576;
  const length = response.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    await response.body.cancel().catch(() => {});
    throw new Error("Model listing too large");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) throw new Error("Model listing too large");
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const parsed: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  );
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !("data" in parsed) ||
    !Array.isArray(parsed.data)
  )
    throw new Error("Invalid model listing");
  const models = new Set<string>();
  for (const item of parsed.data) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      !/^[\x21-\x7e]{1,120}$/.test(item.id)
    )
      continue;
    models.add(item.id);
    if (models.size === 500) break;
  }
  return [...models];
}
