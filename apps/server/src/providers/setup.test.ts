import { describe, expect, it, vi } from "vitest";
import { detectProvider, testConnection } from "./setup.js";

describe("connexion", () => {
  it("reconnaît le fournisseur seulement quand le format est sûr", () => {
    expect(detectProvider("sk-proj-abc")).toBe("openai");
    expect(detectProvider(`sk-${"a1".repeat(16)}`)).toBe("deepseek");
    expect(detectProvider("sk-ant-abc")).toBe("anthropic");
    expect(detectProvider("sk-or-abc")).toBe("openrouter");
    expect(detectProvider("gsk_abc")).toBe("groq");
    expect(detectProvider("sk-autre")).toBeUndefined();
  });

  it("teste le modèle chez le bon fournisseur et explique le refus", async () => {
    const fetcher = vi.fn(async () => new Response("{}", { status: 401 }));
    expect(await testConnection("deepseek", "k", "deepseek-flash", fetcher)).toContain("Clé refusée");
    expect(fetcher).toHaveBeenCalledWith("https://api.deepseek.com/chat/completions", expect.anything());
  });
});
