import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";
import type { AddressInfo } from "node:net";
import { MemoryTavilyKey, SearchService } from "./search.js";
import { collectSources, unverifiedUrls } from "./sources.js";

const stores: SqliteRunStore[] = [];
afterEach(() => {
  for (const opened of stores.splice(0)) opened.close();
});

function service(
  body: object,
  keys: Record<string, string> = { deepseek: "k" },
) {
  const opened = new SqliteRunStore();
  stores.push(opened);
  const fetcher = vi.fn(async () => new Response(JSON.stringify(body)));
  const search = new SearchService(opened, {
    keyFor: (provider) => keys[provider],
    currentProvider: () => "deepseek",
    tavily: new MemoryTavilyKey("t"),
    fetcher,
  });
  return { search, fetcher };
}

describe("recherche web", () => {
  it("préfère le fournisseur du modèle, filtre les URL invalides et limite les résultats", async () => {
    const native = service({
      results: [
        { title: "A", url: "https://a.test", summary: "s" },
        { title: "x", url: "javascript:1" },
        ...Array.from({ length: 6 }, (_, index) => ({
          title: `T${index}`,
          url: `https://r${index}.test`,
          snippet: "résultat",
        })),
      ],
    });
    const result = await native.search.search("q");
    expect(result.engine).toBe("deepseek");
    expect(result.results.map(({ url }) => url)).toEqual([
      "https://a.test",
      "https://r0.test",
      "https://r1.test",
      "https://r2.test",
      "https://r3.test",
    ]);
    expect(native.fetcher).toHaveBeenCalledWith(
      "https://api.deepseek.com/v1/tools/search",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ authorization: "Bearer k" }),
        body: JSON.stringify({ query: "q", count: 5 }),
      }),
    );
    expect((await native.search.search("q")).results).toHaveLength(5);
  });

  it("utilise Tavily si la clé du fournisseur de modèle est absente", async () => {
    const { search, fetcher } = service({
      results: [{ title: "A", url: "https://a.test", content: "texte" }],
    }, {});
    expect(search.activeEngine()).toBe("tavily");
    await expect(search.search("q")).resolves.toMatchObject({
      engine: "tavily",
      results: [{ url: "https://a.test", snippet: "texte" }],
    });
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.tavily.com/search",
      expect.objectContaining({ headers: expect.objectContaining({ authorization: "Bearer t" }) }),
    );
  });

  it("lit les citations d'OpenAI et ne bascule pas après un échec", async () => {
    const { search } = service(
      {
        output: [
          {
            content: [
              {
                text: "Fait.",
                annotations: [
                  {
                    type: "url_citation",
                    url: "https://b.test",
                    title: "B",
                    start_index: 5,
                  },
                ],
              },
            ],
          },
        ],
      },
      { openai: "k" },
    );
    search.update({ engine: "openai" });
    await expect(search.search("q")).resolves.toMatchObject({
      results: [{ url: "https://b.test", snippet: "Fait." }],
    });

    const failure = service({ results: [] });
    failure.fetcher.mockResolvedValueOnce(new Response("", { status: 503 }));
    await expect(failure.search.search("q")).rejects.toThrow("erreur 503");
    expect(failure.fetcher).toHaveBeenCalledTimes(1);
  });

  it("applique le quota quotidien sans appeler le moteur et valide les requêtes", async () => {
    const { search, fetcher } = service({ results: [] });
    search.update({ dailyLimit: 0 });
    await expect(search.search("q")).rejects.toThrow("Limite");
    await expect(search.search(" ")).rejects.toThrow("invalide");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("gère les sources consultées et repère les URL non vérifiées", () => {
    const sources = collectSources([
      {
        role: "assistant",
        tool_calls: [
          {
            id: "page-1",
            function: {
              name: "read_web_page",
              arguments: '{"url":"https://page.test"}',
            },
          },
        ],
      },
      {
        role: "tool",
        tool_name: "web_search",
        content:
          '{"engine":"tavily","results":[{"url":"https://a.test/","title":"A"}]}',
      },
      {
        role: "tool",
        tool_name: "read_web_page",
        tool_call_id: "page-1",
        content: "Page consultée",
      },
    ]);
    expect(sources).toEqual([
      { url: "https://a.test/", title: "A", engine: "tavily" },
      { url: "https://page.test", title: "https://page.test", engine: "lecture" },
    ]);
    expect(
      unverifiedUrls("Voir https://a.test. et https://invente.test)", sources),
    ).toEqual(["https://invente.test"]);
  });

  it("expose l'état et les paramètres Tavily sans renvoyer la clé", async () => {
    const store = new SqliteRunStore();
    stores.push(store);
    const key = new MemoryTavilyKey();
    const server = createMonitoringServer(undefined, {
      store,
      tavilyKey: key,
      modelFetch: async () => new Response(JSON.stringify({ results: [] })),
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const call = (method: string, path: string, body?: object) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        ...(body
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      });
    try {
      const saved = await call("PUT", "/api/search/tavily-key", {
        apiKey: "tvly-secret",
      });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toMatchObject({
        activeEngine: "tavily",
        available: ["tavily"],
      });
      const configured = await call("PUT", "/api/search", {
        engine: "tavily",
        dailyLimit: 12,
      });
      expect(await configured.json()).toMatchObject({
        engine: "tavily",
        dailyLimit: 12,
        activeEngine: "tavily",
      });
      expect(
        await (await call("DELETE", "/api/search/tavily-key")).json(),
      ).toMatchObject({ activeEngine: null, available: [] });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});