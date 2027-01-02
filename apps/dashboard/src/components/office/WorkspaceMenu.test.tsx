import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WorkspaceMenu from './WorkspaceMenu'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('WorkspaceMenu', () => {
  it('renomme, duplique, archive et restaure le workspace', async () => {
    const fetchMock = vi.fn(async (path: string) => ({ ok: true, json: async () => ({ id: path.endsWith('duplicate') ? 'copie' : 'w1' }) }))
    const select = vi.fn()
    const refresh = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    render(<WorkspaceMenu id="w1" name="Source" onSelect={select} onRefresh={refresh} />)
    fireEvent.click(screen.getByLabelText('Actions du workspace'))
    fireEvent.change(screen.getByLabelText('Renommer'), { target: { value: 'Renommé' } })
    fireEvent.blur(screen.getByLabelText('Renommer'))
    expect(await screen.findByText('✓ Renommé.')).toBeInTheDocument()
    expect(refresh).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Dupliquer' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Dupliquer' }))
    await waitFor(() => expect(select).toHaveBeenCalledWith('copie'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Archiver' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Archiver' }))
    expect(await screen.findByText(/« Source » archivé/)).toBeInTheDocument()
    expect(select).toHaveBeenCalledWith('')
    fireEvent.click(screen.getByRole('button', { name: 'Annuler' }))
    await waitFor(() => expect(select).toHaveBeenLastCalledWith('w1'))
    expect(screen.queryByText(/« Source » archivé/)).not.toBeInTheDocument()
  })

  it('crée un workspace même sans sélection et affiche les erreurs', async () => {
    const select = vi.fn()
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ id: 'nouveau' }) }).mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Impossible' }) })
    vi.stubGlobal('fetch', fetchMock)
    render(<WorkspaceMenu id="" name="" onSelect={select} onRefresh={() => {}} />)
    fireEvent.click(screen.getByLabelText('Actions du workspace'))
    fireEvent.click(screen.getByRole('button', { name: 'Nouveau' }))
    await waitFor(() => expect(select).toHaveBeenCalledWith('nouveau'))
    fireEvent.click(screen.getByRole('button', { name: 'Nouveau' }))
    expect(await screen.findByText('⚠ Impossible')).toBeInTheDocument()
  })
})