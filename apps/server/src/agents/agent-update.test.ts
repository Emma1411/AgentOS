import { afterEach, describe, expect, it } from "vitest";
import { createMonitoringServer, listenOnLoopback } from "../server.js";
import { SqliteRunStore } from "../persistence/run-store.js";

let close: (() => Promise<unknown>) | undefined;
afterEach(async () => { await close?.(); delete process.env.PORT; });

describe("modification d'agent et liste des conversations", () => {
  it("modifie un agent, persiste le changement et liste les conversations", async () => {
    const store = new SqliteRunStore();
    const server = createMonitoringServer(undefined, { store });
    close = () => new Promise((resolve) => server.close(resolve));
    process.env.PORT = "0";
    const { port } = await listenOnLoopback(server);
    const call = async (method: string, path: string, body?: object) => {
      const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
        method,
        ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: await response.json() };
    };

    const { body: agent } = await call("POST", "/agents", { name: "A", instructions: "base" });
    expect(await call("GET", `/agents/${agent.id}`)).toMatchObject({ status: 200, body: { id: agent.id, name: "A", instructions: "base", model: expect.any(String) } });
    expect((await call("GET", "/agents/introuvable")).status).toBe(404);
    const updated = await call("PATCH", `/agents/${agent.id}`, { name: "B", instructions: "nouveau" });
    expect(updated).toMatchObject({ status: 200, body: { name: "B", instructions: "nouveau" } });
    expect(store.listAgents()[0]).toMatchObject({ name: "B", instructions: "nouveau" });
    expect((await call("PATCH", `/agents/${agent.id}`, { permissions: [] })).status).toBe(400);

    const { body: workspace } = await call("POST", "/workspaces", { name: "W" });
    await call("PUT", `/workspaces/${workspace.id}/agents/${agent.id}`, { role: "chef" });
    await call("POST", "/conversations", { workspaceId: workspace.id, coordinatorId: agent.id });
    const list = await call("GET", `/conversations?workspaceId=${workspace.id}`);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).toMatchObject({ title: "Nouvelle conversation", messageCount: 0 });
    expect((await call("GET", "/conversations?workspaceId=autre")).body).toEqual([]);
  });
});
