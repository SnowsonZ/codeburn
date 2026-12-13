import { useEffect, useMemo, useRef, useState } from 'react'

import { t } from '../i18n'
import { useEscape } from '../hooks/useEscape'
import { providerLabel } from '../lib/providers'
import type { AccountChoice } from '../lib/types'
import { AnchoredSurface } from './AnchoredSurface'
import { Icon } from './icons'

export function AccountPicker({
  accounts,
  selected,
  onChange,
}: {
  accounts: AccountChoice[]
  selected: string[]
  onChange: (next: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (!wrapRef.current?.contains(target) && !menuRef.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [open])

  useEscape(open, () => {
    setOpen(false)
    triggerRef.current?.focus()
  })

  const grouped = useMemo(() => {
    // A billing identity can span multiple tools. Avoid presenting its
    // canonical account provider as an extra, misleading tool heading.
    if (accounts.some(a => a.tools)) return [['', accounts.filter(a => a.id !== 'unattributed')]] as [string, AccountChoice[]][]
    const map = new Map<string, AccountChoice[]>()
    for (const acc of accounts) {
      if (acc.id === 'unattributed') continue
      const list = map.get(acc.provider) ?? []
      list.push(acc)
      map.set(acc.provider, list)
    }
    return [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [accounts])

  if (accounts.length === 0 && selected.length === 0) return null

  const family = accounts.some(a => a.id.startsWith('family:')) || selected.some(id => id.startsWith('family:'))
  const active = selected.filter(id => id && id !== 'all')
  const isAll = active.length === 0
  const label = isAll
    ? t(family ? 'families.all' : 'shell.account.all')
    : active.length === 1
      ? active[0] === 'family:unknown' ? t('families.unknown') : active[0] === 'unattributed' ? t('shell.account.unattributed') : accounts.find(a => a.id === active[0])?.label ?? active[0]!
      : t(family ? 'families.count' : 'shell.account.count', { count: active.length })

  const toggle = (id: string) => {
    if (active.includes(id)) {
      onChange(active.filter(item => item !== id))
    } else {
      onChange([...active, id])
    }
  }

  return (
    <div className="pop-wrap dropdown" ref={wrapRef} style={{ width: 'max-content' }}>
      <button
        id="account-select"
        ref={triggerRef}
        type="button"
        className="pop dropdown-trigger"
        aria-label={t(family ? 'families.label' : 'shell.account.ariaLabel')}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls="account-select-menu"
        onClick={() => setOpen(current => !current)}
      >
        <span className="dropdown-label">{label}</span>
        <Icon name="chevron-down" className="dropdown-chevron" />
      </button>
      {open && (
        <AnchoredSurface
          anchor={triggerRef}
          surfaceRef={menuRef}
          id="account-select-menu"
          className="pop-menu dropdown-menu"
          role="listbox"
          aria-multiselectable="true"
          aria-label={t(family ? 'families.label' : 'shell.account.ariaLabel')}
        >
          <button
            type="button"
            className={`pop-item${isAll ? ' on' : ''}`}
            role="option"
            aria-selected={isAll}
            onClick={() => {
              onChange([])
              setOpen(false)
            }}
          >
            <span className="pop-check" aria-hidden="true">{isAll ? '✓' : ''}</span>
            <span className="pop-item-label">{t(family ? 'families.all' : 'shell.account.all')}</span>
          </button>
          {accounts.some(account => account.id === 'unattributed') && (
            <button
              type="button"
              className={`pop-item${active.includes('unattributed') ? ' on' : ''}`}
              role="option"
              aria-selected={active.includes('unattributed')}
              onClick={() => toggle('unattributed')}
            >
              <span className="pop-check" aria-hidden="true">{active.includes('unattributed') ? '✓' : ''}</span>
              <span className="pop-item-label">{t('shell.account.unattributed')}</span>
            </button>
          )}
          {grouped.map(([provider, items]) => (
            <div key={provider} className="pop-group">
              {provider && <div className="pop-group-label">{providerLabel(provider)}</div>}
              {items.map(account => {
                const checked = active.includes(account.id)
                return (
                  <button
                    key={account.id}
                    type="button"
                    className={`pop-item${checked ? ' on' : ''}`}
                    role="option"
                    aria-selected={checked}
                    onClick={() => toggle(account.id)}
                  >
                    <span className="pop-check" aria-hidden="true">{checked ? '✓' : ''}</span>
                    <span className="pop-item-label">{account.id === 'family:unknown' ? t('families.unknown') : account.label}</span>
                    {account.tools && account.tools.length > 1
                      ? <span className="pop-item-note">{t('accounts.count', { count: account.tools.length })}</span>
                      : account.plan && <span className="pop-item-note">{account.plan}</span>}
                  </button>
                )
              })}
            </div>
          ))}
        </AnchoredSurface>
      )}
    </div>
  )
}
