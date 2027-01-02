import { useState } from 'react'

export default function BackupView() {
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const download = async () => {
    if (!window.confirm('Télécharger une copie de toutes les données ? Elle peut contenir des informations sensibles.')) return
    setBusy(true); setMessage('')
    try {
      const response = await fetch('/api/backup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      if (!response.ok) throw new Error('Sauvegarde impossible.')
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      try { link.href = url; link.download = 'agentflow-sauvegarde.sqlite'; link.click() }
      finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000) }
      setMessage('Sauvegarde téléchargée. Conserve-la dans un endroit protégé.')
    } catch (error) { setMessage(`⚠ ${error instanceof Error ? error.message : 'Sauvegarde impossible.'}`) }
    finally { setBusy(false) }
  }
  return <section className="missions">
    <h3>Sauvegarde et restauration</h3>
    <p>La sauvegarde contient tous les workspaces et leurs données SQLite, potentiellement sensibles. Elle n’est pas chiffrée. Les livrables et documents externes ainsi que les clés stockées dans le coffre système ne sont pas inclus.</p>
    <button type="button" disabled={busy} onClick={() => void download()}>{busy ? 'Sauvegarde…' : 'Télécharger la sauvegarde'}</button>
    {message && <p role="status">{message}</p>}
    <details><summary>Restaurer une sauvegarde</summary>
      <p>La restauration crée une nouvelle base sans écraser la base actuelle. Les missions actives sont mises en pause, les planifications et surveillances désactivées. Vérifie les actions déjà réalisées avant toute reprise.</p>
      <p>Depuis le dossier du projet en mode développeur, après compilation, utilise PowerShell en remplaçant les chemins par les tiens :</p>
      <pre>node scripts/restore-backup.mjs "C:\chemin\sauvegarde.sqlite" "C:\chemin\restauree.sqlite"</pre>
      <p>Arrête ensuite AgentFlow et démarre-le avec la nouvelle base :</p>
      <pre>$env:DB_PATH = 'C:\chemin\restauree.sqlite'{"\n"}npm start</pre>
      <p>La restauration guidée de l’application installée n’est pas encore disponible. Sauvegarde séparément les documents, livrables et clés ; utilise uniquement une sauvegarde de confiance.</p>
    </details>
  </section>
}
