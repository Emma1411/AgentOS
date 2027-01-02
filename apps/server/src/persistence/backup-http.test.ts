import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { createMonitoringServer } from '../server.js'
import { SqliteRunStore } from './run-store.js'
import { CURRENT_SCHEMA_VERSION } from './schema.js'

const restoreScript = resolve(process.cwd(), '../../scripts/restore-backup.mjs')

function makeBackup(path: string, version = CURRENT_SCHEMA_VERSION): DatabaseSync {
  const db = new DatabaseSync(path, { enableForeignKeyConstraints: false })
  db.exec(`PRAGMA user_version = ${version};
    CREATE TABLE settings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE watches (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE missions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE parents (id INTEGER PRIMARY KEY);
    CREATE TABLE children (parent_id INTEGER REFERENCES parents(id));`)
  return db
}

function restore(source: string, target: string) {
  return spawnSync(process.execPath, [restoreScript, source, target], { encoding: 'utf8' })
}

function expectNoTemporaryFiles(directory: string) {
  expect(readdirSync(directory).filter((name) => name.startsWith('.agentflow-restore-'))).toEqual([])
}

describe('sauvegarde et restauration', () => {
  it('exporte un instantané cohérent et restaure sans écraser avec automatisations en pause', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'backup-test-'))
    const store = new SqliteRunStore()
    const server = createMonitoringServer(undefined, { store })
    store.connection.prepare('INSERT INTO workspaces (id, name) VALUES (?, ?)').run('w', 'Mon espace')
    store.connection.prepare('INSERT INTO missions (id, workspace_id, data) VALUES (?, ?, ?)').run('m', 'w', JSON.stringify({ status: 'running', tasks: [{ status: 'running', sideEffect: 'write' }] }))
    store.connection.prepare('INSERT INTO settings (id, data) VALUES (?, ?)').run('schedule:s', JSON.stringify({ enabled: true }))
    store.connection.prepare('INSERT INTO watches (id, workspace_id, data) VALUES (?, ?, ?)').run('v', 'w', JSON.stringify({ enabled: true }))
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      expect((await fetch(`${base}/api/backup`)).status).toBe(415)
      const response = await fetch(`${base}/api/backup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      const source = join(directory, 'saved.sqlite')
      const target = join(directory, 'restored.sqlite')
      writeFileSync(source, Buffer.from(await response.arrayBuffer()))
      const script = resolve(process.cwd(), '../../scripts/restore-backup.mjs')
      expect(readFileSync(script, 'utf8')).toContain(`const CURRENT_SCHEMA_VERSION = ${CURRENT_SCHEMA_VERSION}`)
      const result = spawnSync(process.execPath, [script, source, target], { encoding: 'utf8' })
      expect(result.status, result.stderr).toBe(0)
      const db = new DatabaseSync(target, { readOnly: true })
      try {
        expect(db.prepare('SELECT name FROM workspaces WHERE id = ?').get('w')).toMatchObject({ name: 'Mon espace' })
        expect(JSON.parse(String(db.prepare('SELECT data FROM missions WHERE id = ?').get('m')!.data))).toMatchObject({ status: 'paused', tasks: [{ status: 'pending', sideEffect: 'write' }] })
        expect(JSON.parse(String(db.prepare('SELECT data FROM settings WHERE id = ?').get('schedule:s')!.data))).toMatchObject({ enabled: false })
        expect(JSON.parse(String(db.prepare('SELECT data FROM watches WHERE id = ?').get('v')!.data))).toMatchObject({ enabled: false })
      } finally { db.close() }
      const original = readFileSync(target)
      const retry = spawnSync(process.execPath, [script, source, target], { encoding: 'utf8' })
      expect(retry.status).not.toBe(0)
      expect(readFileSync(target)).toEqual(original)
    } finally {
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
      store.close(); rmSync(directory, { recursive: true, force: true })
    }
  })

  it('refuse une destination existante, même vide ou identique à la source', () => {
    const directory = mkdtempSync(join(tmpdir(), 'restore-existing-'))
    try {
      const source = join(directory, 'source.sqlite')
      makeBackup(source).close()
      const originalSource = readFileSync(source)
      const target = join(directory, 'existing.sqlite')
      writeFileSync(target, '')
      const result = restore(source, target)
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('destination existe déjà')
      expect(readFileSync(target)).toEqual(Buffer.alloc(0))
      expect(restore(source, source).status).not.toBe(0)
      expect(readFileSync(source)).toEqual(originalSource)
      expectNoTemporaryFiles(directory)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it.skipIf(process.platform === 'win32')('ne suit pas un lien symbolique pendant la publication', () => {
    const directory = mkdtempSync(join(tmpdir(), 'restore-symlink-'))
    try {
      const source = join(directory, 'source.sqlite')
      const target = join(directory, 'target.sqlite')
      const missing = join(directory, 'missing.sqlite')
      makeBackup(source).close()
      symlinkSync(missing, target)
      expect(restore(source, target).status).not.toBe(0)
      expect(existsSync(missing)).toBe(false)
      expectNoTemporaryFiles(directory)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it('préserve une destination créée juste avant la publication', () => {
    const directory = mkdtempSync(join(tmpdir(), 'restore-interleaving-'))
    try {
      const source = join(directory, 'source.sqlite')
      const target = join(directory, 'target.sqlite')
      makeBackup(source).close()
      // Simule un autre processus au moment précis du lien, sans crochet dans le script.
      const preload = `import fs from 'node:fs';
        import { syncBuiltinESMExports } from 'node:module';
        const link = fs.linkSync;
        fs.linkSync = (source, target) => { fs.writeFileSync(target, 'concurrent', { flag: 'wx' }); return link(source, target); };
        syncBuiltinESMExports();`
      const result = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, restoreScript, source, target], { encoding: 'utf8' })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('destination existe déjà')
      expect(readFileSync(target, 'utf8')).toBe('concurrent')
      expectNoTemporaryFiles(directory)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })

  it.each(['missing', 'corrupt', 'version', 'foreign-key', 'invalid-json'])(
    'refuse la sauvegarde %s et nettoie sans publier de destination', (kind) => {
      const directory = mkdtempSync(join(tmpdir(), 'restore-invalid-'))
      try {
        const source = join(directory, 'source.sqlite')
        const target = join(directory, 'target.sqlite')
        if (kind === 'corrupt') writeFileSync(source, 'pas une base SQLite')
        else if (kind !== 'missing') {
          const db = makeBackup(source, kind === 'version' ? CURRENT_SCHEMA_VERSION + 1 : CURRENT_SCHEMA_VERSION)
          if (kind === 'foreign-key') db.exec('INSERT INTO children VALUES (123)')
          if (kind === 'invalid-json') db.prepare('INSERT INTO settings VALUES (?, ?)').run('schedule:broken', '{')
          db.close()
        }
        const before = existsSync(source) ? readFileSync(source) : undefined
        const result = restore(source, target)
        expect(result.status, result.stderr).not.toBe(0)
        if (kind === 'version') expect(result.stderr).toContain('Version de base incompatible')
        if (kind === 'foreign-key') expect(result.stderr).toContain('Références invalides')
        expect(existsSync(target)).toBe(false)
        if (before) expect(readFileSync(source)).toEqual(before)
        else expect(existsSync(source)).toBe(false)
        expectNoTemporaryFiles(directory)
      } finally { rmSync(directory, { recursive: true, force: true }) }
    },
  )

  it('inclut les données validées présentes seulement dans le WAL de la source', () => {
    const directory = mkdtempSync(join(tmpdir(), 'restore-wal-'))
    const source = join(directory, 'source.sqlite')
    const target = join(directory, 'target.sqlite')
    const db = makeBackup(source)
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0')
      db.prepare('INSERT INTO settings VALUES (?, ?)').run('schedule:wal', JSON.stringify({ enabled: true }))
      expect(existsSync(`${source}-wal`)).toBe(true)
      const result = restore(source, target)
      expect(result.status, result.stderr).toBe(0)
      const restored = new DatabaseSync(target, { readOnly: true })
      try {
        expect(JSON.parse(String(restored.prepare('SELECT data FROM settings WHERE id = ?').get('schedule:wal')!.data))).toEqual({ enabled: false })
        expect(JSON.parse(String(db.prepare('SELECT data FROM settings WHERE id = ?').get('schedule:wal')!.data))).toEqual({ enabled: true })
      } finally { restored.close() }
      expectNoTemporaryFiles(directory)
    } finally { db.close(); rmSync(directory, { recursive: true, force: true }) }
  })

  it('ne publie qu’une base lorsque deux restaurations ciblent simultanément le même chemin', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'restore-race-'))
    try {
      const source = join(directory, 'source.sqlite')
      const target = join(directory, 'target.sqlite')
      const db = makeBackup(source)
      db.prepare('INSERT INTO settings VALUES (?, ?)').run('schedule:s', JSON.stringify({ enabled: true }))
      db.close()
      const start = () => new Promise<number | null>((done, reject) => {
        const child = spawn(process.execPath, [restoreScript, source, target], { stdio: 'ignore' })
        child.once('error', reject)
        child.once('exit', done)
      })
      const statuses = await Promise.all([start(), start()])
      expect(statuses.filter((status) => status === 0)).toHaveLength(1)
      expect(statuses.filter((status) => status !== 0)).toHaveLength(1)
      const restored = new DatabaseSync(target, { readOnly: true })
      try {
        expect(restored.prepare('PRAGMA integrity_check').get()).toMatchObject({ integrity_check: 'ok' })
        expect(JSON.parse(String(restored.prepare('SELECT data FROM settings WHERE id = ?').get('schedule:s')!.data))).toEqual({ enabled: false })
      } finally { restored.close() }
      expectNoTemporaryFiles(directory)
    } finally { rmSync(directory, { recursive: true, force: true }) }
  })
})
