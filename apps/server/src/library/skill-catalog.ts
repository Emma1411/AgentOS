import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { JsonHttp } from "../extensions/firecrawl.js";
import { MissionError } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";
import type { LibraryService } from "./library.js";

export const SKILL_SOURCES = [
  "mattpocock/skills", "vercel-labs/skills", "anthropics/skills", "JuliusBrussee/caveman", "DietrichGebert/ponytail",
] as const;
const MAX_BYTES = 20_000;

/** Adresse brute d'un SKILL.md : dépôt de la liste fermée et chemin sans détour. */
export function rawSkillUrl(repo: string, path: string): string {
  if (!(SKILL_SOURCES as readonly string[]).includes(repo) || repo.split("/").includes(".."))
    throw new MissionError(400, "Source de compétences inconnue.");
  if (!/^[\w./-]+$/.test(path) || path.startsWith("/") || path.split("/").some((part) => part === ".." || part === "." || !part) ||
      !/(^|\/)SKILL\.md$/.test(path))
    throw new MissionError(400, "Chemin de compétence invalide.");
  return `https://raw.githubusercontent.com/${repo}/HEAD/${path}`;
}

/** Signale ce qu'une compétence attend de l'environnement d'origine et qu'AgentFlow n'offre pas. */
export function incompatibilities(content: string): string[] {
  const found: string[] = [];
  if (/^allowed-tools:/im.test(content)) found.push("Déclare des outils autorisés propres à un autre agent.");
  if (/\b(?:scripts|references|assets)\/[\w.-]+/.test(content)) found.push("Renvoie à des fichiers annexes non importés.");
  if (/\b(?:bash|npx|npm run|python3?) /i.test(content)) found.push("Demande d'exécuter des commandes, impossible ici.");
  return found;
}

export class SkillCatalog {
  private cache?: { at: number; items: Array<{ repo: string; path: string; name: string }> };

  constructor(
    _store: SqliteRunStore,
    private readonly library: LibraryService,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async get(url: string): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetcher(url, { redirect: "error", signal: AbortSignal.timeout(30_000), headers: { "user-agent": "AgentFlow" } });
    } catch {
      throw new MissionError(503, "Catalogue de compétences injoignable.");
    }
    if (!response.ok) throw new MissionError(503, `Catalogue de compétences : erreur ${response.status}.`);
    return response;
  }

  /** Tous les skills des dépôts connus, gardés un jour si la liste est complète. */
  async list(): Promise<Array<{ repo: string; path: string; name: string }>> {
    if (this.cache && Date.now() - this.cache.at < 86_400_000) return this.cache.items;
    const lists = await Promise.all(SKILL_SOURCES.map(async (repo) => {
      try {
        const response = await this.get(`https://api.github.com/repos/${repo}/git/trees/HEAD?recursive=1`);
        const { tree } = await response.json() as { tree?: Array<{ path?: unknown }> };
        return (tree ?? []).flatMap((item) => typeof item.path === "string" && /(^|\/)SKILL\.md$/.test(item.path) ? [item.path] : [])
          .map((path) => ({ repo, path, name: path.split("/").at(-2) ?? repo.split("/")[1] }));
      } catch { return []; }
    }));
    const items = lists.flat();
    if (lists.every((found) => found.length)) this.cache = { at: Date.now(), items };
    return items;
  }

  async find(query: string): Promise<Array<{ repo: string; path: string; name: string }>> {
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length || query.length > 200) throw new MissionError(400, "Recherche invalide.");
    return (await this.list()).filter((item) => terms.every((term) => `${item.repo}/${item.path}`.toLowerCase().includes(term))).slice(0, 30);
  }

  private async fetchSkill(repo: string, path: string): Promise<string> {
    const response = await this.get(rawSkillUrl(repo, path));
    const content = await response.text();
    if (!content.trim() || content.length > MAX_BYTES) throw new MissionError(400, "Compétence vide ou trop volumineuse.");
    return content;
  }

  async preview(repo: string, path: string) {
    const content = await this.fetchSkill(repo, path);
    return { repo, path, content, sha256: createHash("sha256").update(content).digest("hex"), incompatibilities: incompatibilities(content) };
  }

  /** L'installation n'a lieu que si le contenu n'a pas changé depuis l'aperçu. */
  async install(repo: string, path: string, sha256: unknown) {
    const preview = await this.preview(repo, path);
    if (preview.sha256 !== sha256) throw new MissionError(409, "Le contenu a changé depuis l'aperçu.");
    const name = (path.split("/").at(-2) ?? repo.split("/")[1]).slice(0, 80);
    return this.library.add({ kind: "skill", name, instructions: preview.content });
  }
}

/** Retourne false si la route ne concerne pas le catalogue. */
export async function handleSkillCatalog(
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  catalog: SkillCatalog,
  http: JsonHttp,
): Promise<boolean> {
  const match = /^\/api\/skill-catalog\/(find|preview|install)$/.exec(path);
  if (!match) return false;
  try {
    if (request.method !== "POST") http.send(response, 404, { error: "Route introuvable." });
    else {
      if (!/^application\/json\s*(?:;|$)/i.test(request.headers["content-type"] ?? "")) {
        http.send(response, 415, { error: "Le type de contenu doit être application/json." });
        return true;
      }
      const body = await http.readJson(request, response);
      if (!body) return true;
      const repo = String(body.repo ?? ""), file = String(body.path ?? "");
      if (match[1] === "find") http.send(response, 200, await catalog.find(String(body.query ?? "")));
      else if (match[1] === "preview") http.send(response, 200, await catalog.preview(repo, file));
      else http.send(response, 201, await catalog.install(repo, file, body.sha256));
    }
  } catch (error) {
    if (error instanceof MissionError) http.send(response, error.status, { error: error.message });
    else http.send(response, 500, { error: "Erreur interne." });
  }
  return true;
}
