import type { ReactNode } from 'react'

import { localeTag, t } from '../i18n'
import { formatCompact, formatCount, formatUsd } from '../lib/format'
import { hasPending, modeTotals, MODES } from '../lib/speedUsage'
import type { PricingMetrics } from '../lib/generation'
import type { SpeedBreakdown, SpeedMode } from '../lib/types'
import { Icon } from './icons'

export function modeName(mode: SpeedMode): string {
  return mode === 'standard' ? t('speed.standard') : mode === 'fast' ? 'Fast' : mode === 'flex' ? 'Flex' : 'Ultrafast'
}

function share(part: number, total: number): string {
  if (total <= 0) return '—'
  return (part / total).toLocaleString(localeTag(), { style: 'percent', maximumFractionDigits: 1 })
}

export function PendingPrice() {
  return <span className="price-pending" title={t('speed.pendingNote')}>{t('speed.pending')}</span>
}

export function PricedAmount({ value, pending, children }: { value: number; pending: boolean; children?: ReactNode }) {
  if (pending && !value) return <PendingPrice />
  return <>{children ?? formatUsd(value)}{pending && <> <PendingPrice /></>}</>
}

export function SpeedBadge({ usage }: { usage?: SpeedBreakdown }) {
  if (!usage) return null
  const modes = MODES.filter(mode => usage[mode])
  if (!modes.length || (modes.length === 1 && modes[0] === 'standard')) return null
  const label = modes.length === 1 ? modeName(modes[0]!) : t('speed.mixed') + (usage.fast ? ' · Fast' : '')
  return <span className="speed-badge" title={modes.map(modeName).join(' / ')}>{label}</span>
}

export function FastSummary({ current }: { current: PricingMetrics }) {
  const usage = current.speedBreakdown
  if (!usage) return null
  const total = modeTotals(usage)
  if (!total.calls && !total.tokens && !total.costUSD) return null
  const fast = usage.fast
  const pending = hasPending(usage) || !!current.unpricedModels?.length
  const partial = total.calls !== current.calls || Math.abs(total.costUSD - current.cost) > 1e-6 ||
    total.tokens !== current.inputTokens + current.outputTokens + current.cacheReadTokens + current.cacheWriteTokens
  const coverage = partial && total.calls < current.calls
    ? t('speed.partial') + ' (' + total.calls.toLocaleString(localeTag()) + ' / ' + formatCount(current.calls, 'call') + ')'
    : t('speed.partial')
  const premium = fast ? fast.premiumUSD : 0
  const calls = fast?.calls ?? 0
  const tokens = fast?.tokens ?? 0
  const cost = fast?.costUSD ?? 0
  return (
    <section className="ov-card fast-summary" aria-label={t('speed.heading')}>
      <div className="ov-card-inner">
        <div className="fast-label"><Icon name="zap" /><strong>{t('speed.heading')}</strong></div>
        <div><span>{t('speed.calls')}</span><strong>{share(calls, total.calls)}</strong><small>{formatCount(calls, 'call')}</small></div>
        <div><span>{t('speed.tokens')}</span><strong>{share(tokens, total.tokens)}</strong><small>{formatCompact(tokens)} {t('speed.usage')}</small></div>
        <div><span>{t('speed.cost')}</span><strong>{pending ? '—' : share(cost, total.costUSD)}</strong>
          <small>{fast && !cost && (fast.unpricedCalls || fast.unpricedTokens) ? t('speed.pending') : formatUsd(cost)}</small></div>
        <div title={t('speed.premiumHelp')}><span>{t('speed.premium')}</span><strong>{premium == null ? '—' : formatUsd(premium)}</strong>
          <small>{premium == null ? t('speed.noComparison') : t('speed.included')}</small></div>
        {(partial || pending) && <p>{[partial && coverage, pending && t('speed.pendingNote')].filter(Boolean).join(' · ')}</p>}
      </div>
    </section>
  )
}

export function ModeComparison({ usage }: { usage: SpeedBreakdown }) {
  return (
    <div className="speed-comparison" role="group" aria-label={t('speed.modeDetails')}>
      <div className="speed-line speed-head">
        <span>{t('speed.mode')}</span><span>{t('models.headers.calls')}</span>
        <span>{t('speed.usage')}</span><span>{t('models.headers.cost')}</span><span title={t('speed.premiumHelp')}>{t('speed.premium')}</span>
      </div>
      {MODES.map(mode => {
        const row = usage[mode]
        if (!row) return null
        const pending = !!(row.unpricedCalls || row.unpricedTokens)
        return (
          <div className="speed-line" key={mode}>
            <strong>{modeName(mode)}</strong>
            <span>{row.calls.toLocaleString(localeTag(), { maximumFractionDigits: 2 })}</span>
            <span title={row.tokens.toLocaleString(localeTag())}>{formatCompact(row.tokens)}</span>
            <span><PricedAmount value={row.costUSD} pending={pending} /></span>
            <span title={mode === 'fast' && row.premiumUSD == null ? t('speed.noComparison') : undefined}>
              {row.premiumUSD != null ? formatUsd(row.premiumUSD) : '—'}
            </span>
          </div>
        )
      })}
      {usage.fast && <small>{t(usage.fast.premiumUSD == null ? 'speed.noComparison' : 'speed.premiumHelp')}</small>}
    </div>
  )
}
