import { Fragment, useEffect, useState } from 'react'

import { BranchBreakdown } from '../components/BranchBreakdown'
import { CliErrorPanel, CliErrorText } from '../components/CliErrorPanel'
import { EmptyNote } from '../components/EmptyState'
import { ListRow } from '../components/ListRow'
import { Panel } from '../components/Panel'
import { Punchcard } from '../components/Punchcard'
import { Sankey } from '../components/Sankey'
import { SectionSkeleton } from '../components/Skeleton'
import { StackedBars } from '../components/StackedBars'
import { StaleBanner } from '../components/StaleBanner'
import { type Polled, polledMemoTimestamp, usePolled } from '../hooks/usePolled'
import { formatCount, formatUsd, shortenProjectPath } from '../lib/format'
import { codeburn } from '../lib/ipc'
import { contiguousDailyWindow, dataStartKey, localDateKey } from '../lib/period'
import { deviceAccountScopeKey, reportMemoKey } from '../lib/reportMemoKey'
import { projectFilters } from '../lib/investigation'
import { formatSessionCount, sessionCountHelp } from '../lib/session-count-label'
import type { CliError, DateRange, DeviceAccountScope, MenubarPayload, Period, SpendFlow } from '../lib/types'
import { localeTag, t } from '../i18n'

import type { InvestigateRequest } from './Overview'

type Project = MenubarPayload['current']['topProjects'][number]

function projectRowKey(project: Project, index: number): string {
  return project.id || `legacy:${index}:${project.name}`
}

/** Date-only CLI strings ("2026-07-11") formatted at local noon so the calendar day never rolls across time zones. */
function formatProjectDay(date: string): string {
  const d = new Date(`${date}T12:00:00`)
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleDateString(localeTag(), { month: 'short', day: 'numeric' })
}

const SPEND_CHART_DAYS = 15

function providerLabel(provider: string): string {
  if (provider === 'all') return t('spend.provider.allModels')
  return provider
    .split(/[-\s]+/)
    .filter(Boolean)
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function SpendPunchcard({ period, provider, range, deviceAccountScope }: { period: Period; provider: string; range: DateRange | null; deviceAccountScope?: DeviceAccountScope }) {
  const daKey = deviceAccountScopeKey(deviceAccountScope)
  const payload = usePolled<MenubarPayload>(
    () => deviceAccountScope
      ? codeburn.getTimeline(period, provider, range ?? undefined, deviceAccountScope)
      : range ? codeburn.getTimeline(period, provider, range) : codeburn.getTimeline(period, provider),
    [period, provider, range?.from, range?.to, daKey],
  )
  const timeline = payload.data?.history.timeline
  if (!timeline) return null
  return (
    <Panel title={t('spend.punchcard.title')} right={t('spend.punchcard.right')}>
      <Punchcard timeline={timeline} />
    </Panel>
  )
}

export function Spend({ period, provider, range = null, deviceAccountScope }: { period: Period; provider: string; range?: DateRange | null; deviceAccountScope?: DeviceAccountScope }) {
  const daKey = deviceAccountScopeKey(deviceAccountScope)
  const overview = usePolled<MenubarPayload>(
    () => deviceAccountScope
      ? codeburn.getOverview(period, provider, range ?? undefined, undefined, undefined, 'local', deviceAccountScope)
      : range ? codeburn.getOverview(period, provider, range) : codeburn.getOverview(period, provider),
    [period, provider, range?.from, range?.to, daKey],
  )
  return <SpendContent period={period} provider={provider} range={range} overview={overview} deviceAccountScope={deviceAccountScope} />
}

export function SpendContent({
  period,
  provider,
  range = null,
  overview,
  refreshToken = 0,
  ready = true,
  onInvestigate,
  deviceAccountScope,
  overviewSpendFlow,
}: {
  period: Period
  provider: string
  range?: DateRange | null
  overview: Polled<MenubarPayload>
  overviewSpendFlow?: { key: string; value: SpendFlow; capturedAt: number }
  refreshToken?: number
  ready?: boolean
  onInvestigate?: (request: InvestigateRequest) => void
  deviceAccountScope?: DeviceAccountScope
}) {
  const daKey = deviceAccountScopeKey(deviceAccountScope)
  const secondaryKey = JSON.stringify([period, provider, range?.from, range?.to, daKey])
  const [settledKey, setSettledKey] = useState<string | null>(null)
  useEffect(() => {
    if (!codeburn.onDataChanged) return
    const timer = setTimeout(() => setSettledKey(secondaryKey), 250)
    return () => clearTimeout(timer)
  }, [secondaryKey])
  const secondaryReady = !codeburn.onDataChanged || settledKey === secondaryKey
  const flowKey = reportMemoKey('spendflow', period, provider, range, '', undefined, deviceAccountScope)
  // Gate on app-level readiness so boot hydrates the cache once (default true
  // keeps standalone renders/tests polling normally).
  const seeded = daKey === 'd=all;a=' && overviewSpendFlow?.key === flowKey
  const flow = usePolled<SpendFlow>(
    () => deviceAccountScope
      ? codeburn.getSpendFlow(period, provider, range ?? undefined, undefined, deviceAccountScope)
      : range ? codeburn.getSpendFlow(period, provider, range) : codeburn.getSpendFlow(period, provider),
    [period, provider, range?.from, range?.to, refreshToken, daKey],
    { enabled: ready && (seeded || secondaryReady), memoKey: flowKey, subscribeChanges: true },
  )

  if (!overview.data) {
    if (overview.error) return <CliErrorPanel error={overview.error} subject={t('common.subject.spend')} />
    return <SectionSkeleton label={t('spend.loading.scanning')} rows={3} chart />
  }

  const preview = overviewSpendFlow?.key === flowKey ? overviewSpendFlow.value : undefined
  const reportAt = polledMemoTimestamp(flowKey) ?? flow.lastSuccessAt
  const usingPreview = preview !== undefined && (flow.data == null || reportAt == null || overviewSpendFlow!.capturedAt > reportAt)
  const displayedFlow = usingPreview ? { ...flow, data: preview } : flow
  const animateKey = `${period}|${provider}|${range?.from ?? ''}|${range?.to ?? ''}|${daKey}`
  return <SpendPage data={overview.data} flow={displayedFlow} usingFlowPreview={usingPreview} period={period} provider={provider} range={range} staleError={overview.error} animateKey={animateKey} onInvestigate={onInvestigate} deviceAccountScope={deviceAccountScope} secondaryReady={secondaryReady} />
}

function SpendPage({
  data,
  flow,
  period,
  provider,
  range,
  staleError,
  animateKey,
  onInvestigate,
  deviceAccountScope,
  secondaryReady,
  usingFlowPreview,
}: {
  data: MenubarPayload
  secondaryReady: boolean
  usingFlowPreview: boolean
  flow: ReturnType<typeof usePolled<SpendFlow>>
  period: Period
  provider: string
  range: DateRange | null
  staleError: CliError | null
  animateKey: string
  onInvestigate?: (request: InvestigateRequest) => void
  deviceAccountScope?: DeviceAccountScope
}) {
  // `history.daily` is SPARSE (active days only), so zero-fill a contiguous
  // calendar window client-side; date keys are localDateKey / the CLI dateKey,
  // which match exactly, so real days always land in place.
  const now = new Date()
  const chartDaily = range
    ? contiguousDailyWindow(data.history.daily, range.from, range.to)
    : contiguousDailyWindow(
        data.history.daily,
        localDateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (SPEND_CHART_DAYS - 1))),
        localDateKey(now),
      )
  const chartHasSpend = chartDaily.some(day => day.cost > 0)
  const dataStart = dataStartKey(data.history.daily)
  const projects = data.current.topProjects
  const breakdowns = [
    {
      title: t('spend.breakdown.activity'),
      rows: [
        ...data.current.topActivities.map(row => ({
          key: `activity-${row.name}`,
          title: row.name,
          sub: formatCount(row.turns, 'turn'),
          value: formatUsd(row.cost),
        })),
        ...data.current.skills.map(row => ({
          key: `skill-${row.name}`,
          title: row.name,
          sub: t('spend.breakdown.skillSuffix', { turns: formatCount(row.turns, 'turn') }),
          value: formatUsd(row.cost),
        })),
      ],
    },
    {
      title: t('spend.breakdown.tools'),
      rows: data.current.tools.map(row => ({
        key: row.name,
        title: row.name,
        sub: formatCount(row.calls, 'call'),
        value: undefined,
      })),
    },
    {
      title: t('spend.breakdown.mcp'),
      rows: data.current.mcpServers.map(row => ({
        key: row.name,
        title: row.name,
        sub: formatCount(row.calls, 'call'),
        value: undefined,
      })),
    },
    {
      title: t('spend.breakdown.subagents'),
      rows: data.current.subagents.map(row => ({
        key: row.name,
        title: row.name,
        sub: formatCount(row.calls, 'call'),
        value: formatUsd(row.cost),
      })),
    },
  ].filter(section => section.rows.length)

  return (
    <>
      {staleError && <StaleBanner error={staleError} />}
      <div className="spend-top-row">
        <Panel title={t('spend.chart.title')} className="spend-chart-panel">
          {chartHasSpend ? <StackedBars daily={chartDaily} fallbackLabel={providerLabel(provider)} animateKey={animateKey} dataStart={dataStart} /> : <EmptyNote>{t('spend.chart.empty')}</EmptyNote>}
        </Panel>
        <ProjectBreakdown projects={projects} onInvestigate={onInvestigate} />
      </div>

      {secondaryReady && <BranchBreakdown period={period} provider={provider} range={range} deviceAccountScope={deviceAccountScope} />}

      {usingFlowPreview && <div role="status">{t('shell.overviewPreview')}</div>}
      {usingFlowPreview && flow.error && <StaleBanner error={flow.error} />}
      <Panel title={t('spend.flow.title')} right={t('spend.flow.right')} className="scroll-x">
        {flow.data && flow.data.links.length ? (
          <Sankey flow={flow.data} />
        ) : flow.error ? (
          <CliErrorText error={flow.error} />
        ) : (
          <EmptyNote>{flow.loading || !secondaryReady ? t('spend.flow.loading') : t('spend.flow.empty')}</EmptyNote>
        )}
      </Panel>

      {secondaryReady && <SpendPunchcard period={period} provider={provider} range={range} deviceAccountScope={deviceAccountScope} />}

      <div className="spend-breakdowns">
        {breakdowns.length ? (
          breakdowns.map(section => <RowsPanel key={section.title} title={section.title} rows={section.rows} />)
        ) : (
          <EmptyNote>{t('spend.breakdown.emptyAll')}</EmptyNote>
        )}
      </div>
    </>
  )
}

function ProjectBreakdown({ projects, onInvestigate }: { projects: Project[]; onInvestigate?: (request: InvestigateRequest) => void }) {
  const [expanded, setExpanded] = useState<string | null>(null)

  return (
    <Panel title={t('spend.project.title')} right={projects.length ? t('spend.project.top', { count: projects.length }) : undefined} className="spend-scroll">
      {projects.length ? (
        projects.map((project, i) => {
          const rowKey = projectRowKey(project, i)
          const open = expanded === rowKey
          const name = project.temporary ? t('shell.project.temporary') : project.name
          // Sessions filter by exact checkout ids, so only a complete list drills.
          const drillable = (project.checkoutCount ?? 0) <= (project.checkouts?.length ?? 0)
          return (
            <Fragment key={rowKey}>
              <ListRow
                no={String(i + 1).padStart(2, '0')}
                title={name}
                sub={<span title={project.sessionCountBasis === 'identity' ? undefined : sessionCountHelp()}>{formatSessionCount(project.sessions, project.sessionCountBasis)}</span>}
                value={formatUsd(project.cost)}
                expanded={open}
                onClick={() => setExpanded(current => current === rowKey ? null : rowKey)}
              />
              {open && (
                <div className="spend-proj-detail" role="region" aria-label={t('spend.project.sessionsAria', { name })}>
                  {/* Drill-through entry: canonical project id (the same one the
                      session rows carry), so the destination matches exactly. */}
                  {onInvestigate && drillable && (
                    <button
                      className="ov-link spend-proj-drill"
                      type="button"
                      onClick={() => onInvestigate({ filters: projectFilters(...(project.checkouts?.map(c => c.id) ?? [project.id || project.name])) })}
                    >
                      {t('spend.project.viewSessions')}
                    </button>
                  )}
                  {project.checkouts?.map(checkout => (
                    <div className="spend-proj-session" key={checkout.id}>
                      <span className="sps-date" />
                      <span className="sps-model" title={checkout.id}>{shortenProjectPath(checkout.id, 2)}</span>
                      <span className="sps-calls" title={checkout.matchedByFolderName ? t('spend.project.matchedByFolderNameTip') : undefined}>
                        {checkout.matchedByFolderName ? t('spend.project.matchedByFolderName') : null}
                      </span>
                      <span className="sps-cost">{formatUsd(checkout.cost)}</span>
                    </div>
                  ))}
                  {project.sessionDetails.length ? (
                    project.sessionDetails.map((session, j) => (
                      <div className="spend-proj-session" key={`${session.date}-${j}`}>
                        <span className="sps-date">{formatProjectDay(session.date)}</span>
                        <span className="sps-model">{session.models[0]?.name ?? '—'}</span>
                        <span className="sps-calls">{formatCount(session.calls, 'call')}</span>
                        <span className="sps-cost">{formatUsd(session.cost)}</span>
                      </div>
                    ))
                  ) : (
                    <div className="spend-proj-empty">{t('spend.project.noDetail')}</div>
                  )}
                </div>
              )}
            </Fragment>
          )
        })
      ) : (
        <EmptyNote>{t('spend.project.empty')}</EmptyNote>
      )}
    </Panel>
  )
}

function RowsPanel({
  title,
  rows,
}: {
  title: string
  rows: Array<{ key: string; title: string; sub: string; value?: string }>
}) {
  return (
    <Panel title={title} className="spend-scroll">
      {rows.map((row, i) => (
        <ListRow key={row.key} no={String(i + 1).padStart(2, '0')} title={row.title} sub={row.sub} value={row.value} />
      ))}
    </Panel>
  )
}
