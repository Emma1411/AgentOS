import type { IncomingMessage, ServerResponse } from "node:http";
import { validKey } from "../providers/providers.js";
import type { SqliteRunStore } from "../persistence/run-store.js";
import type { TavilyKey } from "../search/search.js";

const DAILY_LIMIT = 50;
const MAX_TEXT = 8_000;

export class FirecrawlError extends Error {}

export interface JsonHttp {
  readJson(request: IncomingMessage, response: ServerResponse): Promise<Record<string, unknown> | null>;
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** Lecture de pages web via Firecrawl : facturable, donc limitée chaque jour. */
export class FirecrawlService {
  constructor(
    private readonly store: SqliteRunStore,
    private readonly key: TavilyKey,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private apiKey(): string | undefined {
    try {
      const key = this.key.get() ?? process.env.FIRECRAWL_API_KEY;
      return validKey(key) ? key : undefined;
    } catch {
      return undefined;
    }
  }

  private usage(): { day: string; used: number } {
    const day = new Date().toISOString().slice(0, 10);
    const row = this.store.connection.prepare("SELECT data FROM settings WHERE id = 'firecrawl'").get();
    const saved = row ? JSON.parse(String(row.data)) as { day?: string; used?: number } : {};
    return { day, used: saved.day === day ? saved.used ?? 0 : 0 };
  }

  status() {
    const { used } = this.usage();
    return { available: this.apiKey() !== undefined, dailyLimit: DAILY_LIMIT, usedToday: used };
  }

  setKey(key: unknown) {
    if (!validKey(key)) throw new FirecrawlError("Clé Firecrawl invalide.");
    this.key.set(key);
    return this.status();
  }

  deleteKey() {
    this.key.delete();
    return this.status();
  }

  async read(target: string): Promise<string> {
    const url = new URL(target);
    if (url.protocol !== "https:" || url.username || url.password) throw new FirecrawlError("Source refusée.");
    const key = this.apiKey();
    if (!key) throw new FirecrawlError("Aucune clé Firecrawl configurée.");
    const usage = this.usage();
    if (usage.used >= DAILY_LIMIT) throw new FirecrawlError("Limite quotidienne de lectures Firecrawl atteinte.");
    // compté avant l'appel : une requête échouée peut aussi être facturée
    this.store.connection.prepare("INSERT OR REPLACE INTO settings (id, data) VALUES ('firecrawl', ?)")
      .run(JSON.stringify({ day: usage.day, used: usage.used + 1 }));
    let body: { data?: { markdown?: unknown } };
    try {
      const response = await this.fetcher("https://api.firecrawl.dev/v2/scrape", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ url: url.href, formats: ["markdown"], onlyMainContent: true }),
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new FirecrawlError(`Firecrawl a refusé la lecture (erreur ${response.status}).`);
      body = await response.json() as typeof body;
    } catch (error) {
      if (error instanceof FirecrawlError) throw error;
      throw new FirecrawlError("Lecture Firecrawl impossible.");
    }
    const markdown = body.data?.markdown;
    if (typeof markdown !== "string" || !markdown.trim()) throw new FirecrawlError("Page vide ou illisible.");
    return markdown.slice(0, MAX_TEXT);
  }
}

/** Retourne false si la route ne concerne pas Firecrawl. */
export async function handleFirecrawl(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  service: FirecrawlService,
  http: JsonHttp,
): Promise<boolean> {
  if (path !== "/api/firecrawl") return false;
  try {
    if (request.method === "GET") http.send(response, 200, service.status());
    else if (request.method === "PUT") {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        http.send(response, 415, { error: "Le type de contenu doit être application/json." });
        return true;
      }
      const body = await http.readJson(request, response);
      if (!body) return true;
      http.send(response, 200, service.setKey(body.apiKey));
    } else if (request.method === "DELETE") http.send(response, 200, service.deleteKey());
    else http.send(response, 404, { error: "Route introuvable." });
  } catch (error) {
    if (error instanceof FirecrawlError) http.send(response, 400, { error: error.message });
    else http.send(response, 503, { error: "Coffre de clés indisponible." });
  }
  return true;
}
