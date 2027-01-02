import { useEffect, useState } from 'react'
import HomeView from '../home/HomeView'
import SettingsView from '../settings/SettingsView'
import SettingsExtras from '../settings/SettingsExtras'
import TeamsView from '../teams/TeamsView'
import Notifications from './Notifications'
import BackupView from '../settings/BackupView'
import '../missions/missions.css'
import './shell.css'

function SettingsPage() {
  const [revision, setRevision] = useState(0)
  const changed = () => setRevision((value) => value + 1)
  return <><SettingsView refreshVersion={revision} onSaved={changed} /><SettingsExtras refreshVersion={revision} onChanged={changed} /><BackupView /></>
}

const PAGES = { accueil: ['Accueil', HomeView], equipes: ['Équipes', TeamsView], reglages: ['Réglages', SettingsPage] } as const
type Page = keyof typeof PAGES
// les anciens liens restent valables
const ALIASES: Record<string, Page> = { emma: 'equipes', equipe: 'equipes' }
const fromHash = (): Page => {
  const name = location.hash.slice(1)
  return Object.hasOwn(PAGES, name) ? name as Page : Object.hasOwn(ALIASES, name) ? ALIASES[name]! : 'accueil'
}

export default function Shell() {
  const [hash, setHash] = useState(location.hash)
  useEffect(() => {
    const change = () => setHash(location.hash)
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  const page = fromHash()
  const Current = PAGES[page][1]
  return (
    <div className="shell">
      <nav aria-label="Navigation principale">
        <strong>AgentFlow</strong>
        {Object.entries(PAGES).map(([id, [label]]) => <a key={id} href={`#${id}`} aria-current={id === page ? 'page' : undefined}>{label}</a>)}
        <Notifications />
      </nav>
      {/* la clé rouvre Emma quand on suit un lien #emma */}
      <div className="shell-page"><Current key={hash === '#emma' ? 'emma' : page} /></div>
    </div>
  )
}