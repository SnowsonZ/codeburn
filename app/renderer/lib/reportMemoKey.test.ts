import { describe, expect, it } from 'vitest'

import { deviceAccountScopeKey, reportMemoKey } from './reportMemoKey'

describe('reportMemoKey', () => {
  const fixedNow = new Date('2026-07-15T10:00:00Z')

  it('rolls Today at the local calendar boundary', () => {
    const before = new Date(2026, 7, 28, 23, 59, 59)
    const after = new Date(2026, 7, 29, 0, 0, 1)
    expect(reportMemoKey('sessions', 'today', 'all', null, '', before))
      .not.toBe(reportMemoKey('sessions', 'today', 'all', null, '', after))
  })

  it('keeps historical horizons stable across a new day', () => {
    const before = new Date(2026, 7, 28, 23, 59, 59)
    const after = new Date(2026, 7, 29, 0, 0, 1)
    expect(reportMemoKey('sessions', 'week', 'all', null, '', before))
      .toBe(reportMemoKey('sessions', 'week', 'all', null, '', after))
  })

  it('rolls Month at the local month boundary', () => {
    const august = new Date(2026, 7, 31, 23, 59, 59)
    const september = new Date(2026, 8, 1, 0, 0, 1)
    expect(reportMemoKey('plans', 'month', 'all', null, '', august))
      .not.toBe(reportMemoKey('plans', 'month', 'all', null, '', september))
  })

  it('preserves legacy key format when deviceAccountScope is omitted or empty', () => {
    const legacy = reportMemoKey('sessions', 'week', 'claude', null, '', fixedNow)
    const empty = reportMemoKey('sessions', 'week', 'claude', null, '', fixedNow, {})
    const emptyArrays = reportMemoKey('sessions', 'week', 'claude', null, '', fixedNow, { devices: [], accounts: [] })
    expect(legacy).toBe('sessions|week|claude|-||')
    expect(empty).toBe(legacy)
    expect(emptyArrays).toBe(legacy)
  })

  it('encodes devices and accounts deterministically so switching scope never collides', () => {
    const k1 = reportMemoKey('sessions', 'week', 'all', null, '', fixedNow, { devices: ['mbp', 'home'] })
    const k2 = reportMemoKey('sessions', 'week', 'all', null, '', fixedNow, { devices: ['home', 'mbp'] })
    const k3 = reportMemoKey('sessions', 'week', 'all', null, '', fixedNow, { devices: ['mbp'] })
    const k4 = reportMemoKey('sessions', 'week', 'all', null, '', fixedNow, { devices: ['mbp'], accounts: ['acc-work'] })

    expect(k1).toBe(k2)
    expect(k1).not.toBe(k3)
    expect(k3).not.toBe(k4)
    expect(deviceAccountScopeKey({ devices: ['home', 'mbp'], accounts: ['a1'] })).toBe('d=home,mbp;a=a1')
  })
})
