import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import Shell from './Shell'

vi.mock('../../App', () => ({ default: () => <h1>Accueil fictif</h1> }))
vi.mock('../emma/EmmaView', () => ({ default: () => <h1>Emma fictive</h1> }))
vi.mock('../missions/MissionsView', () => ({ default: () => <h1>Missions fictives</h1> }))
vi.mock('../office/OfficeView', () => ({ default: () => <h1>Bureau fictif</h1> }))
vi.mock('../settings/SettingsView', () => ({ default: () => <h1>Réglages fictifs</h1> }))

afterEach(() => { cleanup(); history.replaceState(null, '', '/') })

describe('navigation', () => {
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
    act(() => { history.replaceState(null, '', '#inconnu'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
    expect(screen.getByRole('heading', { name: 'Accueil fictif' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Tableau de bord' })).toHaveAttribute('aria-current', 'page')
  })
})