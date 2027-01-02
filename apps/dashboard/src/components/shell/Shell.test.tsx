import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Shell from './Shell'

vi.mock('../home/HomeView', () => ({ default: () => <h1>Accueil fictif</h1> }))
vi.mock('../teams/TeamsView', () => ({ default: () => <h1>Équipes fictives</h1> }))
vi.mock('../settings/SettingsView', () => ({ default: () => <h1>Réglages fictifs</h1> }))
vi.mock('../settings/SettingsExtras', () => ({ default: () => null }))
vi.mock('./Notifications', () => ({ default: () => null }))

afterEach(() => { cleanup(); history.replaceState(null, '', '/') })

describe('navigation', () => {
  it('propose trois menus et suit le fragment', () => {
    render(<Shell />)
    expect(screen.getAllByRole('link')).toHaveLength(3)
    expect(screen.getByRole('heading', { name: 'Accueil fictif' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Accueil' })).toHaveAttribute('aria-current', 'page')
    const go = (hash: string) => act(() => { history.replaceState(null, '', hash); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    go('#emma')
    expect(screen.getByRole('heading', { name: 'Équipes fictives' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Équipes' })).toHaveAttribute('aria-current', 'page')
    go('#equipe')
    expect(screen.getByRole('link', { name: 'Équipes' })).toHaveAttribute('aria-current', 'page')
    go('#reglages')
    expect(screen.getByRole('heading', { name: 'Réglages fictifs' })).toBeInTheDocument()
    go('#toString')
    expect(screen.getByRole('heading', { name: 'Accueil fictif' })).toBeInTheDocument()
  })

  it('initialise la page à partir du fragment', () => {
    history.replaceState(null, '', '#emma')
    render(<Shell />)
    expect(screen.getByRole('heading', { name: 'Équipes fictives' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Équipes' })).toHaveAttribute('aria-current', 'page')
  })
})