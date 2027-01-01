import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MonitoringRuntime } from "@agentflow/agents";
import { ConfigurableOpenAIProvider } from "../server.js";
import { FirecrawlService } from "../extensions/firecrawl.js";
import { MissionService } from "../missions/missions.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { MemoryTavilyKey } from "../search/search.js";
import { toolCatalog } from "../extensions/tools.js";
import { LibraryService } from "./library.js";
import { SkillCatalog, incompatibilities, rawSkillUrl } from "./skill-catalog.js";

describe("rawSkillUrl", () => {
  it("accepte une source connue et refuse les détours", () => {
    expect(rawSkillUrl("anthropics/skills", "skills/pdf/SKILL.md")).toBe("https://raw.githubusercontent.com/anthropics/skills/HEAD/skills/pdf/SKILL.md");
    expect(() => rawSkillUrl("evil/repo", "SKILL.md")).toThrow();
    expect(() => rawSkillUrl("..", "SKILL.md")).toThrow();
    expect(() => rawSkillUrl("anthropics/skills", "../x/SKILL.md")).toThrow();
    expect(() => rawSkillUrl("anthropics/skills", "a/README.md")).toThrow();
  });
  it("signale les incompatibilités", () => {
    expect(incompatibilities("Texte simple")).toEqual([]);
    expect(incompatibilities("allowed-tools: Bash\nlance scripts/run.sh")).toHaveLength(2);
  });
});

describe("SkillCatalog et Firecrawl", () => {
  let store: SqliteRunStore;
  let library: LibraryService;
  beforeEach(() => {
    store = new SqliteRunStore();
    library = new LibraryService(store, new MissionService(store, new MonitoringRuntime(new ConfigurableOpenAIProvider("cle-fictive-locale"))));
  });
  afterEach(() => store.close());

  it("installe une compétence seulement si l'empreinte correspond", async () => {
    const fetcher = vi.fn(async () => new Response("# Ma compétence\nFais bien.")) as unknown as typeof fetch;
    const catalog = new SkillCatalog(store, library, fetcher);
    const preview = await catalog.preview("mattpocock/skills", "tdd/SKILL.md");
    await expect(catalog.install("mattpocock/skills", "tdd/SKILL.md", "faux")).rejects.toMatchObject({ status: 409 });
    const installed = await catalog.install("mattpocock/skills", "tdd/SKILL.md", preview.sha256);
    expect(installed).toMatchObject({ kind: "skill", name: "tdd" });
    expect(library.list("skill")).toHaveLength(1);
  });

  it("met en cache les listes complètes et retente les dépôts indisponibles", async () => {
    let failed = true;
    const fetcher = vi.fn(async (input: string | URL | Request) => {
      if (failed && String(input).includes("anthropics/skills")) return new Response("erreur", { status: 503 });
      return Response.json({ tree: [{ path: "tdd/SKILL.md" }, { path: "README.md" }] });
    });
    const catalog = new SkillCatalog(store, library, fetcher as typeof fetch);
    expect(await catalog.list()).toHaveLength(4);
    failed = false;
    expect(await catalog.find("TDD")).toHaveLength(5);
    expect(await catalog.list()).toHaveLength(5);
    expect(fetcher).toHaveBeenCalledTimes(10);
    await expect(catalog.find("  ")).rejects.toMatchObject({ status: 400 });
  });

  it("lit une page via Firecrawl avec limite de taille et sans clé refuse", async () => {
    const fetcher = vi.fn(async () => Response.json({ data: { markdown: "x".repeat(9_000) } })) as unknown as typeof fetch;
    const service = new FirecrawlService(store, new MemoryTavilyKey(), fetcher);
    await expect(service.read("https://exemple.test/")).rejects.toThrow("clé");
    service.setKey("cle-fictive");
    expect((await service.read("https://exemple.test/")).length).toBe(8_000);
    await expect(service.read("http://exemple.test/")).rejects.toThrow("Source refusée");
    expect(service.status()).toMatchObject({ available: true, usedToday: 1 });
    const tool = toolCatalog({ scrape: (url) => service.read(url) }).find((item) => item.name === "firecrawl_page");
    expect(tool).toBeDefined();
  });
});
