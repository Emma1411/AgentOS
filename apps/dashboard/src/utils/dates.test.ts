import { describe, expect, it } from 'vitest'
import { inLocalDateRange } from './dates'

describe('filtre de dates locales', () => {
  it('inclut le jour entier et exclut le lendemain et les dates manquantes', () => {
    expect(inLocalDateRange(new Date(2027, 0, 1, 23, 59).toISOString(), '2027-01-01', '2027-01-01')).toBe(true)
    expect(inLocalDateRange(new Date(2027, 0, 2).toISOString(), '2027-01-01', '2027-01-01')).toBe(false)
    expect(inLocalDateRange(undefined, '2027-01-01', '')).toBe(false)
    expect(inLocalDateRange(undefined, '', '')).toBe(true)
    expect(inLocalDateRange('invalide', '2027-01-01', '')).toBe(false)
    expect(inLocalDateRange(new Date(2026, 11, 31).toISOString(), '2027-01-01', '')).toBe(false)
    expect(inLocalDateRange(new Date(2027, 0, 1).toISOString(), '', '2027-01-01')).toBe(true)
  })
})
