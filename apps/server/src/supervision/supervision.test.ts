import { afterEach, describe, expect, it } from "vitest";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer, listenOnLoopback } from "../server.js";
import { SupervisionService } from "./supervision.js";

let store: SqliteRunStore | undefined;
let close: () => Promise<unknown> = async () => {};
afterEach(async () => {
  await close();
  close = async () => {};
  store?.close();
  store = undefined;
  delete process.env.PORT;
});

function setup() {
  store = new SqliteRunStore();
  const opened = store;
  const add = (runId: string, type: "run.started" | "run.completed" = "run.started") =>
    opened.appendEvent({ id: crypto.randomUUID(), runId, agentId: "a", type, timestamp: new Date().toISOString() });
  return { opened, add, service: new SupervisionService(opened) };
}

/** Lit le flux jusqu'à obtenir le nombre d'identifiants voulu. */
async function ids(url: string, count: number, headers: Record<string, string>, during: () => void) {
  const controller = new AbortController();
  const response = await fetch(url, { headers, signal: controller.signal });
  const reader = response.body!.getReader();
  let text = "";
  during();
  const found = () => [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
  while (found().length < count) text += new TextDecoder().decode((await reader.read()).value);
  controller.abort();
  return found();
}

describe("supervision", () => {
  it("pagine tout l'historique sans trou ni doublon", () => {
    const { add, service } = setup();
    for (let i = 0; i < 5; i += 1) add(i % 2 ? "b" : "a");
    const first = service.events(0, {}, 2);
    const rest = service.events(first.cursor, {}, 10);
    expect([...first.events, ...rest.events].map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect([first.hasMore, rest.hasMore]).toEqual([true, false]);
    expect(service.events(0, { runId: "b" }).events).toHaveLength(2);
  });

  it("rattrape les événements manqués après une reconnexion, puis suit le direct", async () => {
    const { opened, add } = setup();
    const server = createMonitoringServer(undefined, { store: opened });
    close = () => new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections();
    });
    process.env.PORT = "0";
    const { port } = await listenOnLoopback(server);
    for (let i = 0; i < 3; i += 1) add("a");
    const url = `http://127.0.0.1:${port}/api/supervision/stream`;
    expect(await ids(url, 3, { "last-event-id": "1" }, () => add("a", "run.completed"))).toEqual([2, 3, 4]);
  });

  it("relie une reprise à son exécution d'origine", () => {
    const { opened, service } = setup();
    opened.saveRun({ runId: "origine", status: "failed" });
    opened.saveRun({ runId: "reprise", status: "completed" });
    service.linkRecovery("reprise", "origine");
    expect(service.run("reprise")).toMatchObject({ recoveredFrom: "origine", transcript: "none" });
    expect(service.run("origine").recoveries).toEqual(["reprise"]);
    expect(() => service.run("inconnue")).toThrow("introuvable");
    expect(service.overview()).toMatchObject({ pendingApprovals: 0, cursor: 0 });
  });
});