import { describe, expect, it, vi } from "vitest";
import { isProviderId, listModels, providerForModel } from "./providers.js";

const reply = (body: unknown) => vi.fn(async () => new Response(JSON.stringify(body)));

describe("fournisseurs", () => {
  it("refuse les identifiants hérités d'Object", () => {
    expect(isProviderId("toString")).toBe(false);
    expect(isProviderId("mistral")).toBe(true);
  });

  it("déduit le fournisseur du nom du modèle", () => {
    expect(providerForModel("claude-x")).toBe("anthropic");
    expect(providerForModel("gemini-x")).toBe("google");
    expect(providerForModel("meta-llama/x", "together")).toBe("together");
  });

  it("utilise les en-têtes d'Anthropic", async () => {
    const fetcher = reply({ data: [{ id: "claude-x" }] });
    expect(await listModels("anthropic", "k", fetcher)).toEqual(["claude-x"]);
    expect(fetcher).toHaveBeenCalledWith(
      "https://api.anthropic.com/v1/models?limit=1000",
      expect.objectContaining({ headers: expect.objectContaining({ "x-api-key": "k" }) }),
    );
  });

  it("lit les listes de Gemini et de Together", async () => {
    expect(await listModels("google", "k", reply({ data: [{ id: "models/gemini-x" }] }))).toEqual(["gemini-x"]);
    expect(await listModels("together", "k", reply([{ id: "org/model" }]))).toEqual(["org/model"]);
  });

  it("filtre et déduplique les identifiants et borne les résultats", async () => {
    const data = [{ id: "bad id" }, { id: "model-0" }, ...Array.from({ length: 600 }, (_, i) => ({ id: `model-${i}` }))];
    const models = await listModels("groq", "k", reply({ data }));
    expect(models).toHaveLength(500);
    expect(models[0]).toBe("model-0");
    expect(models).not.toContain("bad id");
  });

  it("refuse les réponses malformées et trop volumineuses", async () => {
    await expect(listModels("openai", "k", reply({ data: {} }))).rejects.toThrow("Invalid model listing");
    const fetcher = vi.fn(async () => new Response("{}", { headers: { "content-length": "5242881" } }));
    await expect(listModels("openai", "k", fetcher)).rejects.toThrow("Model listing too large");
  });
});