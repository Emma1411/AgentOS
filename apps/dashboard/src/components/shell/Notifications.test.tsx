import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import Notifications from './Notifications'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })
it('affiche les demandes et les missions nécessitant une attention', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => ({ ok: true, json: async () => path === '/api/workspaces' ? [{ id: 'w', name: 'Équipe' }] : path === '/api/approvals' ? { approvals: [{ id: 'p' }] } : [{ id: 'm', objective: 'Recherche', status: 'failed' }] })))
  render(<Notifications />)
  fireEvent.click(await screen.findByRole('button', { name: 'Notifications (2)' }))
  expect(screen.getByText('Une action attend ton approbation.')).toBeInTheDocument()
  expect(screen.getByText(/Recherche.*échec/)).toBeInTheDocument()
})

it('présente les différents états des missions et ignore les missions actives', async () => {
  vi.stubGlobal('fetch', vi.fn(async (path: string) => ({ ok: true, json: async () => path === '/api/workspaces' ? [{ id: 'w', name: 'Équipe' }] : path === '/api/approvals' ? { approvals: [] } : [
    { id: 'm1', objective: 'Une', status: 'completed' }, { id: 'm2', objective: 'Deux', status: 'partial' },
    { id: 'm3', objective: 'Trois', status: 'paused' }, { id: 'm4', objective: 'Quatre', status: 'running' },
  ] })))
  render(<Notifications />)
  fireEvent.click(await screen.findByRole('button', { name: 'Notifications (3)' }))
  expect(screen.getByText(/Une.*terminée/)).toBeInTheDocument()
  expect(screen.getByText(/Deux.*partiellement terminée/)).toBeInTheDocument()
  expect(screen.getByText(/Trois.*pause/)).toBeInTheDocument()
  expect(screen.queryByText(/Quatre/)).not.toBeInTheDocument()
})

it('signale une erreur de chargement', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
  render(<Notifications />)
  fireEvent.click(screen.getByRole('button', { name: 'Notifications (0)' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('indisponibles')
})
