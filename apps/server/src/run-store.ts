import { DatabaseSync } from 'node:sqlite'
import type { BudgetLimit, MonitoringRuntimeEvent } from '@agent-ia/agents'

export interface StoredRun {
  runId: string
  status: 'running' | 'paused' | 'completed' | 'failed' | 'stopped'
  output?: string
  error?: string
  limit?: BudgetLimit
}

/** Local, single-process storage. Outputs and event data are stored unencrypted. */
export class SqliteRunStore {
  private readonly db: DatabaseSync

  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT UNIQUE, run_id TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_run ON events (run_id);
    `)
  }

  saveRun(run: StoredRun): void {
    this.db.prepare('INSERT OR REPLACE INTO runs (id, data) VALUES (?, ?)').run(run.runId, JSON.stringify(run))
  }

  getRun(runId: string): StoredRun | undefined {
    const row = this.db.prepare('SELECT data FROM runs WHERE id = ?').get(runId)
    return row ? JSON.parse(String(row.data)) as StoredRun : undefined
  }

  appendEvent(event: MonitoringRuntimeEvent): void {
    this.db.prepare('INSERT OR IGNORE INTO events (id, run_id, data) VALUES (?, ?, ?)')
      .run(event.id, event.runId, JSON.stringify(event))
  }

  /** Events are returned newest first, as in the in-memory store. */
  listEvents(runId: string | undefined, limit: number): MonitoringRuntimeEvent[] {
    const rows = runId === undefined
      ? this.db.prepare('SELECT data FROM events ORDER BY seq DESC LIMIT ?').all(limit)
      : this.db.prepare('SELECT data FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT ?').all(runId, limit)
    return rows.map((row) => JSON.parse(String(row.data)) as MonitoringRuntimeEvent)
  }

  markInterrupted(): void {
    this.db.exec('BEGIN')
    try {
      for (const row of this.db.prepare('SELECT data FROM runs').all()) {
        const run = JSON.parse(String(row.data)) as StoredRun
        if (run.status === 'running' || run.status === 'paused') {
          this.saveRun({ ...run, status: 'failed', error: 'Exécution interrompue par un redémarrage.' })
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  close(): void {
    this.db.close()
  }
}