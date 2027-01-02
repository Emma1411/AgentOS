import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Shell from './Shell'

vi.mock('../home/HomeView', () => ({ default: () => <h2>Accueil</h2> }))
vi.mock('../emma/EmmaView', () => ({ default: () => <h2>Emma</h2> }))
vi.mock('../office/OfficeView', () => ({ default: () => <h2>Bureau</h2> }))
vi.mock('../settings/SettingsView', () => ({ default: () => <h2>Réglages</h2> }))
vi.mock('../settings/SettingsExtras', () => ({ default: () => null }))
vi.mock('./Notifications', () => ({ default: () => null }))

afterEach(() => { cleanup(); history.replaceState(null, '', '/') })

it('rouvre Emma depuis son lien même si la page équipes est déjà affichée', () => {
  history.replaceState(null, '', '#equipes')
  render(<Shell />)
  expect(screen.queryByRole('heading', { name: 'Emma' })).not.toBeInTheDocument()
  act(() => { history.replaceState(null, '', '#emma'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
  expect(screen.getByRole('heading', { name: 'Emma' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Fermer Emma' }))
  expect(screen.queryByRole('heading', { name: 'Emma' })).not.toBeInTheDocument()
  act(() => { history.replaceState(null, '', '#equipe'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
  act(() => { history.replaceState(null, '', '#emma'); window.dispatchEvent(new HashChangeEvent('hashchange')) })
  expect(screen.getByRole('heading', { name: 'Emma' })).toBeInTheDocument()
})