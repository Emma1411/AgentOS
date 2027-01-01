import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Agent,
  Result,
  createOpenAIClient,
  MonitoringRuntime,
  type AgentModelProvider,
} from "@agentflow/agents";
import type { AddressInfo } from "node:net";
import { get, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMonitoringServer, ConfigurableOpenAIProvider } from "../server.js";
import { providerForModel, type ModelProviderId } from "../providers/providers.js";
import { SqliteRunStore } from "../persistence/run-store.js";

describe("monitoring server", () => {
  let server: Server;
  let base: string;
  const provider: AgentModelProvider = {
    name: "mock",
    complete: vi.fn().mockResolvedValue({
      choices: [{ message: { role: "assistant", content: "done" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }),
  };

  beforeEach(async () => {
    server = createMonitoringServer(new MonitoringRuntime(provider));
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it("creates an agent and runs it with a mocked provider", async () => {
    const health = await fetch(`${base}/api/health`);
    expect(await health.json()).toEqual({ status: "ok", provider: "mock" });
    const created = await fetch(`${base}/api/agents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Helper", instructions: "Be helpful." }),
    });
    expect(created.status).toBe(201);
    const agent = (await created.json()) as { id: string };
    const run = await fetch(`${base}/api/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agentId: agent.id, prompt: "hello" }),
    });
    expect(run.status).toBe(202);
    const { runId } = (await run.json()) as { runId: string };
    await vi.waitFor(async () => {
      const events = (await (
        await fetch(`${base}/api/events?runId=${runId}`)
      ).json()) as Array<{ type: string }>;
      expect(events.some((event) => event.type === "run.completed")).toBe(true);
    });
  });

  it("rejects invalid input and unknown agents", async () => {
    const invalid = await fetch(`${base}/api/agents`, {
      method: "POST",
      body: "{",
    });
    expect(invalid.status).toBe(400);
    const missing = await fetch(`${base}/api/runs`, {
      method: "POST",
      body: JSON.stringify({ agentId: "missing" }),
    });
    expect(missing.status).toBe(404);
  });

  it("valide les avatars et les expose dans la liste des agents", async () => {
    for (const avatar of ["a/b", "?x=1", 0, 60, 1.5, null]) {
      const response = await fetch(`${base}/api/agents`, {
        method: "POST",
        body: JSON.stringify({ name: "Agent", instructions: "Aider", avatar }),
      });
      expect(response.status).toBe(400);
    }
    const created = [] as Array<{ id: string; avatarUrl: string }>;
    for (const avatar of ["alice", 7, undefined]) {
      const response = await fetch(`${base}/api/agents`, {
        method: "POST",
        body: JSON.stringify({ name: "Agent", instructions: "Aider", avatar }),
      });
      expect(response.status).toBe(201);
      created.push(await response.json() as { id: string; avatarUrl: string });
    }
    expect(created[0].avatarUrl).toBe("https://narkis.ai/api/avatar/128/alice.jpg");
    expect(created[1].avatarUrl).toBe("https://narkis.ai/api/avatar?img=7&size=128");
    expect(created[2].avatarUrl).toBe(`https://narkis.ai/api/avatar/128/${created[2].id}.jpg`);
    expect(await (await fetch(`${base}/api/agents`)).json()).toEqual(expect.arrayContaining(
      created.map(({ id, avatarUrl }) => expect.objectContaining({ id, avatarUrl })),
    ));
  });

  it("pauses, resumes and stops a run through the shared engine", async () => {
    vi.mocked(provider.complete).mockImplementationOnce(
      () => new Promise(() => {}),
    );
    const created = await fetch(`${base}/api/agents`, {
      method: "POST",
      body: JSON.stringify({ name: "Helper", instructions: "Be helpful." }),
    });
    const agent = (await created.json()) as { id: string };
    const started = await fetch(`${base}/api/runs`, {
      method: "POST",
      body: JSON.stringify({ agentId: agent.id, prompt: "hello" }),
    });
    const { runId } = (await started.json()) as { runId: string };
    for (const [action, expected] of [
      ["pause", "paused"],
      ["resume", "running"],
      ["stop", "running"],
    ]) {
      const response = await fetch(`${base}/api/runs/${runId}/${action}`, {
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: expected });
    }
    await vi.waitFor(async () => {
      const events = (await (
        await fetch(`${base}/api/events?runId=${runId}`)
      ).json()) as Array<{ type: string }>;
      expect(events.some((event) => event.type === "run.stopped")).toBe(true);
    });
  });

  it("rejects cross-origin and nonlocal host requests", async () => {
    expect(
      (
        await fetch(`${base}/api/agents`, {
          headers: { origin: "https://example.com" },
        })
      ).status,
    ).toBe(403);
    const status = await new Promise<number | undefined>((resolve, reject) => {
      get(
        `${base}/api/health`,
        { headers: { host: "attacker.example" } },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      ).on("error", reject);
    });
    expect(status).toBe(403);
    expect(
      (await fetch(`${base}/api/health`, { headers: { origin: base } })).status,
    ).toBe(200);
  });
});

describe("configuration locale et résultats", () => {
  let server: Server;
  let base: string;
  let runtime: MonitoringRuntime;
  let config: ConfigurableOpenAIProvider;
  let agentId: string;
  const complete = vi.fn();
  const makeProvider = vi.fn(
    (): AgentModelProvider => ({ name: "fake", complete }),
  );
  const secret = "valeur-fictive-confidentielle";
  const json = (body: unknown) => ({
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  async function configure(
    key: unknown = secret,
  ): Promise<globalThis.Response> {
    return fetch(`${base}/api/config/openai-key`, json({ apiKey: key }));
  }

  async function start(prompt = "prompt privé"): Promise<string> {
    const response = await fetch(`${base}/api/runs`, json({ agentId, prompt }));
    expect(response.status).toBe(202);
    return ((await response.json()) as { runId: string }).runId;
  }

  async function result(
    runId: string,
  ): Promise<{
    runId: string;
    status: string;
    output?: string;
    error?: string;
  }> {
    return (await fetch(`${base}/api/runs/${runId}`)).json();
  }

  async function waitResult(runId: string, status: string) {
    await vi.waitFor(async () =>
      expect((await result(runId)).status).toBe(status),
    );
    return result(runId);
  }

  beforeEach(async () => {
    complete
      .mockReset()
      .mockResolvedValue({
        choices: [
          { message: { role: "assistant", content: "réponse finale" } },
        ],
      });
    makeProvider.mockClear();
    config = new ConfigurableOpenAIProvider(undefined, makeProvider);
    runtime = new MonitoringRuntime(config);
    server = createMonitoringServer(runtime, { openAIConfig: config });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const created = await fetch(
      `${base}/api/agents`,
      json({ name: "Test", instructions: "Répondre." }),
    );
    agentId = ((await created.json()) as { id: string }).id;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    vi.restoreAllMocks();
  });

  it("démarre sans clé et accepte une clé quelconque sans la renvoyer ni la journaliser", async () => {
    const logs = [
      vi.spyOn(console, "log"),
      vi.spyOn(console, "info"),
      vi.spyOn(console, "warn"),
      vi.spyOn(console, "error"),
    ];
    expect(
      await (await fetch(`${base}/api/config/model-provider`)).json(),
    ).toEqual({ configured: false, provider: "openai", model: "gpt-4o" });
    expect(
      (await fetch(`${base}/api/runs`, json({ agentId, prompt: "bonjour" })))
        .status,
    ).toBe(503);
    const configured = await configure();
    expect(configured.status).toBe(200);
    expect(await configured.json()).toEqual({ configured: true });
    expect(await (await fetch(`${base}/api/config/openai-key`)).json()).toEqual(
      { configured: true, provider: "openai", model: "gpt-4o" },
    );
    expect(makeProvider).toHaveBeenCalledWith(secret, "openai");
    const runId = await start();
    expect(await waitResult(runId, "completed")).toEqual({
      runId,
      status: "completed",
      output: "réponse finale",
    });
    const allEvents = await (await fetch(`${base}/api/events`)).text();
    expect(allEvents).not.toContain(secret);
    for (const log of logs)
      expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
  });

  it("détecte DeepSeek depuis le modèle sans demander le fournisseur", async () => {
    const response = await fetch(
      `${base}/api/config/model-provider`,
      json({ apiKey: secret, model: "deepseek-flash" }),
    );
    expect(response.status).toBe(200);
    expect(makeProvider).toHaveBeenCalledWith(secret, "deepseek");
    expect(await response.json()).toEqual({ configured: true });
    expect(
      await (await fetch(`${base}/api/config/model-provider`)).json(),
    ).toEqual({
      configured: true,
      provider: "deepseek",
      model: "deepseek-flash",
    });
    expect(runtime.getAgent(agentId)?.agent.model).toBe("gpt-4o");
    const created = await fetch(
      `${base}/api/agents`,
      json({ name: "DeepSeek agent", instructions: "Répondre." }),
    );
    const value = (await created.json()) as { id: string; model: string };
    expect(value.model).toBe("deepseek-flash");
    expect(runtime.getAgent(value.id)?.agent.model).toBe("deepseek-flash");
    const started = await fetch(
      `${base}/api/runs`,
      json({ agentId: value.id, prompt: "bonjour" }),
    );
    expect(started.status).toBe(202);
    const { runId } = (await started.json()) as { runId: string };
    await waitResult(runId, "completed");
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: expect.objectContaining({ model: "deepseek-flash" }),
      }),
    );
  });

  it.each([
    ["deepseek-chat", "deepseek"],
    ["DeepSeek-reasoner", "deepseek"],
    ["gpt-4o-mini", "openai"],
    ["custom-compatible-model", "openai"],
  ] as const)("déduit %s comme fournisseur %s", (model, expected) => {
    expect(providerForModel(model)).toBe(expected);
  });

  it("déduit le fournisseur d’une configuration initiale uniquement à partir du modèle si aucun fournisseur n’est fourni", () => {
    const inferred = new ConfigurableOpenAIProvider(undefined, makeProvider, {
      model: "deepseek-chat",
    });
    expect(inferred.publicConfiguration()).toEqual({
      configured: false,
      provider: "deepseek",
      model: "deepseek-chat",
    });
  });

  it("routes each agent to its own provider and keeps credentials isolated", async () => {
    const calls = {
      openai: vi
        .fn()
        .mockResolvedValue({
          choices: [{ message: { role: "assistant", content: "openai" } }],
        }),
      deepseek: vi
        .fn()
        .mockResolvedValue({
          choices: [{ message: { role: "assistant", content: "deepseek" } }],
        }),
    };
    const createProvider = vi.fn(
      (_key: string, provider: ModelProviderId): AgentModelProvider => {
        if (provider !== "openai" && provider !== "deepseek") throw new Error(`Unexpected provider: ${provider}`);
        return { name: provider, complete: calls[provider] };
      },
    );
    const selected = new ConfigurableOpenAIProvider(undefined, createProvider);
    const otherServer = createMonitoringServer(new MonitoringRuntime(selected));
    try {
      await new Promise<void>((resolve) =>
        otherServer.listen(0, "127.0.0.1", resolve),
      );
      const url = `http://127.0.0.1:${(otherServer.address() as AddressInfo).port}`;
      expect(
        (
          await fetch(
            `${url}/api/config/model-provider`,
            json({ model: "gpt-4o", apiKey: "key-openai" }),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${url}/api/config/model-provider`,
            json({ model: "deepseek-flash" }),
          )
        ).status,
      ).toBe(400);
      expect(createProvider).toHaveBeenCalledTimes(1);
      expect(
        (
          await fetch(
            `${url}/api/config/model-provider`,
            json({ model: "deepseek-flash", apiKey: "key-deepseek" }),
          )
        ).status,
      ).toBe(200);
      expect(createProvider.mock.calls).toEqual([
        ["key-openai", "openai"],
        ["key-deepseek", "deepseek"],
      ]);
      for (const [provider, model] of [
        ["openai", "gpt-4o"],
        ["deepseek", "deepseek-flash"],
      ] as const) {
        const created = await fetch(
          `${url}/api/agents`,
          json({ name: provider, instructions: "Répondre", model }),
        );
        const { id } = (await created.json()) as { id: string };
        const started = await fetch(
          `${url}/api/runs`,
          json({ agentId: id, prompt: "bonjour" }),
        );
        expect(started.status).toBe(202);
        const { runId } = (await started.json()) as { runId: string };
        await vi.waitFor(async () =>
          expect(
            (await (await fetch(`${url}/api/runs/${runId}`)).json()).status,
          ).toBe("completed"),
        );
        expect(calls[provider]).toHaveBeenCalledWith(
          expect.objectContaining({
            agent: expect.objectContaining({ model }),
          }),
        );
      }
      expect(calls.openai).toHaveBeenCalledOnce();
      expect(calls.deepseek).toHaveBeenCalledOnce();
      const listing = await (await fetch(`${url}/api/providers`)).text();
      expect(listing).not.toContain("key-openai");
      expect(listing).not.toContain("key-deepseek");
    } finally {
      otherServer.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        otherServer.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("restores provider-specific credentials from the injected vault and deletes only the selected key", () => {
    const keys = new Map<"openai" | "deepseek", string>();
    const vault = {
      get: (provider: "openai" | "deepseek") => keys.get(provider),
      set: (provider: "openai" | "deepseek", key: string) => {
        keys.set(provider, key);
      },
      delete: (provider: "openai" | "deepseek") => {
        keys.delete(provider);
      },
    };
    const first = new ConfigurableOpenAIProvider(
      undefined,
      makeProvider,
      undefined,
      vault,
    );
    first.configure({
      provider: "openai",
      model: "gpt-4o",
      apiKey: "key-openai",
    });
    first.configure({
      provider: "deepseek",
      model: "deepseek-flash",
      apiKey: "key-deepseek",
    });
    const restored = new ConfigurableOpenAIProvider(
      undefined,
      makeProvider,
      undefined,
      vault,
    );
    expect(restored.hasProvider("openai")).toBe(true);
    expect(restored.hasProvider("deepseek")).toBe(true);
    expect(restored.removeKey("deepseek")).toBe(true);
    expect(restored.hasProvider("deepseek")).toBe(false);
    expect(restored.hasProvider("openai")).toBe(true);
    expect(JSON.stringify(restored.publicConfiguration())).not.toContain(
      "key-openai",
    );
  });

  it("transmet le budget reçu à l’exécution et renvoie la limite atteinte dans le résultat", async () => {
    complete.mockResolvedValueOnce({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "tool-call",
                type: "function",
                function: { name: "work", arguments: "{}" },
              },
            ],
          },
        },
      ],
    });
    await configure();
    runtime.getAgent(agentId)!.agent.functions.push(
      ...new Agent({
        functions: [
          {
            name: "work",
            descriptor: { name: "work", description: "work", parameters: {} },
            func: () => "done",
          },
        ],
      }).functions,
    );
    expect(
      (
        await fetch(`${base}/api/agents/${agentId}/permissions`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            tools: [{ toolName: "work", decision: "allow" }],
          }),
        })
      ).status,
    ).toBe(200);
    const response = await fetch(
      `${base}/api/runs`,
      json({
        agentId,
        prompt: "bonjour",
        maxTurns: 3,
        budget: { maxToolCalls: 0 },
      }),
    );
    expect(response.status).toBe(202);
    const { runId } = (await response.json()) as { runId: string };
    await expect(waitResult(runId, "failed")).resolves.toMatchObject({
      error: expect.stringContaining("toolCalls"),
      limit: "toolCalls",
    });
    expect(
      (
        await fetch(
          `${base}/api/runs`,
          json({ agentId, prompt: "bonjour", budget: { maxToolCalls: -1 } }),
        )
      ).status,
    ).toBe(400);
  });

  it("arrête un budget de tokens si le fournisseur ne déclare pas son usage", async () => {
    await configure();
    const response = await fetch(
      `${base}/api/runs`,
      json({ agentId, prompt: "bonjour", budget: { maxTotalTokens: 100 } }),
    );
    expect(response.status).toBe(202);
    const { runId } = (await response.json()) as { runId: string };
    expect(await waitResult(runId, "failed")).toMatchObject({
      error: expect.stringContaining("usage fournisseur indisponible"),
    });
    expect(complete).toHaveBeenCalledOnce();
    expect(
      await (await fetch(`${base}/api/runs/${runId}/usage`)).json(),
    ).toMatchObject({
      reportedTokens: null,
      completedResponsesWithoutUsableUsage: 1,
      completeness: "unknown",
    });
    expect(
      (
        await fetch(
          `${base}/api/runs`,
          json({
            agentId,
            prompt: "bonjour",
            budget: { maxTotalTokens: Number.MAX_SAFE_INTEGER + 1 },
          }),
        )
      ).status,
    ).toBe(400);
  });

  it("accepts a custom provider model and rejects unknown providers or invalid models", async () => {
    expect(
      (
        await fetch(
          `${base}/api/config/model-provider`,
          json({
            apiKey: secret,
            provider: "deepseek",
            model: "deepseek-reasoner",
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/api/config/model-provider`).then((response) =>
          response.json(),
        )
      ).model,
    ).toBe("deepseek-reasoner");
    expect(
      (
        await fetch(
          `${base}/api/config/model-provider`,
          json({ model: "gpt-4o-mini" }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${base}/api/config/model-provider`,
          json({ apiKey: "cle-openai-fictive", model: "gpt-4o-mini" }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${base}/api/config/model-provider`).then((response) =>
          response.json(),
        )
      ).model,
    ).toBe("gpt-4o-mini");
    expect(
      (
        await fetch(
          `${base}/api/config/model-provider`,
          json({ apiKey: secret, provider: "other" }),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await fetch(
          `${base}/api/config/model-provider`,
          json({ apiKey: secret, provider: "deepseek", model: "  " }),
        )
      ).status,
    ).toBe(400);
  });

  it("valide le type et la taille, bloque les requêtes cross-site et ne modifie pas une clé valide", async () => {
    expect((await configure()).status).toBe(200);
    for (const key of ["", "  ", "a\rb", "a\nb", "x".repeat(4097), 12, null]) {
      expect((await configure(key)).status).toBe(400);
    }
    expect(
      (
        await fetch(`${base}/api/config/openai-key`, {
          method: "POST",
          body: JSON.stringify({ apiKey: secret }),
        })
      ).status,
    ).toBe(415);
    expect(
      (
        await fetch(`${base}/api/config/openai-key`, {
          ...json({ apiKey: "autre" }),
          headers: {
            "content-type": "application/json",
            origin: "https://exemple.fr",
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/api/config/openai-key`, {
          ...json({ apiKey: "autre" }),
          headers: {
            "content-type": "application/json",
            "sec-fetch-site": "cross-site",
          },
        })
      ).status,
    ).toBe(403);
    expect(makeProvider).toHaveBeenCalledTimes(1);
    expect(await (await fetch(`${base}/api/config/openai-key`)).json()).toEqual(
      { configured: true, provider: "openai", model: "gpt-4o" },
    );
  });

  it.each([
    [401, "authentification"],
    [403, "autorisations"],
    [429, "limité"],
    [503, "indisponible"],
  ])("assainit les erreurs HTTP %i", async (status, expected) => {
    const error = Object.assign(new Error(`détail ${secret}`), {
      status,
      name: secret,
    });
    complete.mockRejectedValueOnce(error);
    await configure();
    const runId = await start();
    const response = await waitResult(runId, "failed");
    expect(response.error).toContain(expected);
    expect(JSON.stringify(response)).not.toContain(secret);
    const events = await (
      await fetch(`${base}/api/events?runId=${runId}`)
    ).text();
    expect(events).not.toContain(secret);
    const stream = await fetch(`${base}/api/events/stream`);
    const reader = stream.body!.getReader();
    let data = "";
    while (!data.includes("run.failed")) {
      const chunk = await reader.read();
      if (chunk.done) break;
      data += new TextDecoder().decode(chunk.value);
    }
    await reader.cancel();
    expect(data).not.toContain(secret);
  });
  it.each([
    [{ code: "ECONNRESET" }, "connexion"],
    [{ name: "APIConnectionError" }, "connexion"],
    [{ status: 400, message: secret }, "exécution a échoué"],
  ])("classe prudemment les autres erreurs", async (failure, expected) => {
    complete.mockRejectedValueOnce(failure);
    await configure();
    const response = await waitResult(await start(), "failed");
    expect(response.error).toContain(expected);
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  it("bloque une modification pendant une exécution et autorise une nouvelle clé après arrêt", async () => {
    complete.mockImplementationOnce(() => new Promise(() => {}));
    await configure("cle-initiale");
    const runId = await start();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    expect(await result(runId)).toEqual({ runId, status: "running" });
    expect((await configure("cle-suivante")).status).toBe(409);
    expect(makeProvider).toHaveBeenCalledTimes(1);
    expect(
      (await fetch(`${base}/api/runs/${runId}/stop`, { method: "POST" }))
        .status,
    ).toBe(200);
    expect(await waitResult(runId, "stopped")).toEqual({
      runId,
      status: "stopped",
    });
    expect((await configure("cle-suivante")).status).toBe(200);
    expect(makeProvider).toHaveBeenLastCalledWith("cle-suivante", "openai");
    expect(await waitResult(await start(), "completed")).toMatchObject({
      output: "réponse finale",
    });
  });

  it("reste en cours après un événement terminal tant que la promesse du runtime est en attente", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = runtime.run.bind(runtime);
    vi.spyOn(runtime, "run").mockImplementation(async (options) => {
      const value = await run(options);
      await gate;
      return value;
    });
    await configure();
    const runId = await start();
    await vi.waitFor(() =>
      expect(runtime.getRunStatus(runId)).toBe("completed"),
    );
    expect(await result(runId)).toEqual({ runId, status: "running" });
    expect((await configure("nouvelle-cle")).status).toBe(409);
    release();
    expect(await waitResult(runId, "completed")).toEqual({
      runId,
      status: "completed",
      output: "réponse finale",
    });
  });

  it("retrouve les anciens résultats persistés sans évincer les exécutions actives", async () => {
    await configure();
    complete.mockImplementationOnce(() => new Promise(() => {}));
    const active = await start();
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) {
      const id = await start();
      ids.push(id);
      await waitResult(id, "completed");
    }
    expect((await result(ids[0])).status).toBe("completed");
    expect((await result(ids[1])).status).toBe("completed");
    expect((await result(active)).status).toBe("running");
    expect(
      (
        await fetch(`${base}/api/runs/${active}`, {
          headers: { origin: "https://exemple.fr" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${base}/api/runs/${active}`, {
          headers: { "sec-fetch-site": "cross-site" },
        })
      ).status,
    ).toBe(403);
    await fetch(`${base}/api/runs/${active}/stop`, { method: "POST" });
    await waitResult(active, "stopped");
  }, 20_000);

  it("prend en charge une clé initiale et refuse une configuration reliée à un autre runtime", () => {
    expect(
      new ConfigurableOpenAIProvider("cle-initiale", makeProvider).configured,
    ).toBe(true);
    expect(new ConfigurableOpenAIProvider("", makeProvider).configured).toBe(
      false,
    );
    expect(() =>
      createMonitoringServer(runtime, {
        openAIConfig: new ConfigurableOpenAIProvider(),
      }),
    ).toThrow();
  });

  it("pointe le client compatible DeepSeek vers son endpoint officiel", () => {
    expect(createOpenAIClient(secret, "https://api.deepseek.com").baseURL).toBe(
      "https://api.deepseek.com",
    );
  });
});

describe("démarrage par défaut", () => {
  it("crée et démarre un serveur sans variable de clé", async () => {
    const oldKey = process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_API_KEY;
    const server = createMonitoringServer();
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect(
        await (await fetch(`${base}/api/config/openai-key`)).json(),
      ).toEqual({ configured: false, provider: "openai", model: "gpt-4o" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      if (oldKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldKey;
    }
  });
});

describe("persistance SQLite", () => {
  it("conserve l’avatar d’un agent après redémarrage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-avatar-"));
    const path = join(dir, "runs.db");
    const provider: AgentModelProvider = { name: "fake", complete: vi.fn() };
    let store = new SqliteRunStore(path);
    let server = createMonitoringServer(new MonitoringRuntime(provider), { store });
    const start = async () => {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      store.close();
    };
    try {
      let base = await start();
      const response = await fetch(`${base}/api/agents`, {
        method: "POST",
        body: JSON.stringify({ name: "Agent", instructions: "Aider", avatar: 7 }),
      });
      expect(response.status).toBe(201);
      const agent = await response.json() as { id: string; avatarUrl: string };
      await close();
      store = new SqliteRunStore(path);
      server = createMonitoringServer(new MonitoringRuntime(provider), { store });
      base = await start();
      expect(await (await fetch(`${base}/api/agents`)).json()).toEqual([
        expect.objectContaining({ id: agent.id, avatarUrl: agent.avatarUrl }),
      ]);
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("expose uniquement les messages disponibles du checkpoint, indépendamment de la possibilité de reprise", async () => {
    const store = new SqliteRunStore();
    const runtime = new MonitoringRuntime({ name: "fake", complete: vi.fn() });
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const absent = crypto.randomUUID();
      expect(
        (await fetch(`${base}/api/runs/${absent}/checkpoint-messages`)).status,
      ).toBe(404);
      store.saveRun({ runId: absent, status: "failed" });
      expect(
        (await fetch(`${base}/api/runs/${absent}/checkpoint-messages`)).status,
      ).toBe(404);

      const checkpoint = {
        agentId: "old-agent",
        messages: [{ role: "user", content: "hello" }],
        contextVariables: { privateValue: "ne-pas-renvoyer" },
        maxTurns: 2,
        remainingTurns: 1,
        budget: { maxToolCalls: 1 },
      };
      for (const status of [
        "running",
        "paused",
        "stopped",
        "failed",
        "completed",
      ] as const) {
        const runId = crypto.randomUUID();
        store.saveRun({ runId, status });
        store.saveCheckpoint(runId, checkpoint);
        const response = await fetch(
          `${base}/api/runs/${runId}/checkpoint-messages`,
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          runId,
          source: "checkpoint",
          complete: false,
          messages: checkpoint.messages,
        });
      }
      const legacy = crypto.randomUUID();
      store.saveRun({ runId: legacy, status: "failed" });
      store.saveCheckpoint(legacy, {
        ...checkpoint,
        remainingTurns: undefined,
      } as unknown as typeof checkpoint);
      expect(
        await (
          await fetch(`${base}/api/runs/${legacy}/checkpoint-messages`)
        ).json(),
      ).toEqual({
        runId: legacy,
        source: "checkpoint",
        complete: false,
        messages: checkpoint.messages,
      });
      expect(
        (await fetch(`${base}/api/runs/${legacy}/recover`, { method: "POST" }))
          .status,
      ).toBe(409);

      const corrupt = crypto.randomUUID();
      store.saveRun({ runId: corrupt, status: "failed" });
      store.saveCheckpoint(corrupt, {
        ...checkpoint,
        messages: [null],
      } as unknown as typeof checkpoint);
      expect(
        (await fetch(`${base}/api/runs/${corrupt}/checkpoint-messages`)).status,
      ).toBe(503);
      vi.spyOn(store, "getCheckpoint").mockImplementation(() => {
        throw new Error("détail confidentiel");
      });
      const failed = await fetch(
        `${base}/api/runs/${legacy}/checkpoint-messages`,
      );
      expect(failed.status).toBe(503);
      expect(await failed.text()).not.toContain("détail confidentiel");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("conserve le dernier checkpoint accessible après l’arrêt effectif d’un run", async () => {
    const store = new SqliteRunStore();
    const complete = vi
      .fn<AgentModelProvider["complete"]>()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tool-1",
                  type: "function",
                  function: { name: "work", arguments: "{}" },
                },
              ],
            },
          },
        ],
      } as never)
      .mockImplementationOnce(() => new Promise(() => {}));
    const tool = vi.fn(() => "tool output");
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent(
      "agent",
      new Agent({
        functions: [
          {
            name: "work",
            descriptor: { name: "work", description: "work", parameters: {} },
            func: tool,
          },
        ],
      }),
    );
    store.replaceToolPolicies("agent", [
      { toolName: "work", decision: "allow" },
    ]);
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const started = await fetch(`${base}/api/runs`, {
        method: "POST",
        body: JSON.stringify({ agentId: "agent", prompt: "hello" }),
      });
      const { runId } = (await started.json()) as { runId: string };
      await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(2));
      expect(
        (await fetch(`${base}/api/runs/${runId}/stop`, { method: "POST" }))
          .status,
      ).toBe(200);
      await vi.waitFor(async () =>
        expect(
          await (await fetch(`${base}/api/runs/${runId}`)).json(),
        ).toMatchObject({ status: "stopped" }),
      );
      expect(
        await (
          await fetch(`${base}/api/runs/${runId}/checkpoint-messages`)
        ).json(),
      ).toEqual({
        runId,
        source: "checkpoint",
        complete: false,
        messages: [
          expect.objectContaining({ role: "user", content: "hello" }),
          expect.objectContaining({
            role: "assistant",
            tool_calls: [expect.objectContaining({ id: "tool-1" })],
          }),
          expect.objectContaining({ role: "tool", content: "tool output" }),
        ],
      });
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual({
        runId,
        source: "transcript",
        complete: false,
        messages: [
          expect.objectContaining({ role: "user", content: "hello" }),
          expect.objectContaining({
            role: "assistant",
            tool_calls: [expect.objectContaining({ id: "tool-1" })],
          }),
          expect.objectContaining({ role: "tool", content: "tool output" }),
        ],
      });
      expect(tool).toHaveBeenCalledOnce();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("annule l’écriture de l’historique si le statut final ne peut pas être enregistré", () => {
    const store = new SqliteRunStore();
    try {
      store.saveRun({ runId: "run", status: "running" });
      vi.spyOn(store, "saveRun").mockImplementation(() => {
        throw new Error("storage error");
      });
      expect(() =>
        store.saveCompletedRun({ runId: "run", status: "completed" }, [
          { role: "user", content: "hello" },
        ]),
      ).toThrow();
      expect(store.getTranscript("run")).toBeUndefined();
      expect(store.getRun("run")).toEqual({ runId: "run", status: "running" });
    } finally {
      store.close();
    }
  });

  it("conserve un historique explicitement partiel après un redémarrage pendant un appel modèle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-interrupted-"));
    const path = join(dir, "runs.db");
    const provider: AgentModelProvider = {
      name: "fake",
      complete: vi.fn(() => new Promise<never>(() => {})),
    };
    let store = new SqliteRunStore(path);
    let runtime = new MonitoringRuntime(provider);
    const agent = new Agent({ name: "Pending agent" });
    runtime.registerAgent("agent", agent);
    let server = createMonitoringServer(runtime, { store });
    const start = async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    };
    try {
      let base = await start();
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({
            agentId: "agent",
            prompt: "in-flight request",
          }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(() => expect(provider.complete).toHaveBeenCalledOnce());
      const expected = {
        runId,
        source: "transcript",
        complete: false,
        messages: [{ role: "user", content: "in-flight request" }],
      };
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual(expected);
      await close();

      store = new SqliteRunStore(path);
      runtime = new MonitoringRuntime(provider);
      runtime.registerAgent("agent", agent);
      server = createMonitoringServer(runtime, { store });
      base = await start();
      expect(
        await (await fetch(`${base}/api/runs/${runId}`)).json(),
      ).toMatchObject({ status: "failed" });
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual(expected);
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("conserve un historique explicitement partiel après un redémarrage pendant un appel modèle", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-interrupted-"));
    const path = join(dir, "runs.db");
    const provider: AgentModelProvider = {
      name: "fake",
      complete: vi.fn(() => new Promise<never>(() => {})),
    };
    let store = new SqliteRunStore(path);
    let runtime = new MonitoringRuntime(provider);
    const agent = new Agent({ name: "Pending agent" });
    runtime.registerAgent("agent", agent);
    let server = createMonitoringServer(runtime, { store });
    const start = async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    };
    try {
      let base = await start();
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({
            agentId: "agent",
            prompt: "in-flight request",
          }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(() => expect(provider.complete).toHaveBeenCalledOnce());
      const expected = {
        runId,
        source: "transcript",
        complete: false,
        messages: [{ role: "user", content: "in-flight request" }],
      };
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual(expected);
      await close();

      store = new SqliteRunStore(path);
      runtime = new MonitoringRuntime(provider);
      runtime.registerAgent("agent", agent);
      server = createMonitoringServer(runtime, { store });
      base = await start();
      expect(
        await (await fetch(`${base}/api/runs/${runId}`)).json(),
      ).toMatchObject({ status: "failed" });
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual(expected);
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("conserve le dernier historique partiel si l’enregistrement final échoue", async () => {
    const store = new SqliteRunStore();
    const provider: AgentModelProvider = {
      name: "fake",
      complete: vi
        .fn()
        .mockResolvedValue({
          choices: [{ message: { role: "assistant", content: "done" } }],
        }),
    };
    const server = createMonitoringServer(new MonitoringRuntime(provider), {
      store,
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { id } = (await (
        await fetch(`${base}/api/agents`, {
          method: "POST",
          body: JSON.stringify({ name: "Test", instructions: "Répondre" }),
        })
      ).json()) as { id: string };
      vi.spyOn(store, "saveCompletedRun").mockImplementation(() => {
        throw new Error("détail confidentiel");
      });
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({ agentId: id, prompt: "bonjour" }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(() =>
        expect(store.getRun(runId)).toMatchObject({
          status: "completed",
          output: "done",
        }),
      );
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual({
        runId,
        source: "transcript",
        complete: false,
        messages: [
          { role: "user", content: "bonjour" },
          expect.objectContaining({ role: "assistant", content: "done" }),
        ],
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain(
        "détail confidentiel",
      );
    } finally {
      log.mockRestore();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("refuse la création si la persistance échoue, sans enregistrer un agent fantôme", async () => {
    const store = new SqliteRunStore();
    const runtime = new MonitoringRuntime({ name: "fake", complete: vi.fn() });
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      vi.spyOn(store, "saveAgent").mockImplementation(() => {
        throw new Error("secret");
      });
      const response = await fetch(`${base}/api/agents`, {
        method: "POST",
        body: JSON.stringify({ name: "Test", instructions: "Répondre" }),
      });
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("secret");
      expect(runtime.listAgents()).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("refuse de reprendre après une activité incertaine et préserve le checkpoint consultable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-recover-"));
    const path = join(dir, "runs.db");
    const tool = vi.fn(
      () =>
        new Result({
          value: "lookup result",
          context_variables: { nested: { value: 42 } },
        }),
    );
    const agent = new Agent({
      name: "Tool agent",
      functions: [
        {
          name: "lookup",
          descriptor: { name: "lookup", description: "Lookup", parameters: {} },
          func: tool,
        },
      ],
    });
    const complete = vi
      .fn<AgentModelProvider["complete"]>()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call-1",
                  type: "function",
                  function: { name: "lookup", arguments: "{}" },
                },
              ],
            },
          },
        ],
      } as never)
      .mockRejectedValueOnce(new Error("provider failed"));
    const provider: AgentModelProvider = { name: "fake", complete };
    let store = new SqliteRunStore(path);
    store.replaceToolPolicies("tool-agent", [
      { toolName: "lookup", decision: "allow" },
    ]);
    let runtime = new MonitoringRuntime(provider);
    runtime.registerAgent("tool-agent", agent);
    let server = createMonitoringServer(runtime, { store });
    const start = async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    };
    try {
      let base = await start();
      const started = await fetch(`${base}/api/runs`, {
        method: "POST",
        body: JSON.stringify({
          agentId: "tool-agent",
          prompt: "hello",
          maxTurns: 4,
        }),
      });
      const { runId } = (await started.json()) as { runId: string };
      await vi.waitFor(async () =>
        expect(
          (await (await fetch(`${base}/api/runs/${runId}`)).json()).status,
        ).toBe("failed"),
      );
      const partialHistory = {
        runId,
        source: "transcript",
        complete: false,
        messages: [
          expect.objectContaining({ role: "user", content: "hello" }),
          expect.objectContaining({
            role: "assistant",
            tool_calls: [expect.objectContaining({ id: "call-1" })],
          }),
          expect.objectContaining({
            role: "tool",
            tool_call_id: "call-1",
            content: "lookup result",
          }),
        ],
      };
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual(partialHistory);
      expect(tool).toHaveBeenCalledOnce();
      expect(store.getCheckpoint(runId)).toMatchObject({
        agentId: "tool-agent",
        maxTurns: 4,
        remainingTurns: 3,
      });
      const expectedCheckpoint = {
        runId,
        source: "checkpoint",
        complete: false,
        messages: [
          expect.objectContaining({ role: "user", content: "hello" }),
          expect.objectContaining({
            role: "assistant",
            tool_calls: [expect.objectContaining({ id: "call-1" })],
          }),
          expect.objectContaining({
            role: "tool",
            tool_call_id: "call-1",
            content: "lookup result",
          }),
        ],
      };
      expect(
        await (
          await fetch(`${base}/api/runs/${runId}/checkpoint-messages`)
        ).json(),
      ).toEqual(expectedCheckpoint);
      await close();
      store = new SqliteRunStore(path);
      runtime = new MonitoringRuntime(provider);
      runtime.registerAgent("tool-agent", agent);
      server = createMonitoringServer(runtime, { store });
      base = await start();
      expect(
        await (
          await fetch(`${base}/api/runs/${runId}/checkpoint-messages`)
        ).json(),
      ).toEqual(expectedCheckpoint);
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual(partialHistory);
      const recovered = await fetch(`${base}/api/runs/${runId}/recover`, {
        method: "POST",
      });
      expect(recovered.status).toBe(409);
      expect(await recovered.text()).toContain("sécurité du checkpoint");
      expect(tool).toHaveBeenCalledOnce();
      expect(complete).toHaveBeenCalledTimes(2);
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it("refuse la reprise si le budget ou les tours restants ne peuvent pas être garantis", async () => {
    const store = new SqliteRunStore();
    const complete = vi.fn();
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("agent", new Agent());
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const checkpoint = {
        agentId: "agent",
        messages: [{ role: "user", content: "hello" }],
        contextVariables: {},
        maxTurns: 2,
        remainingTurns: 1,
      };
      for (const [value, message] of [
        [{ ...checkpoint, budget: { maxToolCalls: 1 } }, "budget"],
        [{ ...checkpoint, remainingTurns: 0 }, "tour"],
        [{ ...checkpoint, remainingTurns: undefined }, "checkpoint"],
      ] as const) {
        const runId = crypto.randomUUID();
        store.saveRun({ runId, status: "failed" });
        store.saveCheckpoint(runId, value as typeof checkpoint);
        const response = await fetch(`${base}/api/runs/${runId}/recover`, {
          method: "POST",
        });
        expect(response.status).toBe(409);
        expect(await response.text()).toContain(message);
      }
      expect(complete).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("refuse une reprise budgétée si un événement non terminal suit le checkpoint", async () => {
    const store = new SqliteRunStore();
    const complete = vi.fn();
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("agent", new Agent());
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const original = crypto.randomUUID();
      store.saveRun({ runId: original, status: "failed" });
      store.saveCheckpoint(original, {
        agentId: "agent",
        messages: [{ role: "user", content: "hello" }],
        contextVariables: {},
        maxTurns: 2,
        remainingTurns: 1,
        budget: { maxToolCalls: 1 },
        budgetConsumption: {
          tokens: 0,
          toolCalls: 0,
          handoffs: 0,
          elapsedMs: 0,
        },
        checkpointedAt: Date.now(),
      });
      store.appendEvent({
        id: crypto.randomUUID(),
        runId: original,
        agentId: "agent",
        type: "model.requested",
        timestamp: new Date().toISOString(),
      });
      const response = await fetch(`${base}/api/runs/${original}/recover`, {
        method: "POST",
      });
      expect(response.status).toBe(409);
      expect(await response.text()).toContain("après le checkpoint");
      expect(complete).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("refuse aussi la reprise sans budget si la sécurité du checkpoint est incertaine", async () => {
    const store = new SqliteRunStore();
    const complete = vi.fn();
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("agent", new Agent());
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const checkpoint = {
        agentId: "agent",
        messages: [{ role: "user", content: "hello" }],
        contextVariables: {},
        maxTurns: 2,
        remainingTurns: 1,
      };
      const unsafeMarkerRun = crypto.randomUUID();
      store.saveRun({ runId: unsafeMarkerRun, status: "failed" });
      store.saveCheckpoint(unsafeMarkerRun, checkpoint);
      store.markCheckpointUnsafe(unsafeMarkerRun);

      const unsafeEventRun = crypto.randomUUID();
      store.saveRun({ runId: unsafeEventRun, status: "failed" });
      store.saveCheckpoint(unsafeEventRun, checkpoint);
      store.appendEvent({
        id: crypto.randomUUID(),
        runId: unsafeEventRun,
        agentId: "agent",
        type: "tool.started",
        timestamp: new Date().toISOString(),
      });

      for (const runId of [unsafeMarkerRun, unsafeEventRun]) {
        const response = await fetch(`${base}/api/runs/${runId}/recover`, {
          method: "POST",
        });
        expect(response.status).toBe(409);
      }
      expect(complete).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("permet une reprise sans budget depuis un checkpoint encore sûr", async () => {
    const store = new SqliteRunStore();
    const complete = vi
      .fn()
      .mockResolvedValue({
        choices: [{ message: { role: "assistant", content: "continued" } }],
      });
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("agent", new Agent());
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const original = crypto.randomUUID();
      store.saveRun({ runId: original, status: "failed" });
      store.saveCheckpoint(original, {
        agentId: "agent",
        messages: [{ role: "user", content: "hello" }],
        contextVariables: {},
        maxTurns: 2,
        remainingTurns: 1,
      });

      const response = await fetch(`${base}/api/runs/${original}/recover`, {
        method: "POST",
      });
      expect(response.status).toBe(202);
      const { runId } = (await response.json()) as { runId: string };
      await vi.waitFor(async () =>
        expect(
          await (await fetch(`${base}/api/runs/${runId}`)).json(),
        ).toMatchObject({ status: "completed", output: "continued" }),
      );
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it.each([
    [
      { maxTotalTokens: 100 },
      { tokens: 99, toolCalls: 0, handoffs: 0, elapsedMs: 0 },
      "tokens",
      1,
      202,
    ],
    [
      { maxToolCalls: 1 },
      { tokens: 0, toolCalls: 1, handoffs: 0, elapsedMs: 0 },
      "toolCalls",
      1,
      202,
    ],
    [
      { maxDurationMs: 1 },
      { tokens: 0, toolCalls: 0, handoffs: 0, elapsedMs: 1 },
      "duration",
      0,
      409,
    ],
  ] as const)(
    "restaure les consommations %s avant de reprendre",
    async (budget, budgetConsumption, limit, expectedCalls, expectedStatus) => {
      const store = new SqliteRunStore();
      const complete = vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "tool",
                  type: "function",
                  function: { name: "work", arguments: "{}" },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
      });
      const runtime = new MonitoringRuntime({ name: "fake", complete });
      runtime.registerAgent(
        "agent",
        new Agent({
          functions: [
            {
              name: "work",
              descriptor: { name: "work", description: "work", parameters: {} },
              func: () => "done",
            },
          ],
        }),
      );
      store.replaceToolPolicies("agent", [
        { toolName: "work", decision: "allow" },
      ]);
      const server = createMonitoringServer(runtime, { store });
      try {
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
        const original = crypto.randomUUID();
        store.saveRecoveryRun(
          { runId: original, status: "failed" },
          {
            agentId: "agent",
            messages: [{ role: "user", content: "hello" }],
            contextVariables: {},
            maxTurns: 2,
            remainingTurns: 1,
            budget,
            budgetConsumption,
            checkpointedAt: Date.now(),
          },
        );
        const response = await fetch(`${base}/api/runs/${original}/recover`, {
          method: "POST",
        });
        expect(response.status).toBe(expectedStatus);
        if (expectedStatus === 409) {
          expect(await response.text()).toContain("budget de durée");
          expect(complete).not.toHaveBeenCalled();
          return;
        }
        const { runId } = (await response.json()) as { runId: string };
        await vi.waitFor(async () =>
          expect(
            await (await fetch(`${base}/api/runs/${runId}`)).json(),
          ).toMatchObject({ status: "failed", limit }),
        );
        expect(complete).toHaveBeenCalledTimes(expectedCalls);
        expect(store.getCheckpoint(runId)).toMatchObject({
          budget,
          budgetConsumption: {
            tokens: budgetConsumption.tokens,
            toolCalls: budgetConsumption.toolCalls,
          },
          recoverySafe: false,
        });
        expect(
          (await fetch(`${base}/api/runs/${runId}/recover`, { method: "POST" }))
            .status,
        ).toBe(409);
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
        store.close();
      }
    },
  );

  it("pagine les exécutions en ordre de création même si leur état change", async () => {
    const store = new SqliteRunStore();
    const server = createMonitoringServer(
      new MonitoringRuntime({ name: "fake", complete: vi.fn() }),
      { store },
    );
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
      for (const runId of ids) store.saveRun({ runId, status: "running" });
      const first = (await (
        await fetch(`${base}/api/runs?limit=2`)
      ).json()) as {
        runs: Array<{ runId: string }>;
        nextCursor: string | null;
      };
      expect(first.runs.map((run) => run.runId)).toEqual([ids[2], ids[1]]);
      expect(first.nextCursor).toBe(ids[1]);
      store.saveRun({ runId: ids[0], status: "completed" });
      const second = await (
        await fetch(`${base}/api/runs?limit=2&before=${first.nextCursor}`)
      ).json();
      expect(second).toEqual({
        runs: [{ runId: ids[0], status: "completed" }],
        nextCursor: null,
      });
      expect((await fetch(`${base}/api/runs?limit=0`)).status).toBe(400);
      expect((await fetch(`${base}/api/runs?before=invalid`)).status).toBe(400);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("ne redonne pas tous les tours lors de la reprise", async () => {
    const store = new SqliteRunStore();
    const complete = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "tool",
                type: "function",
                function: { name: "work", arguments: "{}" },
              },
            ],
          },
        },
      ],
    });
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("agent", new Agent());
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const original = crypto.randomUUID();
      store.saveRecoveryRun(
        { runId: original, status: "failed" },
        {
          agentId: "agent",
          messages: [{ role: "user", content: "hello" }],
          contextVariables: {},
          maxTurns: 3,
          remainingTurns: 1,
        },
      );
      const response = await fetch(`${base}/api/runs/${original}/recover`, {
        method: "POST",
      });
      expect(response.status).toBe(202);
      const { runId } = (await response.json()) as { runId: string };
      await vi.waitFor(async () =>
        expect(
          await (await fetch(`${base}/api/runs/${runId}`)).json(),
        ).toMatchObject({ status: "failed", limit: "turns" }),
      );
      expect(complete).toHaveBeenCalledOnce();
      expect(store.getCheckpoint(runId)).toMatchObject({
        maxTurns: 1,
        remainingTurns: 0,
      });
      expect(
        (await fetch(`${base}/api/runs/${runId}/recover`, { method: "POST" }))
          .status,
      ).toBe(409);
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("refuse de lancer une exécution lorsque son enregistrement initial échoue", async () => {
    const store = new SqliteRunStore();
    const complete = vi.fn();
    const server = createMonitoringServer(
      new MonitoringRuntime({ name: "fake", complete }),
      { store },
    );
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const agent = (await (
        await fetch(`${base}/api/agents`, {
          method: "POST",
          body: JSON.stringify({ name: "Test", instructions: "Répondre" }),
        })
      ).json()) as { id: string };
      vi.spyOn(store, "saveRun").mockImplementation(() => {
        throw new Error("détail confidentiel");
      });
      const response = await fetch(`${base}/api/runs`, {
        method: "POST",
        body: JSON.stringify({ agentId: agent.id, prompt: "bonjour" }),
      });
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("détail confidentiel");
      expect(complete).not.toHaveBeenCalled();
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("conserve les exécutions et événements après recréation du serveur et marque les runs interrompus", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-test-"));
    const dbPath = join(dir, "runs.db");
    const secret = "secret-fictif-non-persistant";
    const provider: AgentModelProvider = {
      name: "fake",
      complete: vi
        .fn()
        .mockResolvedValue({
          choices: [
            { message: { role: "assistant", content: "résultat enregistré" } },
          ],
        }),
    };
    const config = new ConfigurableOpenAIProvider(secret, () => provider);
    let store = new SqliteRunStore(dbPath);
    let server = createMonitoringServer(new MonitoringRuntime(config), {
      store,
    });
    const startServer = async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const closeServer = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    };
    try {
      let base = await startServer();
      const created = await fetch(`${base}/api/agents`, {
        method: "POST",
        body: JSON.stringify({ name: "Test", instructions: "Répondre" }),
      });
      const { id: agentId } = (await created.json()) as { id: string };
      const started = await fetch(`${base}/api/runs`, {
        method: "POST",
        body: JSON.stringify({ agentId, prompt: "bonjour" }),
      });
      const { runId } = (await started.json()) as { runId: string };
      await vi.waitFor(async () => {
        expect(
          await (await fetch(`${base}/api/runs/${runId}`)).json(),
        ).toMatchObject({ status: "completed", output: "résultat enregistré" });
      });
      const eventsBefore = (await (
        await fetch(`${base}/api/events?runId=${runId}`)
      ).json()) as Array<{ id: string; type: string }>;
      expect(eventsBefore.map((event) => event.type)).toContain(
        "run.completed",
      );
      const interruptedId = crypto.randomUUID();
      const pausedId = crypto.randomUUID();
      store.saveRun({ runId: interruptedId, status: "running" });
      store.saveRun({ runId: pausedId, status: "paused" });
      await closeServer();
      expect(readFileSync(dbPath).includes(Buffer.from(secret))).toBe(false);

      store = new SqliteRunStore(dbPath);
      server = createMonitoringServer(new MonitoringRuntime(provider), {
        store,
      });
      base = await startServer();
      expect(await (await fetch(`${base}/api/runs/${runId}`)).json()).toEqual({
        runId,
        status: "completed",
        output: "résultat enregistré",
      });
      expect(
        await (await fetch(`${base}/api/runs/${runId}/messages`)).json(),
      ).toEqual({
        runId,
        source: "transcript",
        complete: true,
        messages: [
          { role: "user", content: "bonjour" },
          expect.objectContaining({
            role: "assistant",
            content: "résultat enregistré",
          }),
        ],
      });
      expect(await (await fetch(`${base}/api/runs?limit=3`)).json()).toEqual({
        runs: [
          {
            runId: pausedId,
            status: "failed",
            error: "Exécution interrompue par un redémarrage.",
          },
          {
            runId: interruptedId,
            status: "failed",
            error: "Exécution interrompue par un redémarrage.",
          },
          { runId, status: "completed", output: "résultat enregistré" },
        ],
        nextCursor: null,
      });
      expect(
        await (await fetch(`${base}/api/events?runId=${runId}`)).json(),
      ).toEqual(eventsBefore);
      expect(
        await (await fetch(`${base}/api/events?runId=${runId}&limit=1`)).json(),
      ).toEqual(eventsBefore.slice(0, 1));
      for (const id of [interruptedId, pausedId]) {
        expect(await (await fetch(`${base}/api/runs/${id}`)).json()).toEqual({
          runId: id,
          status: "failed",
          error: "Exécution interrompue par un redémarrage.",
        });
      }
      expect(await (await fetch(`${base}/api/agents`)).json()).toEqual([
        expect.objectContaining({ id: agentId, name: "Test", model: "gpt-4o" }),
      ]);
    } finally {
      if (server.listening) await closeServer();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuse par défaut les outils et respecte la permission persistée explicite", async () => {
    const store = new SqliteRunStore();
    const tool = vi.fn(() => "side effect");
    const agent = new Agent({
      name: "Restricted",
      functions: [
        {
          name: "dangerous",
          descriptor: {
            name: "dangerous",
            description: "Dangerous",
            parameters: {},
          },
          func: tool,
        },
      ],
    });
    const complete = vi
      .fn<AgentModelProvider["complete"]>()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "deny-1",
                  type: "function",
                  function: { name: "dangerous", arguments: "{}" },
                },
              ],
            },
          },
        ],
      } as never)
      .mockResolvedValueOnce({
        choices: [{ message: { role: "assistant", content: "denied" } }],
      } as never)
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "allow-1",
                  type: "function",
                  function: { name: "dangerous", arguments: "{}" },
                },
              ],
            },
          },
        ],
      } as never)
      .mockResolvedValueOnce({
        choices: [{ message: { role: "assistant", content: "allowed" } }],
      } as never);
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    const policyAgentId = crypto.randomUUID();
    runtime.registerAgent(policyAgentId, agent);
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      expect(
        await (
          await fetch(`${base}/api/agents/${policyAgentId}/permissions`)
        ).json(),
      ).toEqual({
        agentId: policyAgentId,
        tools: [{ toolName: "dangerous", decision: "deny" }],
      });
      const startRun = async () =>
        (
          await fetch(`${base}/api/runs`, {
            method: "POST",
            body: JSON.stringify({
              agentId: policyAgentId,
              prompt: "call dangerous",
            }),
          })
        ).json() as Promise<{ runId: string }>;
      const denied = await startRun();
      await vi.waitFor(() =>
        expect(store.getRun(denied.runId)?.status).toBe("completed"),
      );
      expect(tool).not.toHaveBeenCalled();

      expect(
        (
          await fetch(`${base}/api/agents/${policyAgentId}/permissions`, {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              tools: [{ toolName: "dangerous", decision: "allow" }],
            }),
          })
        ).status,
      ).toBe(200);
      const allowed = await startRun();
      await vi.waitFor(() =>
        expect(store.getRun(allowed.runId)?.status).toBe("completed"),
      );
      expect(tool).toHaveBeenCalledOnce();
      expect(store.listAuditEntries().map((entry) => entry.outcome)).toContain(
        "denied",
      );
      expect(store.listAuditEntries().map((entry) => entry.outcome)).toContain(
        "allowed",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("met un outil en attente, masque les secrets et exécute une seule fois après approbation", async () => {
    const store = new SqliteRunStore();
    const tool = vi.fn(() => "executed");
    const agent = new Agent({
      name: "Approval agent",
      functions: [
        {
          name: "charge",
          descriptor: {
            name: "charge",
            description: "Charge",
            parameters: {
              apiKey: {
                type: "string",
                required: true,
                description: "API credential",
              },
            },
          },
          func: tool,
        },
      ],
    });
    const complete = vi
      .fn<AgentModelProvider["complete"]>()
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "charge-call",
                  type: "function",
                  function: {
                    name: "charge",
                    arguments: '{"apiKey":"secret-value"}',
                  },
                },
              ],
            },
          },
        ],
      } as never)
      .mockResolvedValueOnce({
        choices: [{ message: { role: "assistant", content: "finished" } }],
      } as never);
    const runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("approval-agent", agent);
    store.replaceToolPolicies("approval-agent", [
      { toolName: "charge", decision: "approval_required" },
    ]);
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({ agentId: "approval-agent", prompt: "charge" }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(async () =>
        expect(
          (
            (await (await fetch(`${base}/api/approvals`)).json()) as {
              approvals: unknown[];
            }
          ).approvals,
        ).toHaveLength(1),
      );
      expect(store.getRun(runId)?.status).toBe("waiting_approval");
      expect(tool).not.toHaveBeenCalled();
      const pendingResponse = await fetch(`${base}/api/approvals`);
      const pendingText = await pendingResponse.text();
      const { approvals } = JSON.parse(pendingText) as {
        approvals: Array<{ id: string; arguments: Record<string, unknown> }>;
      };
      const approvalId = approvals[0].id;
      expect(approvals[0].arguments).toEqual({ apiKey: "[REDACTED]" });
      expect(pendingText).not.toContain("secret-value");

      const approved = await fetch(
        `${base}/api/approvals/${approvalId}/approve`,
        { method: "POST" },
      );
      expect(approved.status).toBe(202);
      expect(
        (
          await fetch(`${base}/api/approvals/${approvalId}/approve`, {
            method: "POST",
          })
        ).status,
      ).toBe(409);
      await vi.waitFor(() =>
        expect(store.getApprovalRequest(approvalId)?.status).toBe("completed"),
      );
      expect(tool).toHaveBeenCalledOnce();
      expect(JSON.stringify(store.listAuditEntries())).not.toContain(
        "secret-value",
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("interrompt le run à la fermeture et refuse une reprise multi-outils incomplète", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-approval-multiple-"));
    const path = join(dir, "runs.db");
    const first = vi.fn(() => "first");
    const second = vi.fn(() => "second");
    const agent = new Agent({
      functions: [
        {
          name: "first",
          descriptor: { name: "first", description: "First", parameters: {} },
          func: first,
        },
        {
          name: "second",
          descriptor: { name: "second", description: "Second", parameters: {} },
          func: second,
        },
      ],
    });
    const complete = vi.fn<AgentModelProvider["complete"]>().mockResolvedValue({
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "first-call",
                type: "function",
                function: { name: "first", arguments: "{}" },
              },
              {
                id: "second-call",
                type: "function",
                function: { name: "second", arguments: "{}" },
              },
            ],
          },
        },
      ],
    } as never);
    let store = new SqliteRunStore(path);
    store.replaceToolPolicies("agent", [
      { toolName: "first", decision: "approval_required" },
      { toolName: "second", decision: "allow" },
    ]);
    let runtime = new MonitoringRuntime({ name: "fake", complete });
    runtime.registerAgent("agent", agent);
    let server = createMonitoringServer(runtime, { store });
    const start = async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    };
    try {
      let base = await start();
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({ agentId: "agent", prompt: "call both" }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(() =>
        expect(store.listApprovalRequests("pending")).toHaveLength(1),
      );
      const approvalId = store.listApprovalRequests("pending")[0].id;
      await close();
      await vi.waitFor(() =>
        expect(runtime.getRunStatus(runId)).toBe("stopped"),
      );
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();
      expect(complete).toHaveBeenCalledOnce();

      store = new SqliteRunStore(path);
      runtime = new MonitoringRuntime({ name: "fake", complete });
      runtime.registerAgent("agent", agent);
      server = createMonitoringServer(runtime, { store });
      base = await start();
      expect(
        (
          await fetch(`${base}/api/approvals/${approvalId}/approve`, {
            method: "POST",
          })
        ).status,
      ).toBe(409);
      expect(store.getApprovalRequest(approvalId)?.status).toBe("pending");
      expect(first).not.toHaveBeenCalled();
      expect(second).not.toHaveBeenCalled();
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reprend après redémarrage une approbation persistée sans rejouer l’outil avant décision", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-approval-restart-"));
    const path = join(dir, "runs.db");
    const tool = vi.fn(() => "executed-once");
    const agent = new Agent({
      name: "Restart agent",
      functions: [
        {
          name: "commit",
          descriptor: { name: "commit", description: "Commit", parameters: {} },
          func: tool,
        },
      ],
    });
    const pendingProvider: AgentModelProvider = {
      name: "pending",
      complete: vi.fn().mockResolvedValue({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "commit-call",
                  type: "function",
                  function: { name: "commit", arguments: "{}" },
                },
              ],
            },
          },
        ],
      }),
    };
    let store = new SqliteRunStore(path);
    store.replaceToolPolicies("restart-agent", [
      { toolName: "commit", decision: "approval_required" },
    ]);
    let runtime = new MonitoringRuntime(pendingProvider);
    runtime.registerAgent("restart-agent", agent);
    let server = createMonitoringServer(runtime, { store });
    const start = async () => {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    };
    const close = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    };
    try {
      let base = await start();
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({ agentId: "restart-agent", prompt: "commit" }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(() =>
        expect(store.listApprovalRequests("pending")).toHaveLength(1),
      );
      const approvalId = store.listApprovalRequests("pending")[0].id;
      expect(tool).not.toHaveBeenCalled();
      await close();

      store = new SqliteRunStore(path);
      const resumedProvider: AgentModelProvider = {
        name: "resumed",
        complete: vi
          .fn()
          .mockResolvedValue({
            choices: [{ message: { role: "assistant", content: "done" } }],
          }),
      };
      runtime = new MonitoringRuntime(resumedProvider);
      runtime.registerAgent("restart-agent", agent);
      server = createMonitoringServer(runtime, { store });
      base = await start();
      expect(
        await (await fetch(`${base}/api/runs/${runId}`)).json(),
      ).toMatchObject({ status: "failed" });
      expect((await fetch(`${base}/api/approvals`)).status).toBe(200);
      expect(tool).not.toHaveBeenCalled();

      const response = await fetch(
        `${base}/api/approvals/${approvalId}/approve`,
        { method: "POST" },
      );
      expect(response.status).toBe(202);
      expect(
        (
          await fetch(`${base}/api/approvals/${approvalId}/approve`, {
            method: "POST",
          })
        ).status,
      ).toBe(409);
      await vi.waitFor(() =>
        expect(store.getApprovalRequest(approvalId)?.status).toBe("completed"),
      );
      expect(tool).toHaveBeenCalledOnce();
      expect(
        store
          .listAuditEntries()
          .some(
            (entry) =>
              entry.action === "approval.execute" &&
              entry.outcome === "completed",
          ),
      ).toBe(true);
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
