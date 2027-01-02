// Restauration non destructive : crée une NOUVELLE base, ne remplace jamais l'originale.
import { DatabaseSync } from 'node:sqlite'
import { closeSync, existsSync, openSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
// Maintenu synchronisé avec apps/server/src/persistence/schema.ts (vérifié par test).
const CURRENT_SCHEMA_VERSION = 11

const [sourceArg, targetArg] = process.argv.slice(2)
if (!sourceArg || !targetArg || process.argv.length !== 4) {
  console.error('Usage : node scripts/restore-backup.mjs <sauvegarde.sqlite> <nouvelle-base.sqlite>')
  process.exitCode = 1
} else {
  const source = resolve(sourceArg)
  const target = resolve(targetArg)
  let made = false
  try {
    if (!existsSync(source)) throw new Error('Sauvegarde introuvable.')
    if (existsSync(target)) throw new Error('La destination existe déjà : aucune base ne sera écrasée.')
    const db = new DatabaseSync(source, { readOnly: true })
    try {
      if (Number(db.prepare('PRAGMA user_version').get().user_version) !== CURRENT_SCHEMA_VERSION) throw new Error('Version de base incompatible avec cette version du programme.')
      if (db.prepare('PRAGMA integrity_check').all().some((row) => row.integrity_check !== 'ok')) throw new Error('Contrôle d’intégrité SQLite échoué.')
      if (db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Références invalides dans la sauvegarde.')
      closeSync(openSync(target, 'wx', 0o600))
      made = true
      db.prepare('VACUUM INTO ?').run(target)
    } finally { db.close() }
    const restored = new DatabaseSync(target)
    try {
      restored.exec('BEGIN IMMEDIATE')
      try {
        const settings = restored.prepare("SELECT id, data FROM settings WHERE id LIKE 'schedule:%'").all()
        const updateSetting = restored.prepare('UPDATE settings SET data = ? WHERE id = ?')
        for (const row of settings) {
          const schedule = JSON.parse(String(row.data))
          schedule.enabled = false
          updateSetting.run(JSON.stringify(schedule), row.id)
        }
        const updateWatch = restored.prepare('UPDATE watches SET data = ? WHERE id = ?')
        for (const row of restored.prepare('SELECT id, data FROM watches').all()) {
          const watch = JSON.parse(String(row.data))
          watch.enabled = false
          updateWatch.run(JSON.stringify(watch), row.id)
        }
        const updateMission = restored.prepare('UPDATE missions SET data = ? WHERE id = ?')
        for (const row of restored.prepare('SELECT id, data FROM missions').all()) {
          const mission = JSON.parse(String(row.data))
          if (!['running', 'queued'].includes(mission.status)) continue
          mission.status = 'paused'
          mission.pauseRequested = false
          for (const task of mission.tasks) if (task.status === 'running') task.status = 'pending'
          mission.error = 'Mise en pause lors de la restauration : vérifiez les actions avant la reprise.'
          updateMission.run(JSON.stringify(mission), row.id)
        }
        restored.exec('COMMIT')
      } catch (error) { restored.exec('ROLLBACK'); throw error }
    } finally { restored.close() }
    console.log(`Base restaurée : ${target}`)
    console.log('Les planifications et surveillances sont désactivées ; les missions en cours ou en attente sont mises en pause.')
    console.log('Les fichiers externes et clés du coffre ne sont pas inclus. Vérifiez les effets déjà exécutés avant toute reprise.')
  } catch (error) {
    if (made) rmSync(target, { force: true })
    console.error(`Restauration impossible : ${error instanceof Error ? error.message : 'erreur inconnue'}`)
    process.exitCode = 1
  }
}
