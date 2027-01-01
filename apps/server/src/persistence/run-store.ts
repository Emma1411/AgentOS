import { DatabaseSync } from "node:sqlite";
import type {
  AgentMemoryStore,
  AgentRunCheckpoint,
  BudgetLimit,
  MonitoringRuntimeEvent,
} from "@agentflow/agents";
import { backupBeforeMigration } from "./backup.js";
import { CURRENT_SCHEMA_VERSION, migrateSchema } from "./schema.js";

const MAX_MEMORY_VALUE_BYTES = 12_000;

export function validMemoryIdentifier(value: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(value);
}

function assertMemoryIdentifier(scope: string, key: string): void {
  if (!validMemoryIdentifier(scope) || !validMemoryIdentifier(key))
    throw new Error("Invalid memory identifier");
}

export function serializeMemoryValue(value: unknown): string {
  const serialized = JSON.stringify(value, (_key, item: unknown) => {
    if (
      item === undefined ||
      typeof item === "function" ||
      typeof item === "symbol" ||
      typeof item === "bigint" ||
      (typeof item === "number" && !Number.isFinite(item))
    )
      throw new Error("Memory value must be JSON");
    return item;
  });
  if (
    serialized === undefined ||
    Buffer.byteLength(serialized, "utf8") > MAX_MEMORY_VALUE_BYTES
  ) {
    throw new Error("Memory value is invalid or too large");
  }
  return serialized;
}

export interface StoredRun {
  runId: string;
  status:
    | "running"
    | "waiting_approval"
    | "paused"
    | "completed"
    | "failed"
    | "stopped";
  output?: string;
  error?: string;
  limit?: BudgetLimit;
}

export type ToolDecision = "allow" | "approval_required" | "deny";
export type ApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "cancelled"
  | "executing"
  | "completed"
  | "indeterminate";

export interface ToolPolicy {
  agentId: string;
  toolName: string;
  decision: ToolDecision;
  updatedAt: string;
}

export interface StoredApprovalRequest {
  id: string;
  runId: string;
  agentId: string;
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  continuation: Record<string, unknown>;
  status: ApprovalStatus;
  createdAt: string;
  expiresAt: string;
  decidedAt?: string;
}

export interface AuditEntry {
  id: string;
  actor: string;
  action: string;
  subject: string;
  outcome: string;
  createdAt: string;
  details: Record<string, unknown>;
}

export interface StoredAgent {
  id: string;
  name: string;
  instructions: string;
  model: string;
  provider?: string;
  avatar?: string | number;
  tools?: string[];
}

export interface StoredProviderSettings {
  provider: string;
  model: string;
}

export interface StoredTranscript {
  runId: string;
  messages: unknown[];
  complete: boolean;
  source: "transcript";
}

export interface ObservedUsage {
  runId: string;
  source: "persisted-model-events";
  reportedTokens: { input: number; output: number; total: number } | null;
  reportedResponses: number;
  completedResponsesWithoutUsableUsage: number;
  observedModelRequests: number;
  observedRetries: number;
  completeness: "unknown";
}

/** Local, single-process storage. Outputs and event data are stored unencrypted. */
export class SqliteRunStore implements AgentMemoryStore {
  private readonly db: DatabaseSync;

  constructor(path = ":memory:") {
    backupBeforeMigration(path, CURRENT_SCHEMA_VERSION);
    this.db = new DatabaseSync(path);
    try {
      migrateSchema(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Connexion partagée avec les autres services SQLite. */
  get connection(): DatabaseSync {
    return this.db;
  }

  saveRun(run: StoredRun): void {
    this.db
      .prepare(
        "INSERT INTO runs (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
      )
      .run(run.runId, JSON.stringify(run));
  }

  getRun(runId: string): StoredRun | undefined {
    const row = this.db
      .prepare("SELECT data FROM runs WHERE id = ?")
      .get(runId);
    return row ? (JSON.parse(String(row.data)) as StoredRun) : undefined;
  }

  saveCompletedRun(run: StoredRun, messages: unknown[]): void {
    if (run.status !== "completed")
      throw new Error("Transcript requires a completed run");
    const data = this.serializeTranscript(run.runId, messages, true);
    this.db.exec("BEGIN");
    try {
      this.writeTranscript(run.runId, data);
      this.saveRun(run);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getTranscript(runId: string): StoredTranscript | undefined {
    const row = this.db
      .prepare("SELECT data FROM run_transcripts WHERE run_id = ?")
      .get(runId);
    if (!row) return undefined;
    const transcript = JSON.parse(String(row.data)) as {
      runId: string;
      messages: unknown[];
      complete?: unknown;
    };
    return {
      runId: transcript.runId,
      messages: transcript.messages,
      complete: transcript.complete !== false,
      source: "transcript",
    };
  }

  getToolPolicies(agentId: string): ToolPolicy[] {
    return this.db
      .prepare(
        "SELECT agent_id, tool_name, decision, updated_at FROM tool_policies WHERE agent_id = ? ORDER BY tool_name",
      )
      .all(agentId)
      .map((row) => ({
        agentId: String(row.agent_id),
        toolName: String(row.tool_name),
        decision: row.decision as ToolDecision,
        updatedAt: String(row.updated_at),
      }));
  }

  replaceToolPolicies(
    agentId: string,
    policies: Array<{ toolName: string; decision: ToolDecision }>,
    updatedAt = new Date().toISOString(),
  ): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare("DELETE FROM tool_policies WHERE agent_id = ?")
        .run(agentId);
      const insert = this.db.prepare(
        "INSERT INTO tool_policies (agent_id, tool_name, decision, updated_at) VALUES (?, ?, ?, ?)",
      );
      for (const policy of policies)
        insert.run(agentId, policy.toolName, policy.decision, updatedAt);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getToolDecision(agentId: string, toolName: string): ToolDecision | undefined {
    const row = this.db
      .prepare(
        "SELECT decision FROM tool_policies WHERE agent_id = ? AND tool_name = ?",
      )
      .get(agentId, toolName);
    return row?.decision as ToolDecision | undefined;
  }

  createApprovalRequest(request: StoredApprovalRequest): void {
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO approval_requests
        (id, run_id, agent_id, tool_call_id, tool_name, arguments, continuation, status, created_at, expires_at, decided_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          request.id,
          request.runId,
          request.agentId,
          request.toolCallId,
          request.toolName,
          JSON.stringify(request.arguments),
          JSON.stringify(request.continuation),
          request.status,
          request.createdAt,
          request.expiresAt,
          request.decidedAt ?? null,
        );
      const run = this.getRun(request.runId);
      if (run) this.saveRun({ ...run, status: "waiting_approval" });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getApprovalRequest(id: string): StoredApprovalRequest | undefined {
    const row = this.db
      .prepare("SELECT * FROM approval_requests WHERE id = ?")
      .get(id);
    return row ? parseApprovalRow(row) : undefined;
  }

  getApprovalForToolCall(
    runId: string,
    toolCallId: string,
  ): StoredApprovalRequest | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM approval_requests WHERE run_id = ? AND tool_call_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(runId, toolCallId);
    return row ? parseApprovalRow(row) : undefined;
  }

  listApprovalRequests(status?: ApprovalStatus): StoredApprovalRequest[] {
    const rows =
      status === undefined
        ? this.db
            .prepare("SELECT * FROM approval_requests ORDER BY created_at DESC")
            .all()
        : this.db
            .prepare(
              "SELECT * FROM approval_requests WHERE status = ? ORDER BY created_at DESC",
            )
            .all(status);
    return rows.map(parseApprovalRow);
  }

  transitionApproval(
    id: string,
    from: ApprovalStatus,
    to: ApprovalStatus,
    decidedAt = new Date().toISOString(),
  ): boolean {
    const result = this.db
      .prepare(
        "UPDATE approval_requests SET status = ?, decided_at = ? WHERE id = ? AND status = ?",
      )
      .run(to, decidedAt, id, from);
    return Number(result.changes) === 1;
  }

  expirePendingApprovals(now = new Date()): StoredApprovalRequest[] {
    const timestamp = now.toISOString();
    const expired = this.db
      .prepare(
        "SELECT * FROM approval_requests WHERE status = 'pending' AND expires_at <= ?",
      )
      .all(timestamp)
      .map(parseApprovalRow);
    if (expired.length) {
      this.db
        .prepare(
          "UPDATE approval_requests SET status = 'expired', decided_at = ? WHERE status = 'pending' AND expires_at <= ?",
        )
        .run(timestamp, timestamp);
    }
    return expired;
  }

  markExecutingApprovalsIndeterminate(
    now = new Date(),
  ): StoredApprovalRequest[] {
    const timestamp = now.toISOString();
    const interrupted = this.db
      .prepare(
        "SELECT * FROM approval_requests WHERE status IN ('approved', 'executing')",
      )
      .all()
      .map(parseApprovalRow);
    if (interrupted.length) {
      this.db
        .prepare(
          "UPDATE approval_requests SET status = 'indeterminate', decided_at = ? WHERE status IN ('approved', 'executing')",
        )
        .run(timestamp);
    }
    return interrupted.map((request) => ({
      ...request,
      status: "indeterminate",
      decidedAt: timestamp,
    }));
  }

  appendAuditEntry(entry: AuditEntry): void {
    this.db
      .prepare(
        "INSERT INTO audit_entries (id, actor, action, subject, outcome, created_at, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        entry.id,
        entry.actor,
        entry.action,
        entry.subject,
        entry.outcome,
        entry.createdAt,
        JSON.stringify(entry.details),
      );
  }

  listAuditEntries(limit = 100): AuditEntry[] {
    return this.db
      .prepare(
        "SELECT * FROM audit_entries ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(limit)
      .map((row) => ({
        id: String(row.id),
        actor: String(row.actor),
        action: String(row.action),
        subject: String(row.subject),
        outcome: String(row.outcome),
        createdAt: String(row.created_at),
        details: JSON.parse(String(row.details)) as Record<string, unknown>,
      }));
  }

  savePartialTranscript(runId: string, messages: unknown[]): void {
    this.writeTranscript(
      runId,
      this.serializeTranscript(runId, messages, false),
    );
  }

  saveRunWithPartialTranscript(run: StoredRun, messages: unknown[]): void {
    const data = this.serializeTranscript(run.runId, messages, false);
    this.db.exec("BEGIN");
    try {
      this.saveRun(run);
      this.writeTranscript(run.runId, data);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Stable creation order; changing a run's status does not move it to another page. */
  listRuns(limit: number, before?: string): StoredRun[] {
    const rows =
      before === undefined
        ? this.db
            .prepare("SELECT data FROM runs ORDER BY rowid DESC LIMIT ?")
            .all(limit)
        : this.db
            .prepare(
              "SELECT data FROM runs WHERE rowid < (SELECT rowid FROM runs WHERE id = ?) ORDER BY rowid DESC LIMIT ?",
            )
            .all(before, limit);
    return rows.map((row) => JSON.parse(String(row.data)) as StoredRun);
  }

  saveAgent(agent: StoredAgent): void {
    this.db
      .prepare("INSERT INTO agents (id, data) VALUES (?, ?)")
      .run(agent.id, JSON.stringify(agent));
  }

  updateAgent(agent: StoredAgent): void {
    this.db
      .prepare("UPDATE agents SET data = ? WHERE id = ?")
      .run(JSON.stringify(agent), agent.id);
  }

  updateAgentInstructions(id: string, instructions: string): void {
    this.db
      .prepare(
        "UPDATE agents SET data = json_set(data, '$.instructions', ?) WHERE id = ?",
      )
      .run(instructions, id);
  }

  listAgents(): StoredAgent[] {
    return this.db
      .prepare("SELECT data FROM agents")
      .all()
      .map((row) => JSON.parse(String(row.data)) as StoredAgent);
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    this.db
      .prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)")
      .run("model-provider", JSON.stringify(settings));
  }

  getProviderSettings(): StoredProviderSettings | undefined {
    const row = this.db
      .prepare("SELECT data FROM settings WHERE id = ?")
      .get("model-provider");
    return row
      ? (JSON.parse(String(row.data)) as StoredProviderSettings)
      : undefined;
  }

  async get(scope: string, key: string): Promise<unknown> {
    assertMemoryIdentifier(scope, key);
    const row = this.db
      .prepare("SELECT value FROM memory_items WHERE scope = ? AND key = ?")
      .get(scope, key);
    return row ? (JSON.parse(String(row.value)) as unknown) : undefined;
  }

  async set(scope: string, key: string, value: unknown): Promise<void> {
    assertMemoryIdentifier(scope, key);
    const serialized = serializeMemoryValue(value);
    this.db
      .prepare(
        "INSERT INTO memory_items (scope, key, value) VALUES (?, ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value",
      )
      .run(scope, key, serialized);
  }

  async delete(scope: string, key: string): Promise<void> {
    assertMemoryIdentifier(scope, key);
    this.db
      .prepare("DELETE FROM memory_items WHERE scope = ? AND key = ?")
      .run(scope, key);
  }

  saveCheckpoint(runId: string, checkpoint: AgentRunCheckpoint): void {
    const eventSequence = Number(
      this.db
        .prepare(
          "SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE run_id = ?",
        )
        .get(runId)?.seq ?? 0,
    );
    this.db
      .prepare(
        "INSERT OR REPLACE INTO checkpoints (run_id, data) VALUES (?, ?)",
      )
      .run(
        runId,
        JSON.stringify({ ...checkpoint, eventSequence, recoverySafe: true }),
      );
  }

  markCheckpointUnsafe(runId: string): void {
    const row = this.db
      .prepare("SELECT data FROM checkpoints WHERE run_id = ?")
      .get(runId);
    if (!row) return;
    const checkpoint = JSON.parse(String(row.data)) as AgentRunCheckpoint;
    this.db
      .prepare("UPDATE checkpoints SET data = ? WHERE run_id = ?")
      .run(JSON.stringify({ ...checkpoint, recoverySafe: false }), runId);
  }

  getCheckpoint(runId: string): AgentRunCheckpoint | undefined {
    const row = this.db
      .prepare("SELECT data FROM checkpoints WHERE run_id = ?")
      .get(runId);
    return row
      ? (JSON.parse(String(row.data)) as AgentRunCheckpoint)
      : undefined;
  }

  hasUnsafeActivityAfterCheckpoint(
    runId: string,
    eventSequence: number,
  ): boolean {
    const rows = this.db
      .prepare(
        "SELECT data FROM events WHERE run_id = ? AND seq > ? ORDER BY seq",
      )
      .iterate(runId, eventSequence);
    for (const row of rows) {
      const event = JSON.parse(String(row.data)) as MonitoringRuntimeEvent;
      if (
        ![
          "run.failed",
          "run.stopped",
          "run.cancelled",
          "run.paused",
          "run.resumed",
        ].includes(event.type)
      )
        return true;
    }
    return false;
  }

  saveRecoveryRun(run: StoredRun, checkpoint: AgentRunCheckpoint): void {
    this.db.exec("BEGIN");
    try {
      this.saveRun(run);
      this.saveCheckpoint(run.runId, checkpoint);
      this.savePartialTranscript(run.runId, checkpoint.messages);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private serializeTranscript(
    runId: string,
    messages: unknown[],
    complete: boolean,
  ): string {
    const data = JSON.stringify({ runId, messages, complete });
    if (Buffer.byteLength(data, "utf8") > 2_000_000)
      throw new Error("Transcript too large");
    return data;
  }

  private writeTranscript(runId: string, data: string): void {
    this.db
      .prepare(
        "INSERT INTO run_transcripts (run_id, data) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET data = excluded.data",
      )
      .run(runId, data);
  }

  appendEvent(event: MonitoringRuntimeEvent): void {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO events (id, run_id, data) VALUES (?, ?, ?)",
      )
      .run(event.id, event.runId, JSON.stringify(event));
  }

  /** Observations only: events can be missing and failed requests can incur unreported usage. */
  getObservedUsage(runId: string): ObservedUsage {
    const usage: ObservedUsage = {
      runId,
      source: "persisted-model-events",
      reportedTokens: null,
      reportedResponses: 0,
      completedResponsesWithoutUsableUsage: 0,
      observedModelRequests: 0,
      observedRetries: 0,
      completeness: "unknown",
    };
    const rows = this.db
      .prepare("SELECT data FROM events WHERE run_id = ? ORDER BY seq")
      .iterate(runId);
    for (const row of rows) {
      const event = JSON.parse(String(row.data)) as MonitoringRuntimeEvent;
      if (event.type === "model.requested") usage.observedModelRequests += 1;
      else if (event.type === "model.retry") usage.observedRetries += 1;
      else if (event.type === "model.completed") {
        const tokens = event.tokenUsage;
        if (
          !tokens ||
          ![tokens.input, tokens.output, tokens.total].every(
            (value) => Number.isSafeInteger(value) && value >= 0,
          )
        ) {
          usage.completedResponsesWithoutUsableUsage += 1;
          continue;
        }
        const previous = usage.reportedTokens ?? {
          input: 0,
          output: 0,
          total: 0,
        };
        const next = {
          input: previous.input + tokens.input,
          output: previous.output + tokens.output,
          total: previous.total + tokens.total,
        };
        if (![next.input, next.output, next.total].every(Number.isSafeInteger))
          throw new Error("Usage total exceeds safe integer range");
        usage.reportedTokens = next;
        usage.reportedResponses += 1;
      }
    }
    return usage;
  }

  /** Events are returned newest first, as in the in-memory store. */
  listEvents(
    runId: string | undefined,
    limit: number,
  ): MonitoringRuntimeEvent[] {
    const rows =
      runId === undefined
        ? this.db
            .prepare("SELECT data FROM events ORDER BY seq DESC LIMIT ?")
            .all(limit)
        : this.db
            .prepare(
              "SELECT data FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT ?",
            )
            .all(runId, limit);
    return rows.map(
      (row) => JSON.parse(String(row.data)) as MonitoringRuntimeEvent,
    );
  }

  markInterrupted(): void {
    this.db.exec("BEGIN");
    try {
      for (const row of this.db.prepare("SELECT data FROM runs").all()) {
        const run = JSON.parse(String(row.data)) as StoredRun;
        if (
          run.status === "running" ||
          run.status === "paused" ||
          run.status === "waiting_approval"
        ) {
          this.saveRun({
            ...run,
            status: "failed",
            error: "Exécution interrompue par un redémarrage.",
          });
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

function parseApprovalRow(row: Record<string, unknown>): StoredApprovalRequest {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    agentId: String(row.agent_id),
    toolCallId: String(row.tool_call_id),
    toolName: String(row.tool_name),
    arguments: JSON.parse(String(row.arguments)) as Record<string, unknown>,
    continuation: JSON.parse(String(row.continuation)) as Record<
      string,
      unknown
    >,
    status: row.status as ApprovalStatus,
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    ...(typeof row.decided_at === "string"
      ? { decidedAt: row.decided_at }
      : {}),
  };
}
