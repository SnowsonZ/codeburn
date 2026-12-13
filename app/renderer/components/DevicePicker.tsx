import { useEffect, useRef, useState } from 'react'

import { t } from '../i18n'
import { useEscape } from '../hooks/useEscape'
import { AnchoredSurface } from './AnchoredSurface'
import { Icon } from './icons'

export interface DevicePickerItem {
  id: string
  name: string
  local?: boolean
  online?: boolean
  lastSyncAt?: string | null
}

function formatSyncNote(device: DevicePickerItem): string {
  if (device.local) return t('shell.device.local')
  if (device.online) return t('shell.device.online')
  if (device.lastSyncAt) {
    const ms = Date.parse(device.lastSyncAt)
    if (Number.isFinite(ms)) {
      const mins = Math.max(0, Math.floor((Date.now() - ms) / 60_000))
      if (mins < 60) return `${mins}m`
      const hours = Math.floor(mins / 60)
      if (hours < 24) return `${hours}h`
      return `${Math.floor(hours / 24)}d`
    }
  }
  return t('shell.device.offline')
}

export function DevicePicker({
  devices,
  selected,
  onChange,
}: {
  devices: DevicePickerItem[]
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

  if (devices.length === 0 && selected.length === 0) return null

  const active = selected.filter(id => id && id !== 'all')
  const isAll = active.length === 0
  const label = isAll
    ? t('shell.device.all')
    : active.length === 1
      ? devices.find(d => d.id === active[0])?.name ?? active[0]!
      : t('shell.device.count', { count: active.length })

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
        id="device-select"
        ref={triggerRef}
        type="button"
        className="pop dropdown-trigger"
        aria-label={t('shell.device.ariaLabel')}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls="device-select-menu"
        onClick={() => setOpen(current => !current)}
      >
        <span className="dropdown-label">{label}</span>
        <Icon name="chevron-down" className="dropdown-chevron" />
      </button>
      {open && (
        <AnchoredSurface
          anchor={triggerRef}
          surfaceRef={menuRef}
          id="device-select-menu"
          className="pop-menu dropdown-menu"
          role="listbox"
          aria-multiselectable="true"
          aria-label={t('shell.device.ariaLabel')}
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
            <span className="pop-item-label">{t('shell.device.all')}</span>
          </button>
          {devices.map(device => {
            const checked = active.includes(device.id)
            return (
              <button
                key={device.id}
                type="button"
                className={`pop-item${checked ? ' on' : ''}`}
                role="option"
                aria-selected={checked}
                onClick={() => toggle(device.id)}
              >
                <span className="pop-check" aria-hidden="true">{checked ? '✓' : ''}</span>
                <span className="pop-item-label">{device.name}</span>
                <span className="pop-item-note" title={device.lastSyncAt && Number.isFinite(Date.parse(device.lastSyncAt))
                  ? t('shell.device.lastUpload', { time: new Date(device.lastSyncAt).toLocaleString() })
                  : undefined}>{formatSyncNote(device)}</span>
              </button>
            )
          })}
        </AnchoredSurface>
      )}
    </div>
  )
}
