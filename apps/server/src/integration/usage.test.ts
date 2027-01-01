import { describe, expect, it, vi } from "vitest";
import {
  Agent,
  MonitoringRuntime,
  type AgentModelProvider,
  type MonitoringRuntimeEvent,
} from "@agentflow/agents";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteRunStore } from "../persistence/run-store.js";
import { createMonitoringServer } from "../server.js";

describe("persisted usage observations", () => {
  it("distinguishes missing, invalid and zero usage and does not double-count terminal events", () => {
    const store = new SqliteRunStore();
    try {
      const event = (
        type: MonitoringRuntimeEvent["type"],
        usage?: MonitoringRuntimeEvent["tokenUsage"],
      ): MonitoringRuntimeEvent => ({
        id: crypto.randomUUID(),
        runId: "run",
        agentId: "agent",
        type,
        timestamp: new Date().toISOString(),
        tokenUsage: usage,
      });
      store.appendEvent(event("model.requested"));
      store.appendEvent(event("model.retry"));
      store.appendEvent(
        event("model.completed", { input: 5, output: 3, total: 8 }),
      );
      store.appendEvent(event("model.completed"));
      store.appendEvent(
        event("model.completed", { input: 0, output: 0, total: 0 }),
      );
      store.appendEvent(
        event("model.completed", { input: -1, output: 1, total: 0 }),
      );
      store.appendEvent(
        event("model.completed", {
          input: 1,
          output: 1,
        } as MonitoringRuntimeEvent["tokenUsage"]),
      );
      store.appendEvent(
        event("run.completed", { input: 100, output: 100, total: 200 }),
      );
      expect(store.getObservedUsage("run")).toEqual({
        runId: "run",
        source: "persisted-model-events",
        reportedTokens: { input: 5, output: 3, total: 8 },
        reportedResponses: 2,
        completedResponsesWithoutUsableUsage: 3,
        observedModelRequests: 1,
        observedRetries: 1,
        completeness: "unknown",
      });
      expect(store.getObservedUsage("missing")).toMatchObject({
        reportedTokens: null,
        reportedResponses: 0,
        completeness: "unknown",
      });
      store.appendEvent({
        ...event("model.completed", { input: 0, output: 0, total: 0 }),
        runId: "zero",
      });
      expect(store.getObservedUsage("zero")).toMatchObject({
        reportedTokens: { input: 0, output: 0, total: 0 },
        reportedResponses: 1,
      });
    } finally {
      store.close();
    }
  });

  it("persists reported usage and unknown responses for a real tool loop across server restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "agent-ia-usage-"));
    const path = join(dir, "runs.db");
    const tool = vi.fn(() => "result");
    const agent = new Agent({
      functions: [
        {
          name: "work",
          func: tool,
          descriptor: { name: "work", description: "work", parameters: {} },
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
                  id: "tool-1",
                  type: "function",
                  function: { name: "work", arguments: "{}" },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      } as never)
      .mockResolvedValueOnce({
        choices: [{ message: { role: "assistant", content: "done" } }],
      } as never);
    const provider: AgentModelProvider = { name: "fake", complete };
    let store = new SqliteRunStore(path);
    store.replaceToolPolicies("agent", [
      { toolName: "work", decision: "allow" },
    ]);
    let runtime = new MonitoringRuntime(provider);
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
      const response = await fetch(`${base}/api/runs`, {
        method: "POST",
        body: JSON.stringify({ agentId: "agent", prompt: "hello" }),
      });
      const { runId } = (await response.json()) as { runId: string };
      await vi.waitFor(async () =>
        expect(
          await (await fetch(`${base}/api/runs/${runId}`)).json(),
        ).toMatchObject({ status: "completed" }),
      );
      const expected = {
        runId,
        source: "persisted-model-events",
        reportedTokens: { input: 7, output: 3, total: 10 },
        reportedResponses: 1,
        completedResponsesWithoutUsableUsage: 1,
        observedModelRequests: 2,
        observedRetries: 0,
        completeness: "unknown",
      };
      expect(
        await (await fetch(`${base}/api/runs/${runId}/usage`)).json(),
      ).toEqual(expected);
      expect(tool).toHaveBeenCalledOnce();
      await close();
      store = new SqliteRunStore(path);
      runtime = new MonitoringRuntime(provider);
      server = createMonitoringServer(runtime, { store });
      base = await start();
      expect(
        await (await fetch(`${base}/api/runs/${runId}/usage`)).json(),
      ).toEqual(expected);
      expect(
        (await fetch(`${base}/api/runs/${crypto.randomUUID()}/usage`)).status,
      ).toBe(404);
      vi.spyOn(store, "getObservedUsage").mockImplementation(() => {
        throw new Error("confidential detail");
      });
      const failed = await fetch(`${base}/api/runs/${runId}/usage`);
      expect(failed.status).toBe(503);
      expect(await failed.text()).not.toContain("confidential detail");
    } finally {
      if (server.listening) await close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns unknown usage when an attempted request fails without a provider response", async () => {
    const store = new SqliteRunStore();
    const runtime = new MonitoringRuntime({
      name: "fake",
      complete: vi.fn().mockRejectedValue(new Error("failure")),
    });
    runtime.registerAgent("agent", new Agent());
    const server = createMonitoringServer(runtime, { store });
    try {
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const { runId } = (await (
        await fetch(`${base}/api/runs`, {
          method: "POST",
          body: JSON.stringify({ agentId: "agent", prompt: "hello" }),
        })
      ).json()) as { runId: string };
      await vi.waitFor(async () =>
        expect(
          await (await fetch(`${base}/api/runs/${runId}`)).json(),
        ).toMatchObject({ status: "failed" }),
      );
      expect(
        await (await fetch(`${base}/api/runs/${runId}/usage`)).json(),
      ).toEqual({
        runId,
        source: "persisted-model-events",
        reportedTokens: null,
        reportedResponses: 0,
        completedResponsesWithoutUsableUsage: 0,
        observedModelRequests: 1,
        observedRetries: 0,
        completeness: "unknown",
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      store.close();
    }
  });

  it("does not combine observed tokens from separate run branches", () => {
    const store = new SqliteRunStore();
    try {
      for (const [runId, input] of [
        ["original", 11],
        ["recovery", 2],
      ] as const) {
        store.appendEvent({
          id: crypto.randomUUID(),
          runId,
          agentId: "agent",
          type: "model.completed",
          timestamp: new Date().toISOString(),
          tokenUsage: { input, output: 1, total: input + 1 },
        });
      }
      expect(store.getObservedUsage("original").reportedTokens).toEqual({
        input: 11,
        output: 1,
        total: 12,
      });
      expect(store.getObservedUsage("recovery").reportedTokens).toEqual({
        input: 2,
        output: 1,
        total: 3,
      });
    } finally {
      store.close();
    }
  });
});
