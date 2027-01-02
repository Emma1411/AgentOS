import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import TeamsView from './TeamsView'

vi.mock('../emma/EmmaView', () => ({ default: () => <h2>Emma fictive</h2> }))
vi.mock('../office/OfficeView', () => ({ default: () => <h2>Bureau fictif</h2> }))
afterEach(() => { cleanup(); history.replaceState(null, '', '/') })

describe('TeamsView', () => {
  it('ouvre et ferme Emma en conservant le bureau', () => {
    render(<TeamsView />)
    expect(screen.getByRole('heading', { name: 'Bureau fictif' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '+ Nouvelle équipe avec Emma' }))
    expect(screen.getByRole('heading', { name: 'Emma fictive' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Fermer Emma' })).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(screen.getByRole('button', { name: 'Fermer Emma' }))
    expect(screen.queryByRole('heading', { name: 'Emma fictive' })).not.toBeInTheDocument()
  })

  it('ouvre Emma directement depuis son lien', () => {
    history.replaceState(null, '', '#emma')
    render(<TeamsView />)
    expect(screen.getByRole('heading', { name: 'Emma fictive' })).toBeInTheDocument()
  })
})