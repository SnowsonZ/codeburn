import { localDateKey } from './period'
import type { DateRange, DeviceAccountScope, Period } from './types'

export function normalizeScopePart(values?: readonly string[]): string {
  if (!values || values.length === 0) return ''
  const cleaned = [...new Set(values.map(v => v.trim()).filter(Boolean))].sort()
  if (cleaned.length === 0) return ''
  if (cleaned.length === 1 && cleaned[0] === 'all') return 'all'
  return cleaned.join(',')
}

export function deviceAccountScopeKey(scope?: DeviceAccountScope | null): string {
  if (!scope) return ''
  const d = normalizeScopePart(scope.devices)
  const a = normalizeScopePart(scope.accounts)
  if (!d && !a) return ''
  return `d=${d};a=${a}`
}

/** Identity for a durable report snapshot. Today and Month include the local
 * calendar boundary so yesterday's exact answer can never paint under today's
 * label after midnight; rolling/historical horizons remain reusable. */
export function reportMemoKey(
  section: string,
  period: Period,
  provider = 'all',
  range: DateRange | null = null,
  variant = '',
  now = new Date(),
  deviceAccountScope?: DeviceAccountScope | null,
): string {
  const boundary = !range && typeof window !== 'undefined' && window.codeburn?.onDataChanged
    ? localDateKey(now)
    : period === 'today'
      ? localDateKey(now)
      : period === 'month'
        ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
        : ''
  const base = `${section}|${period}|${provider}|${range?.from ?? ''}-${range?.to ?? ''}|${variant}|${boundary}`
  const scopeKey = deviceAccountScopeKey(deviceAccountScope)
  return scopeKey ? `${base}|${scopeKey}` : base
}
