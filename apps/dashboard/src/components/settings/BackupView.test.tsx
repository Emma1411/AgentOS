import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import BackupView from './BackupView'

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })
it('demande confirmation et télécharge la sauvegarde', async () => {
  vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true)
  const fetchMock = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['backup']) }))
  vi.stubGlobal('fetch', fetchMock)
  vi.stubGlobal('URL', { createObjectURL: vi.fn(() => 'blob:test'), revokeObjectURL: vi.fn() })
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
  render(<BackupView />)
  fireEvent.click(screen.getByRole('button', { name: 'Télécharger la sauvegarde' }))
  expect(fetchMock).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Télécharger la sauvegarde' }))
  await waitFor(() => expect(screen.getByText(/Sauvegarde téléchargée/)).toBeInTheDocument())
  expect(fetchMock).toHaveBeenCalledWith('/api/backup', expect.objectContaining({ method: 'POST' }))
})

it('affiche une erreur si le serveur refuse la sauvegarde', async () => {
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
  render(<BackupView />)
  fireEvent.click(screen.getByRole('button', { name: 'Télécharger la sauvegarde' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Sauvegarde impossible')
})
