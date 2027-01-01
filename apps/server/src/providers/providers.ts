/** Fournisseurs compatibles OpenAI ; seuls OpenAI et DeepSeek ont un modèle par défaut. */
export const PROVIDERS = {
  openai: { name: "OpenAI", baseUrl: "https://api.openai.com/v1", envVar: "OPENAI_API_KEY", defaultModel: "gpt-4o" },
  deepseek: { name: "DeepSeek", baseUrl: "https://api.deepseek.com", envVar: "DEEPSEEK_API_KEY", defaultModel: "deepseek-flash" },
  anthropic: { name: "Anthropic", baseUrl: "https://api.anthropic.com/v1", envVar: "ANTHROPIC_API_KEY", defaultModel: "" },
  google: { name: "Google Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", envVar: "GEMINI_API_KEY", defaultModel: "" },
  mistral: { name: "Mistral", baseUrl: "https://api.mistral.ai/v1", envVar: "MISTRAL_API_KEY", defaultModel: "" },
  groq: { name: "Groq", baseUrl: "https://api.groq.com/openai/v1", envVar: "GROQ_API_KEY", defaultModel: "" },
  openrouter: { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", envVar: "OPENROUTER_API_KEY", defaultModel: "" },
  xai: { name: "xAI", baseUrl: "https://api.x.ai/v1", envVar: "XAI_API_KEY", defaultModel: "" },
  together: { name: "Together AI", baseUrl: "https://api.together.xyz/v1", envVar: "TOGETHER_API_KEY", defaultModel: "" },
  fireworks: { name: "Fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", envVar: "FIREWORKS_API_KEY", defaultModel: "" },
  cerebras: { name: "Cerebras", baseUrl: "https://api.cerebras.ai/v1", envVar: "CEREBRAS_API_KEY", defaultModel: "" },
  ollama: { name: "Ollama (local)", baseUrl: "http://127.0.0.1:11434/v1", envVar: "OLLAMA_API_KEY", defaultModel: "" },
} as const;

export type ModelProviderId = keyof typeof PROVIDERS;

export function isProviderId(value: unknown): value is ModelProviderId {
  return typeof value === "string" && Object.hasOwn(PROVIDERS, value);
}

/** Déduction par le nom du modèle, utilisée seulement sans fournisseur explicite. */
const MODEL_PREFIXES: Array<[RegExp, ModelProviderId]> = [
  [/^deepseek(?:-|$)/i, "deepseek"],
  [/^claude-/i, "anthropic"],
  [/^gemini-/i, "google"],
  [/^grok-/i, "xai"],
  [/^(mistral|ministral|magistral|codestral|devstral)-/i, "mistral"],
];

export function providerForModel(
  model: string,
  fallback: ModelProviderId = "openai",
): ModelProviderId {
  const value = model.trim();
  // « éditeur/modèle » existe chez plusieurs hébergeurs : on garde le fournisseur courant.
  if (!value || value.includes("/")) return fallback;
  return MODEL_PREFIXES.find(([prefix]) => prefix.test(value))?.[1] ?? "openai";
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
  // Anthropic liste ses modèles avec ses propres en-têtes.
  const anthropic = provider === "anthropic";
  const url = `${PROVIDERS[provider].baseUrl}/models${anthropic ? "?limit=1000" : ""}`;
  const auth: Record<string, string> = anthropic
    ? { "x-api-key": key, "anthropic-version": "2023-06-01" }
    : { authorization: `Bearer ${key}` };
  const response = await fetcher(url, {
    method: "GET",
    headers: { ...auth, accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.redirected || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error("Model listing failed");
  }
  const maxBytes = 5_242_880;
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
  // Together renvoie un tableau, les autres un objet { data: [...] }.
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && "data" in parsed
      ? parsed.data
      : undefined;
  if (!Array.isArray(list)) throw new Error("Invalid model listing");
  const models = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
    const id = provider === "google" ? item.id.replace(/^models\//, "") : item.id;
    if (!/^[\x21-\x7e]{1,120}$/.test(id)) continue;
    models.add(id);
    if (models.size === 500) break;
  }
  return [...models];
}
