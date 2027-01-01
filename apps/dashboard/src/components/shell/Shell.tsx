import { useEffect, useState } from 'react'
import App from '../../App'
import DiscussionsView from '../discussions/DiscussionsView'
import EmmaView from '../emma/EmmaView'
import LibraryView from '../library/LibraryView'
import MissionsView from '../missions/MissionsView'
import OfficeView from '../office/OfficeView'
import SettingsView from '../settings/SettingsView'
import './shell.css'

const PAGES = { accueil: ['Tableau de bord', App], emma: ['Emma', EmmaView], equipe: ['Équipe', OfficeView], missions: ['Missions', MissionsView], bibliotheque: ['Bibliothèque', LibraryView], discussions: ['Discussions', DiscussionsView], reglages: ['Réglages', SettingsView] } as const
type Page = keyof typeof PAGES
const fromHash = (): Page => { const name = location.hash.slice(1); return Object.hasOwn(PAGES, name) ? name as Page : 'accueil' }

export default function Shell() {
  const [page, setPage] = useState(fromHash)
  useEffect(() => {
    const change = () => setPage(fromHash())
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  const Current = PAGES[page][1]
  return (
    <div className="shell">
      <nav aria-label="Navigation principale">
        <strong>AgentFlow</strong>
        {Object.entries(PAGES).map(([id, [label]]) => <a key={id} href={`#${id}`} aria-current={id === page ? 'page' : undefined}>{label}</a>)}
      </nav>
      <div className="shell-page"><Current /></div>
    </div>
  )
}