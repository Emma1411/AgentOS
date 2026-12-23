import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import App from './App'

describe('dashboard shell', () => {
  it('shows the monitoring overview and an explicit disconnected state', () => {
    render(<App />)

    expect(screen.getByRole('heading', { name: 'Vue d’ensemble' })).toBeTruthy()
    expect(screen.getByRole('heading', { name: 'Activité récente' })).toBeTruthy()
    expect(screen.getAllByText('Données non connectées')).toHaveLength(2)
  })
})
