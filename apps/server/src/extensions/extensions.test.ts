import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@agentflow/agents";
import { afterAll, describe, expect, it } from "vitest";
import { withPersona } from "./extensions.js";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer, listenOnLoopback } from "../server.js";
import { htmlToText, insideDirectory, toolCatalog } from "./tools.js";

const directory = mkdtempSync(join(tmpdir(), "tools-"));
writeFileSync(join(directory, "note.txt"), "ok");
writeFileSync(join(directory, ".env"), "SECRET=1");
afterAll(() => rmSync(directory, { recursive: true, force: true }));

describe("outils et agents", () => {
  it("reste dans le dossier partagé et cache les fichiers sensibles", async () => {
    await expect(insideDirectory(directory, "note.txt")).resolves.toContain("note.txt");
    await expect(insideDirectory(directory, "..")).rejects.toThrow("refusé");
    await expect(insideDirectory(directory, ".env")).rejects.toThrow("refusé");
    expect(htmlToText("<p>a</p><script>x()</script><b>b</b>")).toBe("a b");
  });

  it("lit uniquement les fichiers du dossier activé et coupe les pages web longues", async () => {
    expect(toolCatalog().map(({ name }) => name)).toEqual(["current_time", "read_web_page"]);
    const catalog = toolCatalog({
      filesDir: directory,
      fetcher: async () => "<p>texte</p>".repeat(2_000),
    });
    const list = catalog.find(({ name }) => name === "list_files")!;
    const read = catalog.find(({ name }) => name === "read_file")!;
    const web = catalog.find(({ name }) => name === "read_web_page")!;
    expect(await list.func({ path: "." })).toContain("note.txt");
    expect(await list.func({ path: "." })).not.toContain(".env");
    expect(await read.func({ path: "note.txt" })).toBe("ok");
    await expect(read.func({ path: "../outside.txt" })).rejects.toThrow("refusé");
    expect(String(await web.func({ url: "https://example.com" })).length).toBeLessThanOrEqual(8_000);
  });

  it("active les outils de sortie seulement avec un dossier dédié et les limite à la mission", async () => {
    expect(toolCatalog().map(({ name }) => name)).not.toContain("create_file");
    const catalog = toolCatalog({ outputDir: directory });
    const create = catalog.find(({ name }) => name === "create_file")!;
    const replace = catalog.find(({ name }) => name === "replace_file")!;
    const context_variables = { workspaceId: "ws-tool-test", missionId: "mission-tool-test" };
    const args = { path: "report.txt", content: "livrable", context_variables };
    expect(JSON.parse(String(await create.func(args)))).toMatchObject({ saved: true, path: "report.txt", size: 8 });
    await expect(create.func(args)).rejects.toThrow("existe déjà");
    expect(JSON.parse(String(await replace.func({ ...args, content: "nouveau" })))).toMatchObject({ saved: true, path: "report.txt", size: 7 });
  });

  it("ajoute le profil sans modifier les instructions enregistrées", () => {
    const agent = Object.assign(new Agent({ instructions: "base" }), { persona: "Rôle : QA" });
    expect(withPersona(agent).instructions).toBe("base\n\nRôle : QA");
    expect(agent.instructions).toBe("base");
  });

  it("attribue des outils puis supprime l'agent", async () => {
    const store = new SqliteRunStore();
    await store.set("general", "preference", "compact");
    const server = createMonitoringServer(undefined, { store, filesDir: directory, outputDir: join(directory, "output") });
    process.env.PORT = "0";
    const { port } = await listenOnLoopback(server);
    const call = (method: string, path: string, body?: object) =>
      fetch(`http://127.0.0.1:${port}/api${path}`, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
    try {
      const availableTools = await (await call("GET", "/tools")).json() as Array<{ name: string }>;
      expect(availableTools.map(({ name }) => name)).toEqual(["current_time", "read_web_page", "web_search", "firecrawl_page", "list_files", "read_file", "read_document", "create_file", "replace_file"]);
      expect(await (await call("GET", "/memory/list")).json()).toEqual([{ scope: "general", key: "preference" }]);
      const { id } = await (await call("POST", "/agents", { name: "A", instructions: "x" })).json() as { id: string };
      expect(await (await call("PUT", "/twin/agent", { agentId: id })).json()).toEqual({ agentId: id });
      expect(await (await call("GET", "/twin/agent")).json()).toEqual({ agentId: id });
      expect((await call("PUT", `/agents/${id}/tools`, { tools: ["current_time", "read_web_page", "web_search", "read_document"] })).status).toBe(200);
      const permissions = await (await call("GET", `/agents/${id}/permissions`)).json() as { tools: Array<{ toolName: string; decision: string }> };
      expect(permissions.tools).toMatchObject([
        { toolName: "current_time", decision: "allow" },
        { toolName: "read_web_page", decision: "approval_required" },
        { toolName: "web_search", decision: "approval_required" },
        { toolName: "read_document", decision: "approval_required" },
      ]);
      expect((await call("PUT", `/agents/${id}/permissions`, { tools: [
        { toolName: "current_time", decision: "allow" },
        { toolName: "read_web_page", decision: "allow" },
        { toolName: "web_search", decision: "allow" },
        { toolName: "read_document", decision: "allow" },
      ] })).status).toBe(200);
      expect((await call("PUT", `/agents/${id}/permissions`, { tools: [
        { toolName: "current_time", decision: "allow" },
        { toolName: "unknown_tool", decision: "allow" },
        { toolName: "web_search", decision: "allow" },
        { toolName: "read_document", decision: "allow" },
      ] })).status).toBe(400);
      expect((await call("PUT", `/agents/${id}/tools`, { tools: ["rm"] })).status).toBe(400);
      expect((await call("DELETE", `/agents/${id}`)).status).toBe(204);
      expect(store.listAgents()).toEqual([]);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      delete process.env.PORT;
    }
  });
});
