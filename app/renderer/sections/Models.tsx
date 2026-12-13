import { useState, type ReactNode } from 'react'

import { CliErrorPanel } from '../components/CliErrorPanel'
import { EmptyNote } from '../components/EmptyState'
import { seriesColorForModel } from '../components/ListRow'
import { ModeComparison, PendingPrice, modeName } from '../components/SpeedUsage'
import { Icon } from '../components/icons'
import { hasPending, MODES } from '../lib/speedUsage'
import { Panel } from '../components/Panel'
import { SectionSkeleton } from '../components/Skeleton'
import { SegTabs } from '../components/SegTabs'
import { StaleBanner } from '../components/StaleBanner'
import type { Section } from '../components/Sidebar'
import { polledMemoTimestamp, usePolled } from '../hooks/usePolled'
import { formatCompact, formatUsd, isEstimatedCost } from '../lib/format'
import { Usd, tokensOf } from '../components/Usd'
import { codeburn } from '../lib/ipc'
import { categoryFilters, modelFilters } from '../lib/investigation'
import { deviceAccountScopeKey, reportMemoKey } from '../lib/reportMemoKey'
import type { AuditRow, DateRange, DeviceAccountScope, ModelReportRow, Period, SpeedBreakdown } from '../lib/types'
import { t } from '../i18n'
import type { SettingsPane } from './Settings'
import type { InvestigateRequest } from './Overview'

type ModelsLens = 'model' | 'task' | 'audit'

function fmtInt(n: number): string {
  return n.toLocaleString('en-US')
}

// Muted secondary tag naming a row's provider, so the same model name coming
// from different providers reads as distinct rows.
const providerTagStyle = { color: 'var(--mut)', fontSize: 'var(--fs-label)', fontWeight: 450 } as const

export function Models({
  period,
  provider,
  range = null,
  refreshToken = 0,
  onNavigate,
  onInvestigate,
  ready = true,
  deviceAccountScope,
  overviewModels,
}: {
  period: Period
  provider: string
  range?: DateRange | null
  refreshToken?: number
  onNavigate?: (section: Section, pane?: SettingsPane) => void
  onInvestigate?: (request: InvestigateRequest) => void
  ready?: boolean
  deviceAccountScope?: DeviceAccountScope
  overviewModels?: { key: string; rows: ModelReportRow[]; capturedAt: number }
}) {
  const [lens, setLens] = useState<ModelsLens>('model')
  const onAddAlias = () => onNavigate?.('settings', 'aliases')
  const lenses = [
    { value: 'model', label: t('models.lens.byModel') },
    { value: 'task', label: t('models.lens.byTask') },
    { value: 'audit', label: t('models.lens.audit') },
  ]
  const title = lenses.find(entry => entry.value === lens)?.label ?? ''
  // The lens picker and the compare shortcut live in the card header's right slot.
  const controls = (
    <span className="panel-controls">
      <SegTabs options={lenses} value={lens} onChange={value => setLens(value as ModelsLens)} />
      {lens !== 'audit' && (
        <button type="button" className="btn btn-s" onClick={() => onNavigate?.('compare')}>
          {t('models.compareButton')}
        </button>
      )}
    </span>
  )

  return (
    <>
      {lens === 'audit' ? (
        <AuditLens period={period} provider={provider} range={range} refreshToken={refreshToken} ready={ready} title={title} controls={controls} deviceAccountScope={deviceAccountScope} />
      ) : (
        <ModelsUsage
          period={period}
          provider={provider}
          range={range}
          byTask={lens === 'task'}
          refreshToken={refreshToken}
          onAddAlias={onAddAlias}
          onInvestigate={onInvestigate}
          ready={ready}
          title={title}
          controls={controls}
          deviceAccountScope={deviceAccountScope}
          overviewModels={overviewModels}
        />
      )}
    </>
  )
}

function ModelsUsage({
  period,
  provider,
  range,
  byTask,
  refreshToken,
  onAddAlias,
  onInvestigate,
  ready,
  title,
  controls,
  deviceAccountScope,
  overviewModels,
}: {
  period: Period
  provider: string
  range: DateRange | null
  byTask: boolean
  refreshToken: number
  onAddAlias: () => void
  onInvestigate?: (request: InvestigateRequest) => void
  ready: boolean
  title: ReactNode
  controls: ReactNode
  deviceAccountScope?: DeviceAccountScope
  overviewModels?: { key: string; rows: ModelReportRow[]; capturedAt: number }
}) {
  const scopeKey = deviceAccountScopeKey(deviceAccountScope)
  const modelKey = reportMemoKey('models', period, provider, range, String(byTask), undefined, deviceAccountScope)
  const report = usePolled<ModelReportRow[]>(
    () => deviceAccountScope
      ? codeburn.getModels(period, provider, byTask, range ?? undefined, undefined, deviceAccountScope)
      : range ? codeburn.getModels(period, provider, byTask, range) : codeburn.getModels(period, provider, byTask),
    [period, provider, byTask, range?.from, range?.to, refreshToken, scopeKey],
    { enabled: ready, memoKey: modelKey, subscribeChanges: true },
  )

  const preview = !byTask && overviewModels?.key === modelKey ? overviewModels.rows : undefined
  const reportAt = polledMemoTimestamp(modelKey) ?? report.lastSuccessAt
  const usingPreview = preview !== undefined && (report.data == null || reportAt == null || overviewModels!.capturedAt > reportAt)
  const rows = usingPreview ? preview : report.data
  if (!rows) {
    if (report.error) return <CliErrorPanel error={report.error} subject={t('common.subject.modelUsage')} />
    return <SectionSkeleton label={t('models.skeleton.scanning')} rows={5} />
  }

  return (
    <>
      {report.error && <StaleBanner error={report.error} />}
      {usingPreview && <div role="status">{t('models.overviewPreview')}</div>}
      <Panel className="scroll-x" title={title} right={controls}>
        {rows.length ? (
          <ModelsTable rows={rows} byTask={byTask} onAddAlias={onAddAlias} onInvestigate={onInvestigate} />
        ) : (
          <EmptyNote>{t('models.empty.noUsage')}</EmptyNote>
        )}
      </Panel>
    </>
  )
}

// Invoiced and included charges can differ from a token-rate estimate.
function auditEstimated(row: AuditRow): boolean {
  if (!row.rates) return true
  return Math.abs(row.cost.recomputedTotalUSD - row.attributedCostUSD) > 0.005
}

function AuditLens({
  period,
  provider,
  range,
  refreshToken,
  ready,
  title,
  controls,
  deviceAccountScope,
}: {
  period: Period
  provider: string
  range: DateRange | null
  refreshToken: number
  ready: boolean
  title: ReactNode
  controls: ReactNode
  deviceAccountScope?: DeviceAccountScope
}) {
  const scopeKey = deviceAccountScopeKey(deviceAccountScope)
  const report = usePolled<AuditRow[]>(
    () => deviceAccountScope
      ? codeburn.getAudit(period, provider, range ?? undefined, deviceAccountScope)
      : range ? codeburn.getAudit(period, provider, range) : codeburn.getAudit(period, provider),
    [period, provider, range?.from, range?.to, refreshToken, scopeKey],
    { enabled: ready, subscribeChanges: true, memoKey: reportMemoKey('audit', period, provider, range, '', undefined, deviceAccountScope) },
  )

  if (!report.data) {
    if (report.error) return <CliErrorPanel error={report.error} subject={t('common.subject.tokenAudit')} />
    return <SectionSkeleton label={t('models.skeleton.auditing')} rows={5} />
  }

  return (
    <>
      {report.error && <StaleBanner error={report.error} />}
      <Panel className="scroll-x" title={title} right={controls}>
        {report.data.length ? (
          <AuditTable rows={report.data} />
        ) : (
          <EmptyNote>{t('models.empty.noAudit')}</EmptyNote>
        )}
        <p className="pr-footnote">{t('models.audit.unloggedNote')}</p>
      </Panel>
    </>
  )
}

function AuditTable({ rows }: { rows: AuditRow[] }) {
  return (
    <table className="audit-table">
      <thead>
        <tr>
          <th>{t('models.headers.model')}</th>
          <th>{t('models.headers.calls')}</th>
          <th>{t('models.headers.input')}</th>
          <th>{t('models.headers.output')}</th>
          <th>{t('models.headers.reasoning')}</th>
          <th>{t('models.headers.normOut')}</th>
          <th>{t('models.headers.cacheWr')}</th>
          <th>{t('models.headers.cacheRd')}</th>
          <th>{t('models.headers.cost')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <AuditTableRow key={`${row.provider}-${row.model}-${i}`} row={row} />
        ))}
      </tbody>
    </table>
  )
}

function DetailToggle({ model, usage, open, toggle, audit = false }: {
  model: string; usage?: SpeedBreakdown; open: boolean; toggle: () => void; audit?: boolean
}) {
  const modes = MODES.filter(mode => usage?.[mode])
  if (!modes.length && !audit) return null
  const label = audit ? t('speed.breakdown') : modes.map(modeName).join(' / ')
  return (
    <button type="button" className="speed-toggle" aria-expanded={open} onClick={toggle}
      aria-label={t(audit ? 'speed.parts' : 'speed.compare', { model })}>
      {label}<Icon name="chevron-down" />
    </button>
  )
}

function CostBreakdown({ row }: { row: AuditRow }) {
  const { cost } = row
  const parts = [
    [t('models.headers.input'), cost.input],
    [t('models.headers.output'), cost.output],
    [t('models.headers.cacheRead'), cost.cacheRead],
    [t('speed.cacheWrite'), cost.cacheWrite],
    ...(cost.webSearch ? [[t('speed.search'), cost.webSearch] as const] : []),
    [t('speed.premium'), cost.fastPremium],
    [t('speed.recomputed'), cost.recomputedTotalUSD],
  ] as const
  return (
    <div role="group" aria-label={t('speed.breakdown')} className="cost-breakdown">
      {parts.map(([label, value]) => <div key={label}>
        <span>{label}</span>
        <strong>{value == null || !row.rates ? '—' : formatUsd(value)}</strong>
      </div>)}
      {hasPending(row.speedBreakdown) ? <p>{t('speed.pendingNote')}</p>
        : auditEstimated(row) && <p>{t('speed.recorded')}</p>}
    </div>
  )
}

function AuditTableRow({ row }: { row: AuditRow }) {
  const [open, setOpen] = useState(false)
  const pending = hasPending(row.speedBreakdown) || (!row.speedBreakdown && !row.rates && row.attributedCostUSD === 0)
  const estimated = !pending && auditEstimated(row)
  return (
    <>
      <tr>
        <td title={row.model}>
          <span className="mdot" style={{ display: 'inline-block', background: seriesColorForModel(row.modelDisplayName || row.model), marginRight: 8 }} />
          {row.modelDisplayName}
          <span className="speed-subline">{row.providerDisplayName}
            <DetailToggle audit model={row.modelDisplayName} open={open} toggle={() => setOpen(!open)} />
          </span>
        </td>
        <td>{fmtInt(row.calls)}</td>
        <td>{formatCompact(row.raw.inputTokens)}</td>
        <td>{formatCompact(row.raw.outputTokens)}</td>
        <td>{formatCompact(row.raw.reasoningTokens)}</td>
        <td>{formatCompact(row.displayed.outputTokens)}</td>
        <td>{formatCompact(row.displayed.cacheWriteTokens)}</td>
        <td>{formatCompact(row.displayed.cacheReadTokens)}</td>
        <td>
          {(!pending || row.attributedCostUSD > 0) && formatUsd(row.attributedCostUSD)}
          {pending && <PendingPrice />}
          {estimated ? <span className="est" title={t('models.audit.estimatedTitle')}>{t('models.audit.estimatedSuffix')}</span> : null}
        </td>
      </tr>
      {open && <tr className="mode-detail"><td colSpan={9}>
        <CostBreakdown row={row} />
        {row.speedBreakdown && <ModeComparison usage={row.speedBreakdown} />}
      </td></tr>}
    </>
  )
}

function ModelsTable({ rows, byTask, onAddAlias, onInvestigate }: {
  rows: ModelReportRow[]
  byTask: boolean
  onAddAlias: () => void
  onInvestigate?: (request: InvestigateRequest) => void
}) {
  if (byTask) return <ModelsByTaskTable rows={rows} onAddAlias={onAddAlias} onInvestigate={onInvestigate} />

  return (
    <table>
      <thead>
        <tr>
          <th>{t('models.headers.model')}</th>
          <th>{t('models.headers.calls')}</th>
          <th>{t('models.headers.input')}</th>
          <th>{t('models.headers.output')}</th>
          <th>{t('models.headers.cacheRead')}</th>
          <th>{t('models.headers.cost')}</th>
          <th>{t('models.headers.saved')}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, i) => (
          <ModelTableRow key={`${row.provider}-${row.model}-${i}`} row={row} onAddAlias={onAddAlias} onInvestigate={onInvestigate} />
        ))}
      </tbody>
    </table>
  )
}

function ModelsByTaskTable({ rows, onAddAlias, onInvestigate }: {
  rows: ModelReportRow[]
  onAddAlias: () => void
  onInvestigate?: (request: InvestigateRequest) => void
}) {
  const groups = groupTaskRows(rows)

  return (
    <table className="models-by-task">
      <thead>
        <tr>
          <th>{t('models.headers.task')}</th>
          <th>{t('models.headers.calls')}</th>
          <th>{t('models.headers.input')}</th>
          <th>{t('models.headers.output')}</th>
          <th>{t('models.headers.cacheRead')}</th>
          <th>{t('models.headers.cost')}</th>
          <th>{t('models.headers.saved')}</th>
        </tr>
      </thead>
      {groups.map(group => (
        <tbody className="model-task-group" key={`${group.provider}-${group.model}`}>
          <ModelGroupRow rows={group.rows} onAddAlias={onAddAlias} onInvestigate={onInvestigate} />
          {group.rows.map((row, i) => (
            <ModelTaskRow key={`${row.category ?? 'all'}-${i}`} row={row} onInvestigate={onInvestigate} />
          ))}
        </tbody>
      ))}
    </table>
  )
}

function ModelTableRow({ row, onAddAlias, onInvestigate }: { row: ModelReportRow; onAddAlias: () => void; onInvestigate?: (request: InvestigateRequest) => void }) {
  const [open, setOpen] = useState(false)
  const pending = hasPending(row.speedBreakdown)
  const unpriced = row.costUSD === 0 && row.savingsUSD === 0 && (pending || !row.speedBreakdown)
  const cellClass = unpriced ? 'dim' : undefined
  const dotStyle = {
    display: 'inline-block',
    background: seriesColorForModel(row.modelDisplayName || row.model),
    marginRight: 8,
  }
  // Contribution segments are keyed by the canonical short name, which is what
  // modelDisplayName carries; the raw provider ids never match a segment.
  const drillModelKeys = [row.modelDisplayName].filter(Boolean)

  return (
    <>
      <tr>
        <td className={cellClass} title={row.model}>
          <span className="mdot" style={dotStyle} />
          {onInvestigate ? (
            <button type="button" className="ov-link" title={t('models.viewSessionsFor', { name: row.modelDisplayName })} onClick={() => onInvestigate({ filters: modelFilters(drillModelKeys) })}>{row.modelDisplayName}</button>
          ) : row.modelDisplayName}
          {unpriced ? (
            <>
              {' '}
              <button type="button" className="alias" onClick={onAddAlias}>{t('models.addAlias')}</button>
            </>
          ) : null}
          <span className="speed-subline">{row.providerDisplayName}
            <DetailToggle model={row.modelDisplayName} usage={row.speedBreakdown} open={open} toggle={() => setOpen(!open)} />
          </span>
        </td>
        <td>{fmtInt(row.calls)}</td>
        <td>{formatCompact(row.inputTokens)}</td>
        <td>{formatCompact(row.outputTokens)}</td>
        <td>{formatCompact(row.cacheReadTokens)}</td>
        <td className={cellClass}>
          {unpriced ? !pending && '—' : <Usd value={row.costUSD} tokens={tokensOf(row)} estimated={isEstimatedCost(row.costUSD, row.estimatedCostUSD)} />}
          {pending && <PendingPrice />}
        </td>
        <td className={unpriced ? 'dim' : row.savingsUSD > 0 ? 'pos' : undefined}>{unpriced ? '—' : formatUsd(row.savingsUSD)}</td>
      </tr>
      {open && row.speedBreakdown && <tr className="mode-detail"><td colSpan={7}><ModeComparison usage={row.speedBreakdown} /></td></tr>}
    </>
  )
}

function ModelGroupRow({ rows, onAddAlias, onInvestigate }: { rows: ModelReportRow[]; onAddAlias: () => void; onInvestigate?: (request: InvestigateRequest) => void }) {
  const model = rows[0]
  const calls = rows.reduce((sum, row) => sum + row.calls, 0)
  const costUSD = rows.reduce((sum, row) => sum + row.costUSD, 0)
  const savingsUSD = rows.reduce((sum, row) => sum + row.savingsUSD, 0)
  const estimatedCostUSD = rows.reduce((sum, row) => sum + (row.estimatedCostUSD ?? 0), 0)
  const pending = rows.some(row => hasPending(row.speedBreakdown))
  const unpriced = costUSD === 0 && savingsUSD === 0 && (pending || rows.every(row => !row.speedBreakdown))
  const drillModelKeys = [...new Set(rows.map(row => row.modelDisplayName))].filter(Boolean)

  return (
    <tr className="model-group-row">
      <td className={unpriced ? 'dim' : undefined} title={model.model}>
        <span className="model-group-lead">
          <span
            className="mdot"
            style={{ background: seriesColorForModel(model.modelDisplayName || model.model) }}
          />
          <span style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
            {onInvestigate ? (
              <button type="button" className="model-group-name ov-link" title={t('models.viewSessionsFor', { name: model.modelDisplayName })} onClick={() => onInvestigate({ filters: modelFilters(drillModelKeys) })}>{model.modelDisplayName}</button>
            ) : (
              <span className="model-group-name">{model.modelDisplayName}</span>
            )}
            <span style={providerTagStyle}>{model.providerDisplayName}</span>
          </span>
          {unpriced ? <button type="button" className="alias" onClick={onAddAlias}>{t('models.addAlias')}</button> : null}
        </span>
      </td>
      <td>{fmtInt(calls)}</td>
      <td aria-label={t('models.aggregate.noInput')} />
      <td aria-label={t('models.aggregate.noOutput')} />
      <td aria-label={t('models.aggregate.noCacheRead')} />
      <td className={unpriced ? 'dim' : undefined}>
        {unpriced ? !pending && '—' : <Usd value={costUSD} estimated={isEstimatedCost(costUSD, estimatedCostUSD)} />}
        {pending && <PendingPrice />}
      </td>
      <td className={unpriced ? 'dim' : savingsUSD > 0 ? 'pos' : undefined}>{unpriced ? '—' : formatUsd(savingsUSD)}</td>
    </tr>
  )
}

function ModelTaskRow({ row, onInvestigate }: { row: ModelReportRow; onInvestigate?: (request: InvestigateRequest) => void }) {
  const [open, setOpen] = useState(false)
  const pending = hasPending(row.speedBreakdown)
  const unpriced = row.costUSD === 0 && row.savingsUSD === 0 && (pending || !row.speedBreakdown)
  const cellClass = unpriced ? 'dim' : undefined

  return (
    <>
      <tr className="model-task-row">
        <td className={cellClass}>
          {onInvestigate && row.category ? (
            <button type="button" className="ov-link" title={t('models.viewCategorySessions', { category: row.category })} onClick={() => onInvestigate({ filters: categoryFilters(row.category!) })}>{row.category ?? 'general'}</button>
          ) : row.category ?? 'general'}
          <DetailToggle model={row.category ?? 'general'} usage={row.speedBreakdown} open={open} toggle={() => setOpen(!open)} />
        </td>
        <td>{fmtInt(row.calls)}</td>
        {/* Observed usage renders even for unpriced models — see ModelTableRow. */}
        <td>{formatCompact(row.inputTokens)}</td>
        <td>{formatCompact(row.outputTokens)}</td>
        <td>{formatCompact(row.cacheReadTokens)}</td>
        <td className={cellClass}>
          {unpriced ? !pending && '—' : <Usd value={row.costUSD} tokens={tokensOf(row)} estimated={isEstimatedCost(row.costUSD, row.estimatedCostUSD)} />}
          {pending && <PendingPrice />}
        </td>
        <td className={unpriced ? 'dim' : row.savingsUSD > 0 ? 'pos' : undefined}>{unpriced ? '—' : formatUsd(row.savingsUSD)}</td>
      </tr>
      {open && row.speedBreakdown && <tr className="mode-detail"><td colSpan={7}><ModeComparison usage={row.speedBreakdown} /></td></tr>}
    </>
  )
}

function groupTaskRows(rows: ModelReportRow[]) {
  const groups = new Map<string, { provider: string; model: string; rows: ModelReportRow[] }>()
  for (const row of rows) {
    const key = `${row.provider}\u0000${row.model}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { provider: row.provider, model: row.model, rows: [row] })
  }
  return [...groups.values()]
}
