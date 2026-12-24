import type { IncomingMessage, ServerResponse } from "node:http";
import { isProviderId, listModels, validKey, type ModelProviderId } from "./providers.js";

const CHAT_URLS: Record<ModelProviderId, string> = {
  openai: "https://api.openai.com/v1/chat/completions",
  deepseek: "https://api.deepseek.com/chat/completions",
};
const NOT_CHAT = /embedding|whisper|tts|dall-e|moderation|image|audio|realtime|transcribe|sora|davinci|babbage/i;

/**
 * Recognizes providers only from key formats that are safe to infer. Never send
 * a key to another provider just to discover which service issued it.
 */
export function detectProvider(key: string): ModelProviderId | "unsupported" | undefined {
  if (/^sk-(proj|svcacct)-/.test(key)) return "openai";
  if (/^sk-[0-9a-f]{32}$/.test(key)) return "deepseek";
  if (/^(sk-ant-|sk-or-|gsk_|AIza)/.test(key)) return "unsupported";
  return undefined;
}

const ERRORS: Record<number, string> = {
  401: "Clé refusée. Vérifiez que vous l'avez copiée en entier.",
  402: "Solde insuffisant chez le fournisseur.",
  403: "Cette clé n'a pas accès à ce modèle.",
  404: "Modèle introuvable pour cette clé.",
  429: "Limite ou crédit atteint chez le fournisseur.",
};

export async function testConnection(
  provider: ModelProviderId,
  apiKey: string,
  model: string,
  fetcher: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const response = await fetcher(CHAT_URLS[provider], {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: "Réponds OK." }] }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    await response.body?.cancel().catch(() => {});
    if (response.ok) return undefined;
    return ERRORS[response.status] ?? `Le fournisseur a répondu avec l'erreur ${response.status}.`;
  } catch {
    return "Connexion impossible. Vérifiez votre réseau.";
  }
}

export interface SetupHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
  fetcher?: typeof fetch;
}

/** Retourne false si la route ne concerne pas l'assistant de connexion. */
export async function handleSetup(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  http: SetupHttp,
): Promise<boolean> {
  if (request.method !== "POST" || (path !== "/api/config/connect" && path !== "/api/config/test")) return false;
  const fail = (status: number, error: string) => {
    http.send(response, status, { error });
    return true;
  };
  if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
    return fail(415, "Le type de contenu doit être application/json.");
  }
  const body = await http.readJson(request, response);
  if (!body) return true;
  const { apiKey, model } = body;
  if (!validKey(apiKey)) return fail(400, "Collez une clé API valide.");
  const provider = isProviderId(body.provider) ? body.provider : detectProvider(apiKey);
  if (provider === "unsupported") return fail(400, "Seules les clés OpenAI et DeepSeek sont prises en charge.");

  if (path === "/api/config/connect") {
    if (!provider) {
      http.send(response, 200, { needsProvider: true });
      return true;
    }
    try {
      const models = (await listModels(provider, apiKey, http.fetcher))
        .filter((item) => !NOT_CHAT.test(item))
        .sort();
      http.send(response, 200, { provider, models });
    } catch {
      return fail(502, "Clé refusée ou fournisseur injoignable.");
    }
    return true;
  }

  if (!provider || typeof model !== "string" || !/^[\x21-\x7e]{1,120}$/.test(model)) {
    return fail(400, "Choisissez un modèle.");
  }
  const error = await testConnection(provider, apiKey, model, http.fetcher);
  if (error) return fail(502, error);
  http.send(response, 200, { ok: true });
  return true;
}
