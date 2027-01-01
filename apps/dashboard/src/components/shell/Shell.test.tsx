import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Shell from './Shell'

vi.mock('../emma/EmmaView', () => ({ default: () => <h1>Emma fictive</h1> }))
vi.mock('../discussions/DiscussionsView', () => ({ default: () => <h1>Discussions fictives</h1> }))
vi.mock('../library/LibraryView', () => ({ default: () => <h1>Bibliothèque fictive</h1> }))
vi.mock('../missions/MissionsView', () => ({ default: () => <h1>Missions fictives</h1> }))
vi.mock('../office/OfficeView', () => ({ default: () => <h1>Bureau fictif</h1> }))
vi.mock('../settings/SettingsView', () => ({ default: () => <h1>Réglages fictifs</h1> }))

afterEach(() => { cleanup(); history.replaceState(null, '', '/') })

describe('navigation', () => {
  it('affiche le nouvel accueil par défaut et ses raccourcis', () => {
    render(<Shell />)
    expect(screen.getByRole('heading', { name: 'Tableau de bord' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Tableau de bord' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: /Créer une équipe avec Emma/ })).toHaveAttribute('href', '#emma')
    expect(screen.getByRole('link', { name: /Voir le bureau/ })).toHaveAttribute('href', '#equipe')
    expect(screen.getByRole('link', { name: /Configurer un modèle/ })).toHaveAttribute('href', '#reglages')
  })

  it('initialise la page à partir du fragment et réagit aux changements', () => {
    history.replaceState(null, '', '#emma')
    render(<Shell />)
    expect(screen.getByRole('heading', { name: 'Emma fictive' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Emma' })).toHaveAttribute('aria-current', 'page')
    act(() => { history.replaceState(null, '', '#equipe'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByRole('heading', { name: 'Bureau fictif' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Équipe' })).toHaveAttribute('aria-current', 'page')
    act(() => { history.replaceState(null, '', '#missions'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByRole('heading', { name: 'Missions fictives' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Missions' })).toHaveAttribute('aria-current', 'page')
    act(() => { history.replaceState(null, '', '#bibliotheque'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByRole('heading', { name: 'Bibliothèque fictive' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Bibliothèque' })).toHaveAttribute('aria-current', 'page')
    act(() => { history.replaceState(null, '', '#discussions'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByRole('heading', { name: 'Discussions fictives' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Discussions' })).toHaveAttribute('aria-current', 'page')
    act(() => { history.replaceState(null, '', '#inconnu'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByRole('heading', { name: 'Tableau de bord' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Tableau de bord' })).toHaveAttribute('aria-current', 'page')
  })
})