// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { DevicePicker } from './DevicePicker'
import { AccountPicker } from './AccountPicker'

describe('DevicePicker', () => {
  const devices = [
    { id: 'macbook-pro', name: 'MacBook Pro', local: true, online: true },
    { id: 'home-mini', name: 'Home Mini', online: true },
    { id: 'old-air', name: 'MacBook Air', online: false, lastSyncAt: new Date(Date.now() - 30 * 60_000).toISOString() },
  ]

  it('renders All devices by default and toggles single/multi selection', () => {
    const onChange = vi.fn()
    const { rerender } = render(<DevicePicker devices={devices} selected={[]} onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    expect(screen.getByRole('option', { name: /MacBook Pro/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Home Mini/ })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: /MacBook Air/ })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('option', { name: /Home Mini/ }))
    expect(onChange).toHaveBeenLastCalledWith(['home-mini'])

    rerender(<DevicePicker devices={devices} selected={['home-mini']} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Devices' })).toHaveTextContent('Home Mini')

    fireEvent.click(screen.getByRole('option', { name: /MacBook Pro/ }))
    expect(onChange).toHaveBeenLastCalledWith(['home-mini', 'macbook-pro'])

    rerender(<DevicePicker devices={devices} selected={['home-mini', 'macbook-pro']} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Devices' })).toHaveTextContent('2 devices')

    fireEvent.click(screen.getByRole('option', { name: /All devices/ }))
    expect(onChange).toHaveBeenLastCalledWith([])
  })

  it('shows the device upload time even when the device is online', () => {
    const lastSyncAt = '2026-01-02T03:04:05Z'
    render(<DevicePicker devices={[{ id: 'remote', name: 'Remote', online: true, lastSyncAt }]} selected={[]} onChange={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    expect(screen.getByTitle(`Device last uploaded: ${new Date(lastSyncAt).toLocaleString()}`)).toBeInTheDocument()
  })

  it('hides cleanly when no devices are available', () => {
    const { container } = render(<DevicePicker devices={[]} selected={[]} onChange={() => {}} />)
    expect(container.firstChild).toBeNull()
  })
})

describe('AccountPicker', () => {
  const accounts = [
    { id: 'claude-work', provider: 'claude', label: 'Work Claude', plan: 'Max' },
    { id: 'claude-personal', provider: 'claude', label: 'Personal Claude' },
    { id: 'codex-main', provider: 'codex', label: 'Codex Main' },
  ]

  it('groups accounts by provider and supports multi-select', () => {
    const onChange = vi.fn()
    const { rerender } = render(<AccountPicker accounts={accounts} selected={[]} onChange={onChange} />)

    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }))
    expect(screen.getByText('Claude')).toBeInTheDocument()
    expect(screen.getByText('Codex')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('option', { name: /Work Claude/ }))
    expect(onChange).toHaveBeenLastCalledWith(['claude-work'])

    rerender(<AccountPicker accounts={accounts} selected={['claude-work']} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Accounts' })).toHaveTextContent('Work Claude')

    fireEvent.click(screen.getByRole('option', { name: /Codex Main/ }))
    expect(onChange).toHaveBeenLastCalledWith(['claude-work', 'codex-main'])

    rerender(<AccountPicker accounts={accounts} selected={['claude-work', 'codex-main']} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Accounts' })).toHaveTextContent('2 accounts')
  })

  it('shows the global unattributed filter outside provider groups', () => {
    const onChange = vi.fn()
    const choices = [...accounts, { id: 'unattributed', provider: 'codex', label: 'unattributed' }]
    const { rerender } = render(<AccountPicker accounts={choices} selected={[]} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }))
    const option = screen.getByRole('option', { name: 'Unattributed' })
    expect(option.closest('.pop-group')).toBeNull()
    fireEvent.click(option)
    expect(onChange).toHaveBeenLastCalledWith(['unattributed'])
    rerender(<AccountPicker accounts={choices} selected={['unattributed']} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Accounts' })).toHaveTextContent('Unattributed')
    expect(option).toHaveAttribute('aria-selected', 'true')
  })
})
