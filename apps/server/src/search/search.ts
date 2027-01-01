import type { IncomingMessage, ServerResponse } from "node:http";
import { Entry } from "@napi-rs/keyring";
import { validKey, type ModelProviderId } from "../providers/providers.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

export type SearchEngine = "deepseek" | "openai" | "tavily";
const ENGINES: SearchEngine[] = ["deepseek", "openai", "tavily"];
const MAX_RESULTS = 5;
const DEFAULT_DAILY_LIMIT = 100;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

export interface TavilyKey {
  get(): string | undefined;
  set(key: string): void;
  delete(): void;
}

/** Coffre du système, comme pour les clés des modèles. */
export class SystemTavilyKey implements TavilyKey {
  constructor(private readonly account = "tavily") {}
  private entry() {
    return new Entry("AgentIA", this.account, {
      linux: { store: "secret-service" },
    });
  }
  get() {
    return this.entry().getPassword() ?? undefined;
  }
  set(key: string) {
    this.entry().setPassword(key);
  }
  delete() {
    this.entry().deletePassword();
  }
}

export class MemoryTavilyKey implements TavilyKey {
  constructor(private key?: string) {}
  get() {
    return this.key;
  }
  set(key: string) {
    this.key = key;
  }
  delete() {
    this.key = undefined;
  }
}

export class SearchError extends Error {}

export interface SearchOptions {
  keyFor(provider: ModelProviderId): string | undefined;
  /** Fournisseur du modèle : son moteur est préféré en mode automatique. */
  currentProvider(): ModelProviderId;
  tavily: TavilyKey;
  openaiModel?: string;
  fetcher?: typeof fetch;
}

interface Settings {
  engine: SearchEngine | "auto";
  dailyLimit: number;
  day: string;
  used: number;
}

type Json = Record<string, unknown>;
const text = (value: unknown, max = 500) =>
  typeof value === "string" ? value.slice(0, max) : "";

function clean(
  items: unknown,
  map: (item: Json) => SearchResult,
): SearchResult[] {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => map((item ?? {}) as Json))
    .filter((result) => /^https?:\/\//i.test(result.url))
    .slice(0, MAX_RESULTS);
}

/** Réponse OpenAI : les sources sont les citations du texte généré. */
function fromOpenAI(body: Json): SearchResult[] {
  const found = new Map<string, SearchResult>();
  for (const item of (body.output as Json[] | undefined) ?? []) {
    for (const part of (item.content as Json[] | undefined) ?? []) {
      for (const note of (part.annotations as Json[] | undefined) ?? []) {
        const url = text(note.url, 2_000);
        if (note.type !== "url_citation" || !url || found.has(url)) continue;
        const start = Number(note.start_index) || 0;
        const snippet = String(part.text ?? "")
          .slice(Math.max(0, start - 400), start)
          .trim();
        found.set(url, { title: text(note.title, 200), url, snippet });
      }
    }
  }
  return clean([...found.values()], (item) => item as unknown as SearchResult);
}

export class SearchService {
  constructor(
    private readonly store: SqliteRunStore,
    private readonly options: SearchOptions,
  ) {}

  settings(): Settings {
    const row = this.store.connection
      .prepare("SELECT data FROM settings WHERE id = 'search'")
      .get();
    const saved = row
      ? (JSON.parse(String(row.data)) as Partial<Settings>)
      : {};
    const day = new Date().toISOString().slice(0, 10);
    return {
      engine: saved.engine ?? "auto",
      dailyLimit: saved.dailyLimit ?? DEFAULT_DAILY_LIMIT,
      day,
      used: saved.day === day ? (saved.used ?? 0) : 0,
    };
  }

  private key(engine: SearchEngine): string | undefined {
    try {
      const key =
        engine === "tavily"
          ? this.options.tavily.get() ?? process.env.TAVILY_API_KEY
          : this.options.keyFor(engine) ??
            process.env[
              engine === "openai" ? "OPENAI_API_KEY" : "DEEPSEEK_API_KEY"
            ];
      return validKey(key) ? key : undefined;
    } catch {
      return undefined;
    }
  }

  /** En automatique : le fournisseur du modèle, sinon Tavily. Jamais de bascule après un échec. */
  activeEngine(): SearchEngine | undefined {
    const { engine } = this.settings();
    if (engine !== "auto") return this.key(engine) ? engine : undefined;
    // Seuls certains fournisseurs de modèles offrent aussi un moteur de recherche.
    const current = this.options.currentProvider();
    const preferred = [...ENGINES.filter((candidate) => candidate === current), "tavily" as const];
    return preferred.find((candidate) => this.key(candidate));
  }

  status() {
    const { engine, dailyLimit, used } = this.settings();
    return {
      engine,
      dailyLimit,
      usedToday: used,
      activeEngine: this.activeEngine() ?? null,
      available: ENGINES.filter((candidate) => this.key(candidate)),
    };
  }

  update(input: Json) {
    const next = this.settings();
    if (input.engine !== undefined) {
      if (
        input.engine !== "auto" &&
        !ENGINES.includes(input.engine as SearchEngine)
      ) {
        throw new SearchError("Moteur inconnu.");
      }
      next.engine = input.engine as Settings["engine"];
    }
    if (input.dailyLimit !== undefined) {
      if (
        !Number.isSafeInteger(input.dailyLimit) ||
        (input.dailyLimit as number) < 0
      ) {
        throw new SearchError("Limite invalide.");
      }
      next.dailyLimit = input.dailyLimit as number;
    }
    this.save(next);
    return this.status();
  }

  setTavilyKey(key: unknown) {
    if (!validKey(key)) throw new SearchError("Clé Tavily invalide.");
    this.options.tavily.set(key);
    return this.status();
  }

  deleteTavilyKey() {
    this.options.tavily.delete();
    return this.status();
  }

  async search(
    query: string,
  ): Promise<{ engine: SearchEngine; retrievedAt: string; results: SearchResult[] }> {
    if (!query.trim() || query.length > 1_000)
      throw new SearchError("Requête de recherche invalide.");
    const engine = this.activeEngine();
    const key = engine && this.key(engine);
    if (!engine || !key) {
      throw new SearchError(
        "Aucun moteur de recherche disponible. Ajoutez une clé OpenAI, DeepSeek ou Tavily.",
      );
    }
    const settings = this.settings();
    if (settings.used >= settings.dailyLimit)
      throw new SearchError("Limite quotidienne de recherches atteinte.");
    // compté avant l'appel : une requête échouée peut aussi être facturée
    this.save({ ...settings, used: settings.used + 1 });

    const [url, body] =
      engine === "deepseek"
        ? [
            "https://api.deepseek.com/v1/tools/search",
            { query, count: MAX_RESULTS },
          ]
        : engine === "tavily"
          ? [
              "https://api.tavily.com/search",
              { query, max_results: MAX_RESULTS },
            ]
          : [
              "https://api.openai.com/v1/responses",
              {
                model: this.options.openaiModel ?? "gpt-4o-mini",
                input: query,
                tools: [{ type: "web_search" }],
                tool_choice: "required",
                max_tool_calls: 1,
              },
            ];
    let data: Json;
    try {
      const response = await (this.options.fetcher ?? fetch)(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok)
        throw new SearchError(
          `Recherche ${engine} refusée (erreur ${response.status}).`,
        );
      data = (await response.json()) as Json;
    } catch (error) {
      if (error instanceof SearchError) throw error;
      throw new SearchError(`Recherche ${engine} impossible.`);
    }
    const results =
      engine === "openai"
        ? fromOpenAI(data)
        : clean(data.results, (item) => ({
            title: text(item.title, 200),
            url: text(item.url, 2_000),
            snippet: text(item.summary ?? item.content ?? item.snippet),
            date: text(item.published_date ?? item.date, 40) || undefined,
          }));
    return { engine, retrievedAt: new Date().toISOString(), results };
  }

  private save(settings: Settings): void {
    this.store.connection
      .prepare(
        "INSERT OR REPLACE INTO settings (id, data) VALUES ('search', ?)",
      )
      .run(JSON.stringify(settings));
  }
}

export interface SearchHttp {
  readJson(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** Retourne false si la route ne concerne pas la recherche. */
export async function handleSearch(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  service: SearchService,
  http: SearchHttp,
): Promise<boolean> {
  const route = `${request.method} ${path}`;
  if (path !== "/api/search" && path !== "/api/search/tavily-key")
    return false;
  try {
    let body: Record<string, unknown> = {};
    if (request.method === "PUT") {
      if (
        !/^application\/json\s*(?:;|$)/i.test(
          request.headers["content-type"] ?? "",
        )
      ) {
        http.send(response, 415, {
          error: "Le type de contenu doit être application/json.",
        });
        return true;
      }
      const parsed = await http.readJson(request, response);
      if (!parsed) return true;
      body = parsed;
    }
    if (route === "GET /api/search")
      http.send(response, 200, service.status());
    else if (route === "PUT /api/search")
      http.send(response, 200, service.update(body));
    else if (route === "PUT /api/search/tavily-key")
      http.send(response, 200, service.setTavilyKey(body.apiKey));
    else if (route === "DELETE /api/search/tavily-key")
      http.send(response, 200, service.deleteTavilyKey());
    else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof SearchError)
      http.send(response, 400, { error: error.message });
    else http.send(response, 503, { error: "Coffre de clés indisponible." });
  }
  return true;
}