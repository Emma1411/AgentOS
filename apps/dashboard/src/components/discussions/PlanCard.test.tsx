import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import PlanCard, { type PlanProposal } from './PlanCard'

const agents = [{ id: 'a', name: 'Alice' }, { id: 'b', name: 'Bob' }]
const proposal: PlanProposal = {
  id: 'p', objective: 'Tester', status: 'pending',
  tasks: [
    { key: 't1', agentId: 'a', description: 'Première', dependsOn: [] },
    { key: 't2', agentId: 'b', description: 'Seconde', dependsOn: ['t1'] },
  ],
}
const response = (ok = true) => ({ ok, json: async () => ok ? {} : { error: 'Plan invalide' } }) as Response
function deferred() {
  let resolve!: (value: Response) => void
  const promise = new Promise<Response>((done) => { resolve = done })
  return { promise, resolve }
}
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('PlanCard', () => {
  it('sérialise les sauvegardes, ignore les snapshots anciens et attend avant de lancer', async () => {
    const first = deferred()
    const second = deferred()
    const fetchMock = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockResolvedValue(response())
    vi.stubGlobal('fetch', fetchMock)
    const { rerender } = render(<PlanCard proposal={proposal} agents={agents} busy={false} />)
    fireEvent.change(screen.getByLabelText('Description de la tâche 1'), { target: { value: 'Version 1' } })
    fireEvent.change(screen.getByLabelText('Description de la tâche 1'), { target: { value: 'Version 2' } })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    rerender(<PlanCard proposal={{ ...proposal, tasks: [...proposal.tasks] }} agents={agents} busy={false} />)
    expect(screen.getByLabelText('Description de la tâche 1')).toHaveValue('Version 2')
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await act(async () => first.resolve(response()))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).tasks[0].description).toBe('Version 2')
    expect(fetchMock.mock.calls[1][0]).toBe('/api/proposals/p')
    await act(async () => second.resolve(response()))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(fetchMock.mock.calls[2][0]).toBe('/api/proposals/p/approve')
    expect(await screen.findByText('✓ Approuvé')).toBeInTheDocument()
    rerender(<PlanCard proposal={{ ...proposal, tasks: [...proposal.tasks] }} agents={agents} busy={false} />)
    expect(screen.getByLabelText('Description de la tâche 1')).toHaveValue('Version 2')
  })

  it('reprend la synchronisation après confirmation du snapshot sauvegardé', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response()))
    const { rerender } = render(<PlanCard proposal={proposal} agents={agents} busy={false} />)
    fireEvent.change(screen.getByLabelText('Description de la tâche 1'), { target: { value: 'Modifiée' } })
    await waitFor(() => expect(screen.queryByText('Enregistrement…')).not.toBeInTheDocument())
    const confirmed = [{ ...proposal.tasks[0], description: 'Modifiée' }, proposal.tasks[1]]
    rerender(<PlanCard proposal={{ ...proposal, tasks: confirmed }} agents={agents} busy={false} />)
    const changed = [{ ...confirmed[0], description: 'Autre modification' }, confirmed[1]]
    rerender(<PlanCard proposal={{ ...proposal, tasks: changed }} agents={agents} busy={false} />)
    expect(screen.getByLabelText('Description de la tâche 1')).toHaveValue('Autre modification')
  })

  it('ne lance pas après un échec et permet de réessayer', async () => {
    const first = deferred()
    const fetchMock = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(response())
    vi.stubGlobal('fetch', fetchMock)
    render(<PlanCard proposal={proposal} agents={agents} busy={false} />)
    fireEvent.change(screen.getByLabelText('Description de la tâche 1'), { target: { value: 'Modifiée' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    await act(async () => first.resolve(response(false)))
    expect(await screen.findByRole('alert')).toHaveTextContent('Plan invalide')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Lancer' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(fetchMock.mock.calls[2][0]).toBe('/api/proposals/p/approve')
  })

  it('retire les dépendances, ajoute une tâche et permet le refus', async () => {
    const fetchMock = vi.fn().mockResolvedValue(response())
    vi.stubGlobal('fetch', fetchMock)
    render(<PlanCard proposal={proposal} agents={agents} busy={false} />)
    fireEvent.click(screen.getByRole('button', { name: 'Retirer la tâche 1' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).tasks).toEqual([{ key: 't2', agentId: 'b', description: 'Seconde', dependsOn: [] }])
    fireEvent.click(screen.getByRole('button', { name: 'Ajouter une tâche' }))
    await waitFor(() => expect(screen.getByDisplayValue('Nouvelle tâche')).toBeInTheDocument())
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2))
    fireEvent.change(screen.getByLabelText('Agent de la tâche 2'), { target: { value: 'b' } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3))
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).tasks[1].agentId).toBe('b')
    fireEvent.click(screen.getByRole('button', { name: 'Refuser' }))
    await waitFor(() => expect(fetchMock.mock.calls.at(-1)?.[0]).toBe('/api/proposals/p/reject'))
    expect(await screen.findByText('Refusé')).toBeInTheDocument()
  })
})