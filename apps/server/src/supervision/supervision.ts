import type { IncomingMessage, ServerResponse } from "node:http";
import type { MonitoringRuntimeEvent } from "@agentflow/agents";
import { MissionError, type Mission } from "../missions/missions.js";
import type { SqliteRunStore } from "../persistence/run-store.js";

const PAGE = 500;
const UUID = /^[\w-]{1,80}$/;

export interface Filter {
  runId?: string;
  missionId?: string;
}
export interface Entry {
  seq: number;
  event: MonitoringRuntimeEvent;
}

function safe(event: MonitoringRuntimeEvent): MonitoringRuntimeEvent {
  if (event.type !== "run.failed") return event;
  const copy = { ...event };
  delete copy.metadata;
  return copy;
}

export class SupervisionService {
  constructor(private readonly store: SqliteRunStore) {}

  private mission(id: string): Mission | undefined {
    const row = this.store.connection
      .prepare("SELECT data FROM missions WHERE id = ?")
      .get(id);
    return row ? (JSON.parse(String(row.data)) as Mission) : undefined;
  }

  private runsOf(mission: Mission): string[] {
    return [
      ...new Set([
        ...(mission.runIds ?? []),
        ...mission.tasks.flatMap((t) => t.runIds),
      ]),
    ];
  }

  /** Événements après un curseur, du plus ancien au plus récent. « seq » sert de curseur. */
  events(
    after: number,
    filter: Filter = {},
    limit = PAGE,
  ): { events: Entry[]; cursor: number; hasMore: boolean } {
    let runIds: string[] | undefined;
    if (filter.missionId) {
      const mission = this.mission(filter.missionId);
      if (!mission) throw new MissionError(404, "Mission introuvable.");
      runIds = this.runsOf(mission);
    }
    if (filter.runId)
      runIds = runIds
        ? runIds.filter((id) => id === filter.runId)
        : [filter.runId];
    const where = runIds
      ? `AND run_id IN (SELECT value FROM json_each(?))`
      : "";
    const rows = this.store.connection
      .prepare(
        `SELECT seq, data FROM events WHERE seq > ? ${where} ORDER BY seq LIMIT ?`,
      )
      .all(
        ...(runIds
          ? [after, JSON.stringify(runIds), limit + 1]
          : [after, limit + 1]),
      );
    const events = rows.slice(0, limit).map((row) => ({
      seq: Number(row.seq),
      event: safe(JSON.parse(String(row.data)) as MonitoringRuntimeEvent),
    }));
    return {
      events,
      cursor: events.at(-1)?.seq ?? after,
      hasMore: rows.length > limit,
    };
  }

  linkRecovery(runId: string, originalId: string): void {
    this.store.connection
      .prepare("INSERT OR REPLACE INTO settings (id, data) VALUES (?, ?)")
      .run(`lineage:${runId}`, JSON.stringify(originalId));
  }

  /** Un run, ses reprises et sa mission. Les reprises antérieures à cette fonction ne sont pas connues. */
  run(runId: string) {
    const run = this.store.getRun(runId);
    const row = this.store.connection
      .prepare("SELECT data FROM settings WHERE id = ?")
      .get(`lineage:${runId}`);
    const parentId = row ? (JSON.parse(String(row.data)) as string) : undefined;
    const childIds = this.store.connection
      .prepare("SELECT id FROM settings WHERE id LIKE 'lineage:%' AND data = ?")
      .all(JSON.stringify(runId))
      .map((child) => String(child.id).slice("lineage:".length));
    const missionRow = this.store.connection
      .prepare("SELECT data FROM missions")
      .all()
      .map((m) => JSON.parse(String(m.data)) as Mission)
      .find((m) => this.runsOf(m).includes(runId));
    if (!run && !missionRow)
      throw new MissionError(404, "Exécution introuvable.");
    const transcript = this.store.getTranscript(runId);
    return {
      run: run ?? null,
      recoveredFrom: parentId ?? null,
      recoveries: childIds,
      missionId: missionRow?.id ?? null,
      /** none : aucun texte conservé ; partial : interrompu avant la fin. */
      transcript: !transcript
        ? "none"
        : transcript.complete
          ? "complete"
          : "partial",
    };
  }

  overview() {
    const db = this.store.connection;
    const all = (sql: string) => db.prepare(sql).all();
    const json = <T>(sql: string) =>
      all(sql).map((row) => JSON.parse(String(row.data)) as T);
    const missions = json<Mission>("SELECT data FROM missions");
    const schedules = json<{
      workspaceId: string;
      enabled: boolean;
      nextRunAt?: string;
    }>("SELECT data FROM settings WHERE id LIKE 'schedule:%'");
    const workspaces = all(
      "SELECT id, name FROM workspaces ORDER BY name, id",
    ).map((workspace) => {
      const id = String(workspace.id);
      const own = missions.filter((m) => m.workspaceId === id);
      const count = (sql: string) => Number(db.prepare(sql).get(id)?.n ?? 0);
      return {
        id,
        name: String(workspace.name),
        agents: count(
          "SELECT count(*) AS n FROM agent_profiles WHERE workspace_id = ?",
        ),
        alerts: count(
          "SELECT count(*) AS n FROM alerts WHERE workspace_id = ?",
        ),
        missions: own.reduce<Record<string, number>>(
          (sum, m) => ({ ...sum, [m.status]: (sum[m.status] ?? 0) + 1 }),
          {},
        ),
        nextScheduledAt:
          schedules
            .filter((s) => s.workspaceId === id && s.enabled && s.nextRunAt)
            .map((s) => s.nextRunAt!)
            .sort()[0] ?? null,
      };
    });
    return {
      workspaces,
      pendingApprovals: Number(
        db
          .prepare(
            "SELECT count(*) AS n FROM approval_requests WHERE status = 'pending'",
          )
          .get()?.n ?? 0,
      ),
      cursor: Number(
        db.prepare("SELECT coalesce(max(seq), 0) AS n FROM events").get()?.n ??
          0,
      ),
    };
  }
}

const cursorOf = (value: unknown): number => {
  const number = value === null || value === undefined ? 0 : Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw new MissionError(400, "Curseur invalide.");
  return number;
};

/** La base est la seule source : aucun trou entre le rattrapage et le direct. */
function stream(
  response: ServerResponse,
  service: SupervisionService,
  start: number,
  filter: Filter,
): void {
  let cursor = start;
  service.events(cursor, filter, 1); // valide le filtre avant d'ouvrir le flux
  response.setHeader("content-type", "text/event-stream; charset=utf-8");
  response.setHeader("x-accel-buffering", "no");
  response.writeHead(200);
  response.write(": connected\n\n");
  const send = () => {
    if (response.writableNeedDrain) return;
    const page = service.events(cursor, filter);
    for (const { seq, event } of page.events) {
      response.write(
        `id: ${seq}\nevent: runtime\ndata: ${JSON.stringify(event)}\n\n`,
      );
    }
    cursor = page.cursor;
  };
  const stop = () => {
    clearInterval(timer);
    clearInterval(heartbeat);
  };
  const timer = setInterval(() => {
    try {
      send();
    } catch {
      stop();
      response.end();
    }
  }, 500);
  const heartbeat = setInterval(
    () => response.write(": keep-alive\n\n"),
    20_000,
  );
  response.on("close", stop);
  send();
}

export interface SupervisionHttp {
  send(response: ServerResponse, status: number, body: unknown): void;
}

/** Retourne false si la route ne concerne pas la supervision. */
export async function handleSupervision(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  service: SupervisionService,
  http: SupervisionHttp,
): Promise<boolean> {
  const match = url.pathname.match(
    /^\/api\/supervision\/(?:(overview|events|stream)|runs\/([\w-]+))$/,
  );
  if (!match || request.method !== "GET") return false;
  const [, view, runId] = match;
  try {
    const param = (name: string) => {
      const value = url.searchParams.get(name) ?? undefined;
      if (value !== undefined && !UUID.test(value))
        throw new MissionError(400, `Paramètre invalide : ${name}.`);
      return value;
    };
    if (runId) http.send(response, 200, service.run(runId));
    else if (view === "overview") http.send(response, 200, service.overview());
    else {
      const filter = { runId: param("runId"), missionId: param("missionId") };
      // Last-Event-ID est envoyé par le navigateur à la reconnexion
      const after = cursorOf(
        request.headers["last-event-id"] ?? url.searchParams.get("after"),
      );
      if (view === "stream") stream(response, service, after, filter);
      else {
        const limit = Number(url.searchParams.get("limit") ?? PAGE);
        if (!Number.isInteger(limit) || limit < 1 || limit > PAGE)
          throw new MissionError(400, "Limite invalide.");
        http.send(response, 200, service.events(after, filter, limit));
      }
    }
  } catch (error) {
    if (error instanceof MissionError)
      http.send(response, error.status, { error: error.message });
    else http.send(response, 503, { error: "Supervision indisponible." });
  }
  return true;
}
