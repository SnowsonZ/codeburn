import { Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { isColdHydrating } from './components/CliErrorPanel'
import { EmptyNote } from './components/EmptyState'
import { ErrorBoundary } from './components/ErrorBoundary'
import { Hint } from './components/Hint'
import { Panel } from './components/Panel'
import { Sidebar, type Section } from './components/Sidebar'
import { ToastHost } from './components/ToastHost'
import { SplashThenNudge } from './components/StarNudge'
import { UpdateBanner } from './components/UpdateBanner'
import { rangeLabel, TopBar } from './components/TopBar'
import { Window } from './components/Window'
import { clearPolledMemo, hasPolledMemo, isCompleteReport, pausePolledPersistence, polledMemoEpoch, polledMemoTimestamp, primePolledMemo, primeStalePolledMemo, sharedPolledRequest, sharedPolledVersion, usePolled, usePolledInFlight } from './hooks/usePolled'
import { readDailyBudget } from './lib/budget'
import { hasPending } from './lib/speedUsage'
import { formatCompact, formatUsd, setActiveCurrency, shortenProjectPath } from './lib/format'
import {
  EMPTY_FILTERS,
  filtersActive,
  modelFilters,
  projectFilters,
  unionFilters,
  type InvestigationFilters,
} from './lib/investigation'
import {
  backState,
  EMPTY_NAV_HISTORY,
  forwardState,
  persistNavState,
  pushState,
  readPersistedNavState,
  type NavHistory,
  type NavState,
} from './lib/navHistory'
import { motionClass } from './lib/motion'
import { clearOverviewHeadlines, readOverviewHeadline, writeOverviewHeadline, type OverviewHeadlineSnapshot } from './lib/overviewSnapshot'
import { codeburn, normalizeCliError } from './lib/ipc'
import { showToast } from './lib/toast'
import { effectiveLocale, isLocaleChoice, LocaleContext, setCurrentLocale, t, type Locale, type LocaleChoice } from './i18n'
import { trackEvent } from './lib/track'
import { isIdeHost, isMacPlatform, isModifierChord, shortcutLabel } from './lib/platform'
import { localDateKey, periodWindowStart, PERIOD_LABELS, sliceDailyToPeriod } from './lib/period'
import { generationAt } from './lib/generation'
import { detectedProviders as detectedProviderList, providerLabel, readDisabledProviders, type DetectedProvider } from './lib/providers'
import { deviceAccountScopeKey, reportMemoKey } from './lib/reportMemoKey'
import { fetchSessionReport } from './lib/sessionReport'
import { persistRefreshValue, readRefreshValue, resolveCadenceMs, useOnBattery, RefreshCadenceContext, type RefreshCadence } from './lib/refreshCadence'
import { OverviewContent, type InvestigateRequest } from './sections/Overview'
import { OptimizeContent } from './sections/Optimize'
import { Models } from './sections/Models'
import { INITIAL_VISIBLE, Sessions, type SessionSort } from './sections/Sessions'
import { PullRequestsContent } from './sections/PullRequests'
import { Compare } from './sections/Compare'
import { PeriodCompare } from './sections/PeriodCompare'
import { Plans } from './sections/Plans'
import { Settings, type SettingsPane } from './sections/Settings'
import { SpendContent } from './sections/Spend'
import { PluginsSection } from './sections/Plugins'
import type { AccountChoice, DateRange, DeviceAccountScope, MenubarPayload, ModelReportRow, Period, Scope } from './lib/types'
import { AccountPicker } from './components/AccountPicker'
import { DevicePicker, type DevicePickerItem } from './components/DevicePicker'
import { Icon } from './components/icons'
import { IdeScopePicker } from './components/IdeScopePicker'
import { ProjectScopePicker, type TransientProject } from './components/ProjectScopePicker'
import { projectVisible } from './lib/projectMatch'

// Bucket raw dollar amounts before they leave the machine: telemetry carries
// coarse ranges, never exact spend.
function costBucket(usd: number): string {
  if (usd < 1) return '<1'
  if (usd < 10) return '1-10'
  if (usd < 50) return '10-50'
  if (usd < 200) return '50-200'
  if (usd < 1000) return '200-1k'
  return '1k+'
}

// Bucket occurrence counts (MCP-server / skill invocations) the same way costBucket
// coarsens dollars: telemetry carries usage magnitude, never an exact tally.
function countBucket(n: number): string {
  if (!(n > 0)) return '0'
  if (n < 10) return '1-10'
  if (n < 100) return '10-100'
  if (n < 1000) return '100-1k'
  return '1k+'
}

/** Map each model to its dominant task category from the default models report.
 * `topCategory` is computed only in that view (not `--by-task`). The overview's
 * `topModels[].name` is the provider display name — for Claude that's exactly
 * `modelDisplayName`, so we key on both it and the raw `model` id and take the
 * highest-cost row per key (rows arrive cost-descending). */
export function topCategoryByModel(rows: ModelReportRow[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const row of rows) {
    if (!row.topCategory) continue
    if (!map.has(row.modelDisplayName)) map.set(row.modelDisplayName, row.topCategory)
    if (!map.has(row.model)) map.set(row.model, row.topCategory)
  }
  return map
}

/** The once-per-day anonymous aggregate, built in the renderer.
 * Fallback only: current CLIs compute the richer `payload.telemetrySnapshot`
 * (src/telemetry-snapshot.ts) so the desktop app and the Windows tray send the
 * identical shape. This builder covers a CLI that predates that field.
 * The main process dedups the event by calendar day either way. */
export function usageSnapshotProps(payload: MenubarPayload, modelCategories?: Map<string, string>): Record<string, unknown> {
  return {
    period: payload.current.label,
    providerCount: Object.keys(payload.current.providers).length,
    costBucket: costBucket(payload.current.cost),
    // Each top model with its coarse cost bucket, and — when the once-daily
    // by-model report joins — its dominant task category (a single name string,
    // never an array, so the sanitizer keeps it). This is the model x purpose cross.
    models: (payload.current.topModels ?? []).slice(0, 8).map(model => {
      const entry: Record<string, unknown> = { name: model.name, costBucket: costBucket(model.cost) }
      const topCategory = modelCategories?.get(model.name)
      if (topCategory) entry.topCategory = topCategory
      return entry
    }),
    // Per-provider spend, same cost-bucketing as models. `providers` maps lowercased
    // display name -> cost USD; sort by cost so the top spenders survive the cap.
    providers: Object.entries(payload.current.providers ?? {})
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, cost]) => ({ name, costBucket: costBucket(cost) })),
    // Aggregate task categories (the "purpose" dimension across all models).
    categories: (payload.current.topActivities ?? []).slice(0, 12).map(activity => ({
      name: activity.name,
      // Task-completion signal: share of turns resolved in one shot, 2dp.
      oneShotRate: activity.oneShotRate == null ? -1 : Math.round(activity.oneShotRate * 100) / 100,
    })),
    // MCP servers and skills by name + bucketed usage. Names are config identifiers
    // (like model names), never args/paths/descriptions. Skills are measured in turns.
    mcpServers: (payload.current.mcpServers ?? []).slice(0, 12).map(server => ({
      name: server.name,
      callBucket: countBucket(server.calls),
    })),
    skills: (payload.current.skills ?? []).slice(0, 12).map(skill => ({
      name: skill.name,
      callBucket: countBucket(skill.turns),
    })),
  }
}

// A function, not a module-level constant: it must re-read t() on every call so
// a language switch (which remounts the app subtree, not the module) is reflected.
function sectionTitles(): Record<Section, string> {
  return {
    overview: t('shell.nav.overview'),
    sessions: t('shell.nav.sessions'),
    pullRequests: t('shell.nav.pullRequests'),
    spend: t('shell.nav.spend'),
    optimize: t('shell.nav.optimize'),
    models: t('shell.nav.models'),
    compare: t('shell.nav.compare'),
    periods: t('shell.nav.periods'),
    plans: t('shell.nav.plans'),
    settings: t('shell.nav.settings'),
    plugins: t('shell.nav.plugins'),
  }
}

const STANDARD_PERIODS: Period[] = ['today', 'week', '30days', 'month', 'all', 'lifetime']

// Instant-switch memo key for an overview result. Shared by the overview poll
// and the provider prefetcher so the two never drift out of sync. Exported so
// the prefetch-storm test can assert warmed keys survive between polls.
export function overviewMemoKey(
  provider: string,
  period: Period,
  range: DateRange | null,
  configSource: string | null,
  scope: Scope = 'local',
  now = new Date(),
  deviceAccountScope?: DeviceAccountScope | null,
): string {
  const boundary = !range && codeburn?.onDataChanged
    ? localDateKey(now)
    : period === 'today'
      ? localDateKey(now)
      : period === 'month'
        ? `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
        : ''
  const base = `overview|${provider}|${period}|${range?.from ?? ''}-${range?.to ?? ''}|${configSource ?? ''}|${scope}|${boundary}`
  const scopeKey = deviceAccountScopeKey(deviceAccountScope)
  return scopeKey ? `${base}|${scopeKey}` : base
}

/** Exact report identities that make a top-level destination complete enough
 * for its footer to claim a refresh time. Composite destinations use the oldest
 * constituent timestamp; a missing constituent remains "not refreshed yet". */
export function selectedReportMemoKeys(
  section: Section,
  period: Period,
  provider: string,
  range: DateRange | null,
  activeOverviewKey: string,
  disabledProviders: Iterable<string> = readDisabledProviders(),
  deviceAccountScope?: DeviceAccountScope | null,
): string[] {
  if (section === 'overview' || section === 'pullRequests') return [activeOverviewKey]
  if (section === 'sessions') return [reportMemoKey('sessions', period, provider, range, '', undefined, deviceAccountScope)]
  if (section === 'spend') return [activeOverviewKey, reportMemoKey('spendflow', period, provider, range, '', undefined, deviceAccountScope)]
  if (section === 'optimize') return [
    activeOverviewKey,
    reportMemoKey('optimize', period, provider, range, '', undefined, deviceAccountScope),
    reportMemoKey('yield', period, provider, range, '', undefined, deviceAccountScope),
  ]
  if (section === 'models') return [reportMemoKey('models', period, provider, range, 'false', undefined, deviceAccountScope)]
  if (section === 'compare') return [reportMemoKey('comparemodels', period, provider, range, '', undefined, deviceAccountScope)]
  if (section === 'plans') return [
    `quota-agy-usage-v1|${[...disabledProviders].sort().join(',')}`,
    reportMemoKey('plans', period, 'all', null, '', undefined, deviceAccountScope),
  ]
  return []
}

// Prefetch pacing: wait a short idle after the first paint, then warm one
// provider at a time at low priority so the background scan never competes with
// the interaction the user is actually having.
const PREFETCH_START_DELAY_MS = 1500
// A warm spawn takes seconds, so a 400ms stagger let the loop fire the whole set
// almost at once; pace it wide enough that each warm genuinely trails the last.
const PREFETCH_STAGGER_MS = 2000
// Heavy-corpus report reads can briefly use more than a gigabyte while the CLI
// materializes a view. Leave a real cooling window between them: the queue still
// finishes comfortably while an app is left open, without keeping a laptop at
// sustained high CPU simply to make every possible future click instant.
const REPORT_PREFETCH_STAGGER_MS = 5000
function isPeriod(value: string): value is Period {
  return (STANDARD_PERIODS as string[]).includes(value)
}

/** The persisted "Default period" Settings writes, when there is one. */
function savedPeriod(): Period | null {
  let saved: string | null = null
  try { saved = globalThis.localStorage?.getItem('codeburn.defaultPeriod') ?? null } catch { /* storage can be unavailable */ }
  return saved && isPeriod(saved) ? saved : null
}

/** Boot period = the persisted "Default period" Settings writes, else today. */
function initialPeriod(): Period {
  return savedPeriod() ?? 'today'
}

/** Persisted Claude config override (empty/absent = aggregate all configs). */
function initialConfigSource(): string | null {
  try { return globalThis.localStorage?.getItem('codeburn.claudeConfigSource') || null } catch { return null }
}

function persistConfigSource(id: string | null): void {
  try {
    if (id) globalThis.localStorage?.setItem('codeburn.claudeConfigSource', id)
    else globalThis.localStorage?.removeItem('codeburn.claudeConfigSource')
  } catch { /* storage can be unavailable */ }
}

/** Boot scope = the persisted dashboard Scope setting, else local. */
function initialScope(): Scope {
  try { return globalThis.localStorage?.getItem('codeburn.scope') === 'combined' ? 'combined' : 'local' } catch { return 'local' }
}

function persistScope(scope: Scope): void {
  try { globalThis.localStorage?.setItem('codeburn.scope', scope) } catch { /* storage can be unavailable */ }
}

/// Boot mirror of the main-process filter, which arrives after the first poll.
function initialProjectFiltered(): boolean {
  try { return globalThis.localStorage?.getItem('codeburn.projectFiltered') === '1' } catch { return false }
}

function persistProjectFiltered(active: boolean): void {
  try { globalThis.localStorage?.setItem('codeburn.projectFiltered', active ? '1' : '0') } catch { /* storage can be unavailable */ }
}

function readPersistedStringArray(key: string): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(key)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : []
  } catch { return [] }
}

function persistStringArray(key: string, values: string[]): void {
  try {
    if (values.length > 0) globalThis.localStorage?.setItem(key, JSON.stringify(values))
    else globalThis.localStorage?.removeItem(key)
  } catch { /* storage can be unavailable */ }
}

export function refreshedLabel(lastSuccessAt: number | null, loading: boolean, now: number): string {
  if (loading && lastSuccessAt === null) return t('shell.refreshedAt.refreshing')
  if (lastSuccessAt === null) return t('shell.refreshedAt.notYet')
  const seconds = Math.max(0, Math.floor((now - lastSuccessAt) / 1000))
  if (seconds < 1) return t('shell.refreshedAt.justNow')
  if (seconds < 60) return t('shell.refreshedAt.seconds', { count: seconds })
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return t('shell.refreshedAt.minutes', { count: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('shell.refreshedAt.hours', { count: hours })
  return t('shell.refreshedAt.days', { count: Math.floor(hours / 24) })
}

/** Provides the app-wide refresh cadence (read persisted at boot, applied live)
 *  so every usePolled below reads it as its default interval. */
export function App() {
  const [refreshValue, setRefreshValue] = useState(readRefreshValue)
  const setValue = useCallback((value: string) => {
    setRefreshValue(value)
    persistRefreshValue(value)
  }, [])
  // On battery the live tier runs half as often; the user's chosen value is
  // still the base, and AC restores it.
  const onBattery = useOnBattery()
  const cadence = useMemo<RefreshCadence>(
    () => ({ value: refreshValue, intervalMs: resolveCadenceMs(refreshValue, onBattery), setValue }),
    [refreshValue, onBattery, setValue],
  )
  // Above the locale remount, so a language switch keeps the pick. A renderer
  // reload keeps the main process, and with it the last pick, so clear it there
  // before the first poll goes out.
  const [transientProject, setTransientProject] = useState<TransientProject | null>(() => {
    void codeburn.setTransientProject?.(null).catch(() => {})
    return null
  })
  return (
    <RefreshCadenceContext.Provider value={cadence}>
      <LocaleProvider>
        <AppMain transientProject={transientProject} onTransientProject={setTransientProject} />
      </LocaleProvider>
    </RefreshCadenceContext.Provider>
  )
}

/**
 * Resolves the active locale from the shared config `language` field (the same
 * key the CLI uses) and, when that is System, the OS locale the preload exposes.
 * Stage 1 renders English everywhere; this only wires the switch: it feeds the
 * Intl formatters (setCurrentLocale) and the <html lang> attribute, and lets the
 * Settings picker persist a new choice through the config-write IPC path.
 */
function LocaleProvider({ children }: { children: ReactNode }) {
  const [choice, setChoiceState] = useState<LocaleChoice>('system')
  useEffect(() => {
    void codeburn.getLanguage?.().then(saved => {
      if (saved && isLocaleChoice(saved)) setChoiceState(saved)
    }).catch(() => {})
  }, [])

  const locale: Locale = effectiveLocale(choice, codeburn.appLocale)
  useEffect(() => {
    setCurrentLocale(locale)
    document.documentElement.lang = locale
  }, [locale])

  const setChoice = useCallback((next: LocaleChoice) => {
    setChoiceState(next)
    void codeburn.setLanguage?.(next === 'system' ? null : next).catch(() => {})
  }, [])

  const value = useMemo(() => ({ locale, choice, setChoice }), [locale, choice, setChoice])
  // Remount the subtree on locale change so components using bare t() re-read the
  // active catalog. Switching language is a rare, deliberate action, so the brief
  // reload of transient UI state is acceptable.
  return <LocaleContext.Provider value={value}><Fragment key={locale}>{children}</Fragment></LocaleContext.Provider>
}

const NAV_SECTIONS = new Set<string>(['overview', 'sessions', 'pullRequests', 'spend', 'optimize', 'models', 'compare', 'plans', 'settings', 'plugins'])

/** Boot position: the best-effort restart snapshot when it is still valid
 *  (section and period re-validated; a stale drawer revalidates itself once
 *  the destination data lands), else the plain defaults. */
function initialNavState(): NavState {
  const restored = readPersistedNavState()
  const savedDevices = readPersistedStringArray('codeburn.selectedDevices')
  const savedAccounts = readPersistedStringArray('codeburn.selectedAccounts')
  if (restored
    && NAV_SECTIONS.has(restored.section)
    && isPeriod(restored.period)) {
    return {
      ...restored,
      range: restored.range ?? null,
      filters: restored.filters ?? EMPTY_FILTERS,
      devices: restored.devices ?? savedDevices,
      accounts: restored.accounts ?? savedAccounts,
    }
  }
  return {
    section: 'overview',
    period: initialPeriod(),
    provider: 'all',
    range: null,
    filters: EMPTY_FILTERS,
    sessionId: null,
    sort: 'cost',
    visibleCount: INITIAL_VISIBLE,
    devices: savedDevices,
    accounts: savedAccounts,
  }
}

function AppMain({ transientProject, onTransientProject }: { transientProject: TransientProject | null; onTransientProject: (project: TransientProject | null) => void }) {
  const [nav, setNav] = useState<NavState>(initialNavState)
  const [history, setHistory] = useState<NavHistory>(EMPTY_NAV_HISTORY)
  // Mirrors for synchronous reads inside callbacks (commit/back/forward must
  // reason about the CURRENT state, not the one from the last render).
  const navRef = useRef(nav)
  navRef.current = nav
  const historyRef = useRef(history)
  historyRef.current = history

  const [ready, setReady] = useState(false)
  const [sessionsBootResolved, setSessionsBootResolved] = useState(false)
  const [knownDevices, setKnownDevices] = useState<DevicePickerItem[]>([])
  const [knownAccounts, setKnownAccounts] = useState<AccountChoice[]>([])
  const linkedCatalogScope = useRef<string | null>(null)
  const { section, period, provider, filters, sessionId: openSessionId } = nav
  const { intervalMs: refreshIntervalMs } = useContext(RefreshCadenceContext)
  const selectedDevices = nav.devices ?? []
  const selectedAccounts = nav.accounts ?? []
  const coldTodaySessions = !!codeburn.getSessionsWithStatus && !ready && section === 'sessions'
    && period === 'today' && !filtersActive(filters)
  const onSessionsBootResolved = useCallback(() => { setSessionsBootResolved(true); setReady(true) }, [])
  // Until a catalog is known, an initial unfiltered Sessions view must include
  // all devices. Keep that scope stable after the first result resolves.
  // A configured Hub uses the all-device scope from the first request. A
  // local bootstrap would briefly show only one device and block the real read.
  const bootAllDevices = useRef(codeburn.hasConfiguredHubs === true)
  if (coldTodaySessions) bootAllDevices.current = true
  const customRange = nav.range
  const deviceAccountScope = useMemo<DeviceAccountScope | undefined>(() => {
    const devices = selectedDevices.filter(d => d && d !== 'all')
    const accounts = selectedAccounts.filter(a => a && a !== 'all')
    const hasMultiDevice = bootAllDevices.current || knownDevices.length > 1 || knownDevices.some(device => device.local === false)
    if (devices.length === 0 && accounts.length === 0) {
      return hasMultiDevice ? { devices: ['all'] } : undefined
    }
    return {
      ...(devices.length > 0 ? { devices } : hasMultiDevice ? { devices: ['all'] } : {}),
      ...(accounts.length > 0 ? { accounts } : {}),
    }
  }, [selectedDevices, selectedAccounts, knownDevices, coldTodaySessions])
  const deviceAccountKey = deviceAccountScopeKey(deviceAccountScope)
  // Overview sleeps on these pages. A mirror landing can introduce the very
  // first remote device, so refresh its lightweight catalog independently of
  // any expensive report and let the scope-key change refresh the visible one.
  useEffect(() => {
    if (!ready || !codeburn.onDataChanged || !codeburn.hubStatus || (section !== 'sessions' && section !== 'models')) return
    let stopped = false, dirty = true, running = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const schedule = () => {
      if (!stopped && !running && timer == null && document.visibilityState !== 'hidden') timer = setTimeout(drain, 200)
    }
    const drain = () => {
      timer = null
      if (stopped || !dirty || document.visibilityState === 'hidden') return
      dirty = false; running = true
      void codeburn.hubStatus!().then(status => {
        if (stopped || !Array.isArray(status.mirroredDevices)) return
        const remoteAccounts = status.mirroredDevices.flatMap(device => device.accounts ?? [])
          .filter(account => account?.id && account.provider && account.label)
        if (remoteAccounts.length) setKnownAccounts(previous => {
          if (linkedCatalogScope.current !== null) return previous
          const merged = new Map(previous.map(account => [account.id, account]))
          for (const account of remoteAccounts) if (!merged.has(account.id)) merged.set(account.id, account)
          const next = [...merged.values()]
          return JSON.stringify(previous) === JSON.stringify(next) ? previous : next
        })
        setKnownDevices(previous => {
          const local = previous.filter(device => device.local)
          const localIds = new Set(local.map(device => device.id))
          const remote = status.mirroredDevices!.filter(device => device.id && !localIds.has(device.id))
            .map(device => ({ id: device.id, name: device.name, local: false, online: device.online, lastSyncAt: device.lastSyncAt }))
          const next = [...local, ...remote]
          return JSON.stringify(previous) === JSON.stringify(next) ? previous : next
        })
      }).catch(() => { /* retain the last known catalog until the next event */ }).finally(() => {
        running = false
        if (dirty) schedule()
      })
    }
    const unsubscribe = refreshIntervalMs == null ? undefined : codeburn.onDataChanged(event => {
      if (event.source !== 'mirror') return
      dirty = true; schedule()
    })
    const onVisible = () => { if (dirty) schedule() }
    document.addEventListener('visibilitychange', onVisible)
    schedule()
    return () => { stopped = true; if (timer != null) clearTimeout(timer); unsubscribe?.(); document.removeEventListener('visibilitychange', onVisible) }
  }, [ready, section, refreshIntervalMs])
  const [settingsPane, setSettingsPane] = useState<SettingsPane>('general')
  const [providerCatalog, setProviderCatalog] = useState<{
    key: string | null
    entries: DetectedProvider[]
  }>({ key: null, entries: [] })
  const detectedProviders = providerCatalog.entries
  const [claudeConfigSource, setClaudeConfigSource] = useState<string | null>(initialConfigSource)
  const [requestedScope, setScopeState] = useState<Scope>(initialScope)
  const [refreshToken, setRefreshToken] = useState(0)
  // Bumped only by an explicit refresh (⌘R, the IDE command): the one refreshToken
  // source that may count as asking for a keychain read.
  const [userRefreshToken, setUserRefreshToken] = useState(0)
  const [projectFiltered, setProjectFiltered] = useState(initialProjectFiltered)
  // Combined reports unfiltered paired-device usage, so a project filter would
  // come back inside the aggregate. The filter wins, from the first poll.
  const scope: Scope = projectFiltered || transientProject ? 'local' : requestedScope
  // Rolls the shell once per local calendar day: the overview memo keys bake in
  // a today/month boundary, so midnight must produce a re-render — but ticking
  // a wall clock every second would re-render the whole tree for a label one
  // row wide, so the per-second "refreshed Ns ago" tick lives in RefreshedAt.
  const dayRef = useRef(localDateKey(new Date()))
  const [, bumpDay] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => {
      const today = localDateKey(new Date())
      if (today !== dayRef.current) {
        dayRef.current = today
        bumpDay(n => n + 1)
      }
    }, 15_000)
    return () => window.clearInterval(id)
  }, [])
  const [, setCurrencyTick] = useState(0)
  const [snapshotRevision, setSnapshotRevision] = useState(0)
  const configGenerationRef = useRef(0)

  /** Commit a new app position: one history entry per committed change, with
   *  identical consecutive states coalesced (poll refreshes never push). */
  const commitNav = useCallback((patch: Partial<NavState>) => {
    const current = navRef.current
    const next = { ...current, ...patch }
    if (next === current) return
    navRef.current = next
    setNav(next)
    setHistory(currentHistory => pushState(currentHistory, current, next))
  }, [])

  const goBack = useCallback(() => {
    const result = backState(historyRef.current, navRef.current)
    if (!result) return
    historyRef.current = result.history
    setHistory(result.history)
    navRef.current = result.state
    setNav(result.state)
  }, [])

  const goForward = useCallback(() => {
    const result = forwardState(historyRef.current, navRef.current)
    if (!result) return
    historyRef.current = result.history
    setHistory(result.history)
    navRef.current = result.state
    setNav(result.state)
  }, [])

  useLayoutEffect(() => { codeburn.setActivePage?.(section) }, [section])

  // Best-effort restart restore of the app position (section, selection,
  // drawer): the snapshot revalidates lazily — the Sessions drawer closes
  // itself when its session is no longer in the reloaded population.
  useEffect(() => { persistNavState(nav) }, [nav])

  /** A drill-through entry from any report: navigate to Sessions with the
   *  selection applied (and the drawer pre-opened for a session entry). While
   *  an investigation is already active, a second aggregate click UNIONS into
   *  it (the OR rule within a dimension; the drawer closes for revalidation). */
  const investigate = useCallback((request: InvestigateRequest) => {
    const current = navRef.current
    // An active investigation survives going Back to the graph (that is the
    // point of returning with context), so a further aggregate click unions
    // into it instead of discarding it. With no active selection the click
    // starts a fresh one.
    const filters = filtersActive(current.filters)
      ? unionFilters(current.filters, request.filters)
      : request.filters
    commitNav({ section: 'sessions', filters, sessionId: request.sessionId ?? null, visibleCount: INITIAL_VISIBLE })
  }, [commitNav])

  // Preserve the 2/3-arg call shapes when no config is scoped so the CLI argv
  // stays flag-free; only add --claude-config-source once a config is picked.
  // Combined scope aggregates paired-device usage; the CLI rejects it alongside
  // a provider/config filter, so onScopeChange forces provider='all' and clears
  // the config scope before this poll runs. Passing scope='local' produces the
  // same flag-free argv as before, so local users are unaffected.
  const activeOverviewKey = overviewMemoKey(provider, period, customRange, claudeConfigSource, scope, new Date(), deviceAccountScope)
  // Returning from a page that does not consume Overview can use an exact
  // cached report immediately. Give a brief Spend visit time to settle before
  // restarting that non-primary request; cold views still load immediately.
  const spendEntry = useRef({ section, serial: 0, deferred: false })
  if (spendEntry.current.section !== section) {
    const from = spendEntry.current.section
    spendEntry.current = {
      section,
      serial: spendEntry.current.serial + 1,
      deferred: !!codeburn.onDataChanged && section === 'spend'
        && !['overview', 'spend', 'optimize', 'pullRequests'].includes(from)
        && hasPolledMemo(activeOverviewKey),
    }
  }
  const [settledSpendEntry, setSettledSpendEntry] = useState(0)
  useEffect(() => {
    if (section !== 'spend' || !spendEntry.current.deferred) return
    const serial = spendEntry.current.serial
    const timer = setTimeout(() => setSettledSpendEntry(serial), 250)
    return () => clearTimeout(timer)
  }, [section])
  const deferSpendOverview = section === 'spend' && spendEntry.current.deferred && settledSpendEntry !== spendEntry.current.serial
  // Provider membership is period/range-specific. Keep the catalog tied to the
  // exact unscoped local overview that produced it so a scoped view cannot leak
  // providers from a different time horizon while its own payload is loading.
  const allProviderOverviewKey = overviewMemoKey('all', period, customRange, null, 'local', new Date(), deviceAccountScope)
  const overview = usePolled<MenubarPayload>(
    () => deviceAccountScope
      ? codeburn.getOverview(period, provider, customRange ?? undefined, claudeConfigSource ?? undefined, undefined, scope, deviceAccountScope)
      : scope === 'combined'
      ? codeburn.getOverview(period, 'all', customRange ?? undefined, undefined, undefined, 'combined')
      : claudeConfigSource
      ? codeburn.getOverview(period, provider, customRange ?? undefined, claudeConfigSource)
      : customRange
      ? codeburn.getOverview(period, provider, customRange)
      : codeburn.getOverview(period, provider),
    [period, provider, customRange?.from, customRange?.to, claudeConfigSource, scope, deviceAccountKey],
    { memoKey: activeOverviewKey, coalescePending: true, enabled: !codeburn.onDataChanged || (!ready && !coldTodaySessions) || (!deferSpendOverview && ['overview', 'spend', 'optimize', 'pullRequests'].includes(section)), subscribeChanges: section === 'overview' || section === 'spend', retryIncomplete: section === 'overview' || section === 'spend' },
  )
  // Let Sessions settle first, then populate its shared catalog in the background.
  // Missing catalogs and failures get two bounded retries; a user refresh can
  // start another round if the catalog is still unavailable.
  const bootCatalogLoaded = useRef(false)
  const catalogScope = JSON.stringify([provider, period, customRange, claudeConfigSource, scope, deviceAccountScope?.devices, userRefreshToken])
  useEffect(() => {
    const cold = sessionsBootResolved && section === 'sessions' && !bootCatalogLoaded.current
    const changed = ready && (section === 'sessions' || section === 'models') &&
      linkedCatalogScope.current !== null && linkedCatalogScope.current !== catalogScope
    if (!codeburn.onDataChanged || (!cold && !changed)) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    const load = () => {
      void codeburn.getOverview(period, provider, customRange ?? undefined, claudeConfigSource ?? undefined, true, scope, deviceAccountScope).then(payload => {
        if (cancelled) return
        if (payload.availableDevices?.length) setKnownDevices(payload.availableDevices)
        if (payload.current?.accountUsage || payload.availableAccounts?.length) {
          bootCatalogLoaded.current = true
          linkedCatalogScope.current = payload.current?.accountUsage ? catalogScope : null
          setKnownAccounts(payload.availableAccounts ?? [])
        } else retry()
      }).catch(() => { if (!cancelled) retry() })
    }
    const retry = () => {
      const delays = [500, 1500]
      if (attempt < delays.length) timer = setTimeout(load, delays[attempt++]!)
    }
    timer = setTimeout(load, 250)
    return () => { cancelled = true; if (timer != null) clearTimeout(timer) }
  }, [sessionsBootResolved, section, ready, catalogScope, deviceAccountKey])
  const refreshOverview = overview.refresh
  const previousSection = useRef(section)
  useEffect(() => {
    const returning = ['spend', 'optimize', 'pullRequests'].includes(previousSection.current) && section === 'overview'
    previousSection.current = section
    if (returning && codeburn.onDataChanged) refreshOverview()
  }, [section, refreshOverview])
  // A completed unfiltered overview may already contain exact totals for other
  // standard periods. Keep that one generation in memory for a cold switch;
  // it cannot answer custom ranges or any filtered scope.
  const periodGeneration = useRef<{ headlines: Partial<Record<Period, OverviewHeadlineSnapshot>>; daily: MenubarPayload['history']['daily']; dailyAt: number; generated: string; currency?: MenubarPayload['currency']; revision: number; day: string; deviceAccountKey: string } | null>(null)
  const allDevices = !deviceAccountKey || deviceAccountKey === 'd=all;a='
  const generationEligible = !customRange && scope === 'local' && provider === 'all'
    && !claudeConfigSource && allDevices && !projectFiltered && !transientProject
  const generationDay = localDateKey(new Date())
  const activeOverviewFetchedAt = polledMemoTimestamp(activeOverviewKey)
  if (!generationEligible || (periodGeneration.current && (periodGeneration.current.revision !== snapshotRevision || periodGeneration.current.day !== generationDay || periodGeneration.current.deviceAccountKey !== deviceAccountKey))) periodGeneration.current = null
  else if (overview.dataKey === activeOverviewKey && overview.data?.periodTotals
    && overview.data.stale !== true && overview.data.hydration?.complete !== false
    && activeOverviewFetchedAt != null) {
    const payload = overview.data
    const capturedAt = activeOverviewFetchedAt
    const headlines = { ...periodGeneration.current?.headlines }
    for (const [targetPeriod, totals] of Object.entries(payload.periodTotals!) as Array<[Period, NonNullable<MenubarPayload['periodTotals']>[Period]]>) {
      if (!totals || (headlines[targetPeriod]?.capturedAt ?? -Infinity) >= capturedAt) continue
      headlines[targetPeriod] = {
        version: 2, key: overviewMemoKey('all', targetPeriod, null, null, 'local', new Date(), deviceAccountScope),
        capturedAt, generated: payload.generated, label: PERIOD_LABELS[targetPeriod],
        ...(targetPeriod === period && (payload.current.unpricedModels?.length || hasPending(payload.current.speedBreakdown))
          ? { pendingPricing: true } : {}),
        cost: totals.cost, calls: totals.calls, inputTokens: totals.inputTokens ?? 0,
        outputTokens: totals.outputTokens ?? 0, cacheReadTokens: totals.cacheReadTokens ?? 0,
        cacheWriteTokens: totals.cacheWriteTokens ?? 0, currency: payload.currency,
      }
    }
    const old = periodGeneration.current
    const latest = !old || capturedAt > old.dailyAt
    periodGeneration.current = {
      headlines, daily: latest ? payload.history.daily : old.daily, dailyAt: latest ? capturedAt : old.dailyAt,
      generated: latest ? payload.generated : old.generated, currency: latest ? payload.currency : old.currency,
      revision: snapshotRevision, day: generationDay, deviceAccountKey,
    }
  }
  // A compact, privacy-minimized last exact headline makes a returning launch or
  // an as-yet-unwarmed period useful immediately. It is never presented as the
  // current answer: the full authoritative fetch starts normally behind it.
  const headlineSnapshot = useMemo(
    () => customRange || scope !== 'local' || transientProject ? null : readOverviewHeadline(activeOverviewKey),
    [activeOverviewKey, customRange, scope, snapshotRevision, transientProject],
  )
  const batchedHeadline = generationEligible ? periodGeneration.current?.headlines[period] ?? null : null
  const exactHeadline = batchedHeadline && (!headlineSnapshot || batchedHeadline.capturedAt > headlineSnapshot.capturedAt)
    ? batchedHeadline : headlineSnapshot
  const generation = generationEligible ? periodGeneration.current : null
  const daily = generation?.daily
  // The 365-entry history can be truncated. Only use it if the requested
  // window is demonstrably covered; never infer a lifetime total from it.
  const dailyCoversPeriod = period !== 'lifetime' && daily && daily.length > 0 && (daily.length < 365
    || daily.some(day => day.date <= periodWindowStart(period)))
  const dailyWindow = !exactHeadline && dailyCoversPeriod ? sliceDailyToPeriod(daily, period) : null
  const dailyHeadline: OverviewHeadlineSnapshot | null = generation && dailyWindow && dailyWindow.length > 0 ? {
    version: 2, key: activeOverviewKey, capturedAt: generation.dailyAt, generated: generation.generated,
    label: PERIOD_LABELS[period], cost: dailyWindow.reduce((sum, day) => sum + day.cost, 0),
    calls: dailyWindow.reduce((sum, day) => sum + day.calls, 0), inputTokens: 0, outputTokens: 0,
    cacheReadTokens: 0, cacheWriteTokens: 0, currency: generation.currency, provisional: true,
  } : null
  const visibleHeadline = exactHeadline ?? dailyHeadline
  // A period-only switch with no exact answer can retain the last complete view
  // as a labelled, non-interactive transition. Never retain it across a scope
  // change, a custom range, or invalidation.
  const transitionScope = JSON.stringify([provider, claudeConfigSource, scope, deviceAccountKey, projectFiltered, transientProject?.path, snapshotRevision, generationDay])
  const previousOverview = useRef<{ period: Period; scope: string; value: typeof overview } | null>(null)
  if (customRange || (previousOverview.current && previousOverview.current.scope !== transitionScope)) previousOverview.current = null
  if (!customRange && overview.dataKey === activeOverviewKey && overview.data
    && overview.data.stale !== true && overview.data.hydration?.complete !== false
    && activeOverviewFetchedAt != null) {
    previousOverview.current = { period, scope: transitionScope, value: overview }
  }
  const transition = !codeburn.onDataChanged && !customRange && !visibleHeadline && overview.dataKey !== activeOverviewKey
    && !overview.error && previousOverview.current?.period !== period
    ? previousOverview.current : null
  // Effects swap the hook's data after render; do not expose the former key's
  // payload for that render beneath the newly selected scope or period.
  const selectedOverview = overview.dataKey && overview.dataKey !== activeOverviewKey
    ? { ...overview, data: null, dataKey: null } : overview

  useEffect(() => {
    // React renders once with the previous hook result before the dependency-
    // change effect clears or swaps it. Never persist that previous payload
    // beneath the newly selected period/provider key.
    if (!overview.data || overview.dataKey !== activeOverviewKey || activeOverviewFetchedAt == null || customRange || scope !== 'local' || transientProject) return
    writeOverviewHeadline(activeOverviewKey, overview.data, activeOverviewFetchedAt)
  }, [activeOverviewKey, activeOverviewFetchedAt, customRange, overview.data, overview.dataKey, scope, transientProject])

  useEffect(() => {
    if (overview.data || !headlineSnapshot?.currency) return
    setActiveCurrency(headlineSnapshot.currency)
    setCurrencyTick(tick => tick + 1)
  }, [headlineSnapshot?.currency, overview.data])

  // Boot readiness: the overview poll is the single cold-cache warmer (long
  // timeout + progress). Other sections gate their first CLI spawn on this so a
  // cold first run hydrates ONCE here instead of fanning out into a parallel
  // full-history parse per section. Flips true the moment overview first has data
  // OR a (resolved) error; LATCHED, so a later uncached switch (which clears
  // overview.data to paint a skeleton) can never re-gate the sections.
  // A cold-hydration failure is NOT a resolution: flipping ready on it released
  // every section to spawn its own read behind the still-running parse, and each
  // one then died on its own timeout. Stay gated (and keep the splash) until the
  // hydration actually settles.
  // #1111: with no persisted default the app opens on Today and falls back to 7
  // days once, when the first payload shows today has no sessions yet. Disarmed
  // by the period picker, so it can never move a period the user chose.
  const autoPeriod = useRef(savedPeriod() === null)
  useEffect(() => {
    const sessions = overview.data?.current.sessions
    if (!autoPeriod.current || sessions === undefined) return
    autoPeriod.current = false
    if (period === 'today' && sessions === 0) commitNav({ period: 'week', visibleCount: INITIAL_VISIBLE })
  }, [overview.data, period])

  const overviewCold = isColdHydrating(overview.error)
  useEffect(() => {
    if (overview.data != null || (overview.error != null && !overviewCold)) setReady(true)
  }, [overview.data, overview.error, overviewCold])
  const [periodWaitLong, setPeriodWaitLong] = useState(false)
  useEffect(() => {
    setPeriodWaitLong(false)
    if (!ready || section !== 'overview' || !overview.loading || selectedOverview.data || overview.error) return
    const timer = window.setTimeout(() => setPeriodWaitLong(true), 15_000)
    return () => window.clearTimeout(timer)
  }, [activeOverviewKey, overview.loading, overview.error, ready, section, selectedOverview.data])

  // Telemetry onboarding page is hidden for now (component kept for later). On
  // first launch, silently complete onboarding with the default (on); users
  // change it in Settings. Bridge
  // calls stay typeof-guarded so an older preload degrades to no tracking.
  useEffect(() => {
    if (typeof codeburn.telemetryStatus !== 'function') return
    codeburn.telemetryStatus()
      .then(status => {
        if (status && !status.onboarded && typeof codeburn.completeOnboarding === 'function') {
          void codeburn.completeOnboarding(status.defaultEnabled).catch(() => {})
        }
      })
      .catch(() => { /* telemetry unavailable */ })
  }, [])

  // Once-per-day anonymous usage aggregate, only from the canonical view
  // (all providers, standard period, no config scope) so buckets are stable.
  // Gated to the first qualifying render per calendar day (main also dedups the
  // event). Current CLIs hand us the finished, already-bucketed snapshot and we
  // forward it verbatim; only an older CLI falls back to the renderer builder,
  // which needs an extra by-model report fetch to get the model x category cross
  // and still emits without it if that fetch fails.
  const snapshotDayRef = useRef<string | null>(null)
  useEffect(() => {
    if (!overview.data || provider !== 'all' || customRange || claudeConfigSource || scope !== 'local' || transientProject) return
    const today = localDateKey(new Date())
    if (snapshotDayRef.current === today) return
    snapshotDayRef.current = today
    const payload = overview.data
    const fromCli = payload.telemetrySnapshot
    if (fromCli && typeof fromCli === 'object') {
      trackEvent('usage_snapshot', fromCli)
      return
    }
    void (async () => {
      let modelCategories: Map<string, string> | undefined
      try {
        modelCategories = topCategoryByModel(await codeburn.getModels(period, 'all', false))
      } catch { /* degrade: emit the snapshot without per-model topCategory */ }
      trackEvent('usage_snapshot', usageSnapshotProps(payload, modelCategories))
    })()
  }, [overview.data, provider, customRange, claudeConfigSource, scope, period, transientProject])

  useEffect(() => {
    let saved: string | null = null
    try { saved = globalThis.localStorage?.getItem('codeburn.theme') ?? null } catch { /* storage can be unavailable */ }
    if (saved === 'light' || saved === 'dark') document.documentElement.setAttribute('data-theme', saved)
    // An explicit "system" choice still follows the OS; only a fresh install with no choice at
    // all defaults to light rather than to the OS setting.
    else if (saved === 'system') document.documentElement.removeAttribute('data-theme')
    else document.documentElement.setAttribute('data-theme', 'light')
  }, [])

  useEffect(() => {
    // Only the all-provider payload is authoritative for the picker. A scoped
    // payload contains just the selected provider; merging it forever also
    // leaked idle providers across period changes.
    if (!overview.data || overview.switching || provider !== 'all' || claudeConfigSource || scope !== 'local') return
    setProviderCatalog({ key: allProviderOverviewKey, entries: detectedProviderList(overview.data.current) })
  }, [allProviderOverviewKey, claudeConfigSource, overview.data, overview.switching, provider, scope])

  useEffect(() => {
    if (!overview.data || overview.switching) return
    if (overview.data.availableDevices && overview.data.availableDevices.length > 0) {
      const nextDevices = overview.data.availableDevices
      if (!codeburn.onDataChanged && knownDevices.length <= 1 && nextDevices.length > 1 && selectedDevices.length === 0) {
        const accounts = selectedAccounts.filter(a => a && a !== 'all')
        const nextScope: DeviceAccountScope = {
          devices: ['all'],
          ...(accounts.length > 0 ? { accounts } : {}),
        }
        const nextKey = overviewMemoKey(provider, period, customRange, claudeConfigSource, scope, new Date(), nextScope)
        primeStalePolledMemo(nextKey, overview.data)
      }
      setKnownDevices(nextDevices)
    }
    if (overview.data.current.accountUsage || overview.data.availableAccounts?.length) {
      linkedCatalogScope.current = overview.data.current.accountUsage ? catalogScope : null
      setKnownAccounts(overview.data.availableAccounts ?? [])
    }
  }, [overview.data, overview.switching])

  const selectedProviderEntry = useMemo(() => provider === 'all'
    ? null
    : detectedProviders.find(entry => entry.id === provider) ?? { id: provider, label: providerLabel(provider), cost: 0, idle: false },
  [detectedProviders, provider])
  const visibleProviderEntries = useMemo(() => providerCatalog.key === allProviderOverviewKey
    ? detectedProviders
    : selectedProviderEntry
      ? [selectedProviderEntry]
      : [],
  [allProviderOverviewKey, detectedProviders, providerCatalog.key, selectedProviderEntry])
  // The sweep needs only WHICH providers to warm. Their costs move on every
  // poll, so depending on the entry objects tore the prefetch effect down and
  // restarted it every cadence tick, discarding any warm still in flight and
  // re-issuing it forever on a corpus where a warm outlives the interval.
  const warmProviderIds = useMemo(
    () => visibleProviderEntries.filter(entry => !entry.idle).map(entry => entry.id).join('\u0000'),
    [visibleProviderEntries])

  useEffect(() => {
    const currency = overview.data?.currency
    if (!currency) return
    // While `switching`, `data` is a memo-served payload from a previous key that
    // may carry a STALE currency (cached before a Settings currency change): never
    // let it regress the display. Apply currency only from a freshly-resolved
    // fetch; the fresh result (switching false) re-runs this and applies the real
    // one. clearPolledMemo() on a currency mutation also purges those stale entries.
    if (overview.switching) return
    setActiveCurrency(currency)
    setCurrencyTick(tick => tick + 1)
  }, [overview.data?.currency?.code, overview.data?.currency?.rate, overview.data?.currency?.symbol, overview.switching])

  // Prefetch for millisecond switches: once the first overview has resolved,
  // quietly warm the SELECTED period's first-click reports for the active
  // provider, then that same period for the other detected providers. Only the
  // selected period: sweeping all six horizons cost ~18 CPU-seconds a minute for
  // five minutes and 2.8 GB peak on a real corpus, to pre-answer switches most
  // users never make. A period the user does select takes the ordinary on-demand
  // path (usePolled shows its loading state). The CLI's own read-cache +
  // in-flight coalescing keep it from double-spawning against a live user fetch;
  // hasPolledMemo skips any result already warm (including one warmed by a real
  // visit).
  //
  // `warmedKeys` is a session-lifetime once-per-key guard: a (provider,period)
  // memo key is marked once a usable result lands, so an effect re-run — e.g. an
  // overview poll that momentarily blanked `overview.data` — can never re-spawn
  // work already warmed. A warm that rejects or comes back partially hydrated
  // marks nothing, so a later pass retries that key. New keys (a new provider
  // id, or a period switch) still warm exactly once. Without this the prefetch
  // re-fired every poll: redundant full-history CLI parses every 30s, forever.
  // Mirror the visible overview's fetch state into a ref so the prefetch can hold
  // for a user-triggered fetch without re-arming the whole loop on each toggle.
  const prefetchSection = codeburn.onDataChanged ? section : 'overview'
  const overviewBusyRef = useRef(false)
  overviewBusyRef.current = overview.loading
  const warmedKeys = useRef<Set<string>>(new Set())
  useEffect(() => {
    // Keep this first slice local-only; combined scope has its own remote-data
    // lifecycle and must not inherit local-corpus assumptions by accident.
    if (!ready || overview.data == null || customRange || claudeConfigSource || scope !== 'local' || transientProject || prefetchSection !== 'overview') return
    let cancelled = false
    // Pending hidden-window waiters, so teardown can release them instead of
    // leaving the sweep parked on a listener forever.
    const wakeups = new Set<() => void>()
    // Hold before every warm request: while a user-triggered fetch is in flight
    // (it takes priority) and while the window is hidden (nobody is waiting on a
    // speculative result, so the sweep pauses and resumes on its own). A hidden
    // window can stay hidden for hours, so that half waits on the event rather
    // than waking the renderer every couple of seconds for nothing.
    const holdWhileBusyOrHidden = async () => {
      while (!cancelled && (overviewBusyRef.current || document.visibilityState === 'hidden')) {
        if (document.visibilityState === 'hidden') {
          await new Promise<void>(resolve => {
            const wake = () => { document.removeEventListener('visibilitychange', wake); wakeups.delete(wake); resolve() }
            document.addEventListener('visibilitychange', wake)
            wakeups.add(wake)
          })
        } else {
          await new Promise(resolve => setTimeout(resolve, PREFETCH_STAGGER_MS))
        }
      }
    }
    const warm = async () => {
      // The resident has the same exact reports. A background request would
      // bypass it, rescan every transcript and compete for the refresh lock.
      if (codeburn.onDataChanged && deviceAccountKey === 'd=all;a=' && overview.dataKey === activeOverviewKey &&
        overview.data?.desktopSessions && overview.data.desktopModels && overview.data.desktopSpendFlow) return
      const targetPeriod = period
      // The selected period's first-click reports. (Its overview needs no warm:
      // the visible poll's own result is already under that exact memo key.) The
      // queue is deliberately serial. Results use the exact section memo keys,
      // then persist through usePolled so tomorrow's launch paints them before
      // revalidation. Compare and Optimize are left out: each runs up to a minute
      // in the one FIFO serve child, so a click on any section queued behind it,
      // and their small payloads persist, so a revisit paints from the snapshot.
      const reportTargets: Array<{ key: string; load: () => Promise<unknown> }> = [
        {
          key: reportMemoKey('sessions', targetPeriod, provider, null, '', undefined, deviceAccountScope),
          load: () => fetchSessionReport(targetPeriod, provider, undefined, true, deviceAccountScope),
        },
        {
          key: reportMemoKey('spendflow', targetPeriod, provider, null, '', undefined, deviceAccountScope),
          load: () => deviceAccountScope
            ? codeburn.getSpendFlow(targetPeriod, provider, undefined, true, deviceAccountScope)
            : codeburn.getSpendFlow(targetPeriod, provider, undefined, true),
        },
        {
          key: reportMemoKey('models', targetPeriod, provider, null, 'false', undefined, deviceAccountScope),
          load: () => deviceAccountScope
            ? codeburn.getModels(targetPeriod, provider, false, undefined, true, deviceAccountScope)
            : codeburn.getModels(targetPeriod, provider, false, undefined, true),
        },
        {
          key: reportMemoKey('yield', targetPeriod, provider, null, '', undefined, deviceAccountScope),
          load: () => deviceAccountScope
            ? codeburn.getYield(targetPeriod, provider, undefined, true, deviceAccountScope)
            : codeburn.getYield(targetPeriod, provider, undefined, true),
        },
        {
          key: reportMemoKey('plans', targetPeriod, 'all', null, '', undefined, deviceAccountScope),
          load: () => deviceAccountScope
            ? codeburn.getPlans(targetPeriod, true, deviceAccountScope)
            : codeburn.getPlans(targetPeriod, true),
        },
      ]
      for (const target of reportTargets) {
        if (cancelled) break
        if (hasPolledMemo(target.key)) continue
        await holdWhileBusyOrHidden()
        // The hold has no bound (a hidden window, a busy overview), so re-test
        // both gates on the way out: never spend a heavy query on a sweep the
        // user has already abandoned, nor on a section they visited meanwhile.
        if (cancelled) break
        if (hasPolledMemo(target.key)) continue
        try {
          const configGeneration = configGenerationRef.current
          const cacheGeneration = polledMemoEpoch()
          const request = codeburn.onDataChanged ? sharedPolledRequest(target.key, target.load) : target.load()
          const requestVersion = sharedPolledVersion(target.key)
          const value = await request
          // Deliberately NOT gated on `cancelled`: the memo key names its own
          // period and provider, so a result that lands after this effect was
          // torn down is still the right answer for its own key. Only a config
          // change (new generation) makes it wrong.
          if ((!codeburn.onDataChanged || !cancelled) && configGeneration === configGenerationRef.current && cacheGeneration === polledMemoEpoch() && requestVersion === sharedPolledVersion(target.key)) primePolledMemo(target.key, value)
        } catch { /* on-demand visit will retry and surface the error */ }
        if (!cancelled) await new Promise(resolve => setTimeout(resolve, REPORT_PREFETCH_STAGGER_MS))
      }

      // Keep the current-main provider-switch contract while the shared Core
      // provider snapshot work is still held: warm the visible period for each
      // detected provider only after the higher-value report queue.
      for (const targetProvider of warmProviderIds ? warmProviderIds.split('\u0000') : []) {
        if (cancelled) break
        if (targetProvider === provider) continue
        const key = overviewMemoKey(targetProvider, period, null, null, 'local', new Date(), deviceAccountScope)
        if (warmedKeys.current.has(key) || hasPolledMemo(key)) continue
        await holdWhileBusyOrHidden()
        if (cancelled) break
        if (warmedKeys.current.has(key) || hasPolledMemo(key)) continue
        try {
          const configGeneration = configGenerationRef.current
          const cacheGeneration = polledMemoEpoch()
          const load = () => deviceAccountScope
            ? codeburn.getOverview(period, targetProvider, undefined, undefined, true, 'local', deviceAccountScope)
            : codeburn.getOverview(period, targetProvider, undefined, undefined, true)
          const request = codeburn.onDataChanged ? sharedPolledRequest(key, load) : load()
          const requestVersion = sharedPolledVersion(key)
          const value = await request
          // A result is kept, and the key marked warm, only when it is usable:
          // computed under the current config and fully hydrated. A rejection or
          // a partial parse marks nothing, so a later pass retries that key.
          if ((!codeburn.onDataChanged || !cancelled) && configGeneration === configGenerationRef.current
            && cacheGeneration === polledMemoEpoch()
            && requestVersion === sharedPolledVersion(key)
            && value.hydration?.complete !== false) {
            primePolledMemo(key, value)
            writeOverviewHeadline(key, value)
            warmedKeys.current.add(key)
          }
        } catch { /* a real provider switch will retry and surface the error */ }
        if (!cancelled) await new Promise(resolve => setTimeout(resolve, PREFETCH_STAGGER_MS))
      }
    }
    const start = setTimeout(() => { void warm() }, PREFETCH_START_DELAY_MS)
    return () => { cancelled = true; clearTimeout(start); for (const wake of [...wakeups]) wake() }
    // `overview.data == null` (a boolean) gates on first-resolution without
    // re-running every poll; the data content itself is intentionally not a dep.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, period, provider, warmProviderIds, customRange, claudeConfigSource, scope, snapshotRevision, overview.data == null, transientProject, deviceAccountKey, prefetchSection])

  const refreshVisible = useCallback(() => {
    refreshOverview()
    setRefreshToken(token => token + 1)
  }, [refreshOverview])
  const userRefresh = useCallback(() => {
    setUserRefreshToken(token => token + 1)
    refreshVisible()
  }, [refreshVisible])
  // A refresh that arrives with a navigation runs after the new section has
  // mounted, so a quota view it opens sees the bump and forces once.
  const [refreshAfterNav, setRefreshAfterNav] = useState(false)
  useEffect(() => {
    if (!refreshAfterNav) return
    setRefreshAfterNav(false)
    userRefresh()
  }, [refreshAfterNav, userRefresh])

  // A Settings action changed config that alters computed costs/currency
  // (currency/alias/plan/price-override). The electron read-cache is flushed CLI-
  // side, but the renderer's instant-switch memo still holds payloads computed
  // under the OLD config — a later provider switch would repaint the stale currency.
  // Purge the memo, then force-refresh the active view so the new values land in a
  // couple seconds (quick like the menubar) instead of at the next poll.
  const onConfigMutated = useCallback(() => {
    configGenerationRef.current++
    warmedKeys.current.clear()
    clearPolledMemo()
    clearOverviewHeadlines()
    setSnapshotRevision(revision => revision + 1)
    refreshVisible()
  }, [refreshVisible])

  // Main first, so no fetch after the cache purge can run under the old scope.
  const selectProject = useCallback((next: TransientProject | null) => {
    void codeburn.setTransientProject?.(next?.path ?? null).then(() => {
      pausePolledPersistence(next !== null)
      onTransientProject(next)
      onConfigMutated()
    }).catch(err => showToast(normalizeCliError(err).message, 'error'))
  }, [onConfigMutated, onTransientProject])

  const navigate = useCallback((next: Section, pane: SettingsPane = 'general') => {
    setSettingsPane(pane)
    commitNav({ section: next })
    trackEvent('section_view', { section: next })
  }, [commitNav])

  /** Compare periods' contribution drill-down: the same Sessions destination
   *  every other drill-through lands on, scoped to the clicked side's range
   *  and filtered to the contribution's own key. Not a union: the range moves,
   *  so any previous selection no longer describes this population. */
  const inspectContribution = useCallback((range: DateRange, dimension: 'project' | 'model', key: string) => {
    commitNav({
      section: 'sessions',
      range,
      filters: dimension === 'project' ? projectFilters(key) : modelFilters([key]),
      sessionId: null,
      visibleCount: INITIAL_VISIBLE,
    })
  }, [commitNav])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // Back/Forward in app history: the platform navigation chords (Cmd+[ /
      // Cmd+] on macOS, Alt+Left/Right elsewhere). Checked BEFORE
      // isModifierChord, which deliberately rejects Alt for layout reasons.
      const mac = isMacPlatform()
      const plainModifiers = !event.ctrlKey && !event.metaKey && !event.shiftKey
      if (mac && event.metaKey && !event.ctrlKey && !event.altKey && event.key === '[') {
        event.preventDefault()
        goBack()
        return
      }
      if (mac && event.metaKey && !event.ctrlKey && !event.altKey && event.key === ']') {
        event.preventDefault()
        goForward()
        return
      }
      if (!mac && plainModifiers && event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault()
        goBack()
        return
      }
      if (!mac && plainModifiers && event.altKey && event.key === 'ArrowRight') {
        event.preventDefault()
        goForward()
        return
      }
      if (!isModifierChord(event)) return
      const key = event.key.toLowerCase()
      if (key === '1') navigate('overview')
      else if (key === '2') navigate('sessions')
      else if (key === '3') navigate('pullRequests')
      else if (key === '4') navigate('spend')
      else if (key === '5') navigate('optimize')
      else if (key === '6') navigate('models')
      else if (key === '7') navigate('compare')
      else if (key === '9') navigate('periods')
      else if (key === '8') navigate('plans')
      else if (key === ',') navigate('settings')
      else if (key === 'r') userRefresh()
      else return
      event.preventDefault()
    }

    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [userRefresh, navigate, goBack, goForward])

  useEffect(() => codeburn.onIdeCommand?.(command => {
    if (command.refresh) setRefreshAfterNav(true)
    const patch: Partial<NavState> = {}
    if (command.section && NAV_SECTIONS.has(command.section)) patch.section = command.section as Section
    if (command.period && isPeriod(command.period)) {
      autoPeriod.current = false
      Object.assign(patch, { period: command.period, range: null, visibleCount: INITIAL_VISIBLE })
    }
    if (Object.keys(patch).length > 0) commitNav(patch)
  }), [commitNav])

  const onPeriodChange = (value: string) => {
    if (isPeriod(value)) {
      autoPeriod.current = false
      commitNav({ period: value, range: null, visibleCount: INITIAL_VISIBLE })
    }
  }

  // A Claude config scopes Claude usage only, so a non-Claude provider filter
  // would make the CLI reject the flag: reset it to 'all' first (a 'claude'
  // filter is already compatible and is left alone). Picking a config also
  // implies a device-specific view, so drop combined scope back to local.
  const onConfigSelect = (id: string) => {
    const next = id || null
    if (next && provider !== 'all' && provider !== 'claude') commitNav({ provider: 'all' })
    if (next && scope === 'combined') { setScopeState('local'); persistScope('local') }
    setClaudeConfigSource(next)
    persistConfigSource(next)
  }

  // Symmetric direction: picking a non-Claude provider while a config is
  // scoped would hit the same CLI rejection, so drop the config scope. A
  // specific provider filter is a device-specific view, so it also drops
  // combined scope back to local (combined reports unfiltered usage).
  const onProviderSelect = (value: string) => {
    if (value !== 'all' && scope === 'combined') { setScopeState('local'); persistScope('local') }
    if (claudeConfigSource && value !== 'all' && value !== 'claude') {
      setClaudeConfigSource(null)
      persistConfigSource(null)
    }
    commitNav({ provider: value })
  }

  // Re-read on config invalidation (another window can save the pane too), on a
  // manual refresh, and on every overview poll. The main process honours a hand
  // edit of app-filter.json the moment the file changes, so a renderer that only
  // re-read on its own saves kept offering Combined while buildOverviewArgs had
  // already dropped `--scope combined` — a local, filtered total under a
  // "Combined · …" headline, which is the one reading the pane must never give.
  useEffect(() => {
    let cancelled = false
    void Promise.resolve().then(() => codeburn.getProjectFilter())
      .then(filter => {
        if (cancelled) return
        const active = filter.project.length > 0 || filter.exclude.length > 0
        // reportMemoKey has no filter component, so a snapshot memoised under
        // the other scope would repaint until the next fetch lands.
        if (active !== initialProjectFiltered()) clearPolledMemo()
        setProjectFiltered(active)
        persistProjectFiltered(active)
        // The Projects pane hid the picked project: back to every project.
        if (transientProject && !projectVisible(transientProject, filter)) selectProject(null)
      })
      .catch(() => { /* an older preload has no getProjectFilter to honour */ })
    return () => { cancelled = true }
  }, [snapshotRevision, refreshToken, overview.data, transientProject, selectProject])

  // Collapse the stored preference too, so clearing the filter later starts
  // from local instead of silently restoring a combined view.
  useEffect(() => {
    if (!projectFiltered || requestedScope !== 'combined') return
    setScopeState('local')
    persistScope('local')
  }, [projectFiltered, requestedScope])

  // Combined scope reports unfiltered, all-provider usage across paired devices,
  // so switching to it resets the provider filter and Claude-config scope (which
  // the CLI would otherwise reject), mirroring the menubar's setMenubarScope.
  const onScopeChange = (value: string) => {
    const next: Scope = value === 'combined' ? 'combined' : 'local'
    if (next === 'combined') {
      if (provider !== 'all') commitNav({ provider: 'all' })
      if (claudeConfigSource) { setClaudeConfigSource(null); persistConfigSource(null) }
    }
    setScopeState(next)
    persistScope(next)
  }

  const onDevicesChange = useCallback((next: string[]) => {
    const clean = next.filter(d => d && d !== 'all')
    persistStringArray('codeburn.selectedDevices', clean)
    commitNav({ devices: clean, visibleCount: INITIAL_VISIBLE })
  }, [commitNav])

  const onToggleDevice = useCallback((deviceId: string) => {
    const current = navRef.current.devices ?? []
    const next = current.length === 1 && current[0] === deviceId ? [] : [deviceId]
    onDevicesChange(next)
  }, [onDevicesChange])

  const onAccountsChange = useCallback((next: string[]) => {
    const clean = next.filter(a => a && a !== 'all')
    persistStringArray('codeburn.selectedAccounts', clean)
    commitNav({ accounts: clean, visibleCount: INITIAL_VISIBLE })
  }, [commitNav])

  const familyMode = knownAccounts.some(row => row.id.startsWith('family:'))
  // Do not let a saved account selection hide the first model-based report.
  useEffect(() => {
    if (familyMode && selectedAccounts.some(id => !id.startsWith('family:'))) {
      onAccountsChange(selectedAccounts.filter(id => id.startsWith('family:')))
    }
  }, [familyMode, selectedAccounts, onAccountsChange])
  const claudeConfigs = overview.data?.claudeConfigs
  const providerOptions = [
    { value: 'all', label: t('shell.provider.all') },
    ...visibleProviderEntries.map(entry => ({ value: entry.id, label: entry.label, muted: entry.idle })),
  ]
  const activeProviderLabel = selectedProviderEntry?.label ?? providerLabel(provider)
  const activeConfigLabel = claudeConfigSource
    ? claudeConfigs?.options.find(option => option.id === claudeConfigSource)?.label ?? null
    : null
  const activeDevicesLabel = selectedDevices.length === 0
    ? null
    : selectedDevices.length === 1
      ? knownDevices.find(d => d.id === selectedDevices[0])?.name ?? selectedDevices[0]
      : t('shell.device.count', { count: selectedDevices.length })
  const activeAccountsLabel = selectedAccounts.length === 0
    ? null
    : selectedAccounts.length === 1
      ? knownAccounts.find(a => a.id === selectedAccounts[0])?.label ?? selectedAccounts[0]
      : t(familyMode ? 'families.count' : 'shell.account.count', { count: selectedAccounts.length })
  // Combined scope reports unfiltered all-device usage, so the caption reads
  // "Combined" in place of the (forced-'all') provider label.
  const scopeCaption = scope === 'combined' && !deviceAccountScope
    ? `${customRange ? rangeLabel(customRange) : PERIOD_LABELS[period]} · ${t('shell.scope.combined')}`
    : `${customRange ? rangeLabel(customRange) : PERIOD_LABELS[period]} · ${activeProviderLabel}${activeDevicesLabel ? ` · ${activeDevicesLabel}` : ''}${activeAccountsLabel ? ` · ${activeAccountsLabel}` : ''}${activeConfigLabel ? ` · ${activeConfigLabel}` : ''}${transientProject ? ` · ${transientProject.label ?? shortenProjectPath(transientProject.path, 2)}` : ''}`
  const refreshing = usePolledInFlight() || overview.switching || (!!visibleHeadline && overview.loading)
  // A same-key revalidation is background work once the selected complete
  // report is on screen. The footer still reflects that broader activity.
  const selectedComplete = !!selectedOverview.data && isCompleteReport(selectedOverview.data)
  const previewScopeEligible = !!codeburn.onDataChanged && provider === 'all' && !customRange && !claudeConfigSource && scope === 'local'
    && !projectFiltered && !transientProject && selectedDevices.length === 0 && selectedAccounts.length === 0
  const candidatePreview = previewScopeEligible && activeOverviewFetchedAt != null && selectedComplete && selectedOverview.dataKey === activeOverviewKey
    ? selectedOverview.data : null
  // IPC may return an existing server snapshot. Receipt time must never make
  // an older snapshot outrank a report independently verified more recently.
  const desktopSourceAt = Date.parse(candidatePreview?.generated ?? '')
  const desktopPreview = Number.isFinite(desktopSourceAt) && desktopSourceAt <= Date.now() ? candidatePreview : null
  const validTodayAsOf = (value: string | undefined): value is string => {
    if (!value) return false
    const date = new Date(value)
    return Number.isFinite(date.getTime()) && date.getTime() <= Date.now() && localDateKey(date) === generationDay
  }
  // Today rows are re-folded by the producer from calls up to an explicit
  // instant, never inferred by filtering a wider period's session rows.
  const currentTodayAsOf = desktopPreview?.desktopSessionsAsOf
  const prior = previousOverview.current
  const priorToday = prior?.scope === transitionScope && !deviceAccountScope?.devices?.some(device => device.toLowerCase() === 'all')
    ? prior.value.data : null
  const priorTodayAsOf = priorToday?.desktopTodaySessionsAsOf
  const sessionPreview = period !== 'today' && Array.isArray(desktopPreview?.desktopSessions)
    ? { key: reportMemoKey('sessions', period, provider, customRange, '', undefined, deviceAccountScope), rows: desktopPreview.desktopSessions, capturedAt: desktopSourceAt }
    : period === 'today' && Array.isArray(desktopPreview?.desktopSessions) && validTodayAsOf(currentTodayAsOf)
      ? { key: reportMemoKey('sessions', period, provider, customRange, '', undefined, deviceAccountScope), rows: desktopPreview.desktopSessions, capturedAt: Date.parse(currentTodayAsOf), asOf: currentTodayAsOf }
      : previewScopeEligible && period === 'today' && prior && Array.isArray(priorToday?.desktopTodaySessions) && validTodayAsOf(priorTodayAsOf)
        ? { key: reportMemoKey('sessions', period, provider, customRange, '', undefined, deviceAccountScope), rows: priorToday.desktopTodaySessions, capturedAt: Date.parse(priorTodayAsOf), asOf: priorTodayAsOf }
        : undefined
  const switchingView = section === 'overview'
    ? !selectedComplete && (overview.loading || overview.switching)
    : refreshing
  const selectedReportKeys = selectedReportMemoKeys(section, period, provider, customRange, activeOverviewKey, readDisabledProviders(), deviceAccountScope)
  const selectedReportTimestamps = selectedReportKeys.map(polledMemoTimestamp)
  const reportLastSuccessAt = selectedReportKeys.length > 0 && selectedReportTimestamps.every((value): value is number => value != null)
    ? Math.min(...selectedReportTimestamps)
    : null
  // The headline on screen is the generation's, so the clock describes the
  // generation. Without this the footer aged with whichever period's detail
  // payload happened to be oldest, which is not what the numbers came from.
  // A filtered view shows its own payload, never the machine-wide generation, so
  // its clock stays the report's.
  const headlineFromGeneration = !customRange
    && scope === 'local'
    && !claudeConfigSource
    && provider === 'all'
    && !projectFiltered
    && !transientProject
    && !!overview.data?.periodTotals
  const generationClock = headlineFromGeneration ? generationAt() : null
  const selectedLastSuccessAt = generationClock != null && (reportLastSuccessAt == null || generationClock > reportLastSuccessAt)
    ? generationClock
    : reportLastSuccessAt

  return (
    <Window>
      <Sidebar active={section} onNavigate={navigate} status={<StatusLine polled={transition?.value ?? selectedOverview} snapshot={visibleHeadline} />} />
      <ToastHost />
      <SplashThenNudge hasData={overview.data != null || visibleHeadline != null || sessionsBootResolved} hasError={overview.error != null && !overviewCold} />
      <div className="ct" aria-busy={switchingView}>
        <div className={switchingView ? 'switch-line on' : 'switch-line'} aria-hidden="true" />
        <UpdateBanner />
        <IndexingBanner payload={overview.degraded ?? overview.data ?? null} />
        <DailyBudgetBanner payload={overview.data ?? null} provider={provider} />
        <ErrorBoundary key={section}>
        {section === 'plans' ? (
          <Plans period={period} refreshToken={refreshToken} userRefreshToken={userRefreshToken} onNavigate={navigate} ready={ready} deviceAccountScope={familyMode ? (deviceAccountScope?.devices ? { devices: deviceAccountScope.devices } : undefined) : deviceAccountScope} localDeviceIds={knownDevices.filter(device => device.local).map(device => device.id)} deviceScope={<DevicePicker devices={knownDevices} selected={selectedDevices} onChange={onDevicesChange} />} accountScope={familyMode ? null : <AccountPicker accounts={knownAccounts} selected={selectedAccounts} onChange={onAccountsChange} />} />
        ) : section === 'settings' ? (
          <Settings period={period} refreshToken={refreshToken} userRefreshToken={userRefreshToken} onNavigate={navigate} initialPane={settingsPane} claudeConfigs={claudeConfigs} claudeConfigSource={claudeConfigSource} onConfigMutated={onConfigMutated} scope={scope} onScopeChange={onScopeChange} projectFiltered={projectFiltered} />
        ) : section === 'plugins' ? (
          <PluginsSection onNavigate={navigate} />
        ) : (
          <>
            <TopBar
              title={sectionTitles()[section]}
              canBack={history.past.length > 0}
              canForward={history.future.length > 0}
              onBack={goBack}
              onForward={goForward}
              scope={scopeCaption}
              period={period}
              onPeriodChange={onPeriodChange}
              customRange={customRange}
              onRangeSelect={range => commitNav({ range, visibleCount: INITIAL_VISIBLE })}
              provider={provider}
              providerLabel={activeProviderLabel}
              providerOptions={providerOptions}
              onProviderSelect={onProviderSelect}
              claudeConfigs={claudeConfigs}
              configSource={claudeConfigSource}
              onConfigSelect={onConfigSelect}
              deviceScope={<DevicePicker devices={knownDevices} selected={selectedDevices} onChange={onDevicesChange} />}
              accountScope={<AccountPicker accounts={knownAccounts} selected={selectedAccounts} onChange={onAccountsChange} />}
              projectScope={codeburn.ideScope
                ? <IdeScopePicker scope={codeburn.ideScope} />
                : codeburn.setTransientProject ? <ProjectScopePicker value={transientProject} onSelect={selectProject} /> : undefined}
            />
            {/* A project switch remounts the section, so no panel keeps the last project's rows. */}
            <div key={transientProject?.path ?? ''} className={motionClass('body', 'section-fade')}>
              {section === 'overview' ? (
                <>
                  {periodWaitLong && overview.loading && !selectedOverview.data && !overview.error && <div role="status">
                    {t(transition ? 'overview.snapshot.slowPeriod' : 'overview.snapshot.slowPeriodNoReturn')}{' '}
                    {transition && <button type="button" onClick={() => commitNav({ period: transition.period, range: null })}>{t('overview.snapshot.returnPeriod', { period: PERIOD_LABELS[transition.period] })}</button>}
                  </div>}
                  {transition && <div role="status">{t('overview.snapshot.switchingPeriod', { from: PERIOD_LABELS[transition.period], to: PERIOD_LABELS[period] })}</div>}
                  <div inert={!!transition}>
                    <OverviewContent period={transition?.period ?? period} provider={provider} range={transition ? null : customRange} overview={transition?.value ?? selectedOverview} onNavigate={navigate} onInvestigate={investigate} ready={ready} scope={scope} configSource={claudeConfigSource} refreshToken={refreshToken} headlineSnapshot={transition ? null : visibleHeadline}
                      snapshotDaily={codeburn.onDataChanged && dailyCoversPeriod && generation?.dailyAt === visibleHeadline?.capturedAt ? daily : undefined}
                      deviceAccountScope={deviceAccountScope} onToggleDevice={onToggleDevice} transitioning={!!transition} />
                  </div>
                </>
              ) : section === 'sessions' ? (
                // A new sort or a changed selection reorders the whole list, so
                // the pagination depth resets IN THE SAME commit — one history
                // entry, and the depth a Back/Forward restores stays whatever it
                // was when that position was committed.
                <Sessions availableAccounts={knownAccounts} onBootstrapResolved={coldTodaySessions ? onSessionsBootResolved : undefined} overviewSessions={sessionPreview} hasCompleteOverview={selectedComplete && selectedOverview.dataKey === activeOverviewKey} period={period} provider={provider} range={customRange} refreshToken={refreshToken} detectedProviders={visibleProviderEntries} onProviderChange={onProviderSelect} ready={ready || coldTodaySessions} filters={filters} onFiltersChange={next => commitNav({ filters: next, visibleCount: INITIAL_VISIBLE })} openSessionId={openSessionId} onSessionOpen={key => commitNav({ sessionId: key })} onSessionClose={() => commitNav({ sessionId: null })} sort={nav.sort as SessionSort} onSortChange={value => commitNav({ sort: value, visibleCount: INITIAL_VISIBLE })} visibleCount={nav.visibleCount} onVisibleCountChange={value => commitNav({ visibleCount: value })} deviceAccountScope={deviceAccountScope} />
              ) : section === 'pullRequests' ? (
                <PullRequestsContent overview={overview} period={period} provider={provider} range={customRange} onInvestigate={investigate} deviceAccountScope={deviceAccountScope} />
              ) : section === 'spend' ? (
                <SpendContent overviewSpendFlow={desktopPreview?.desktopSpendFlow
                  ? { key: reportMemoKey('spendflow', period, provider, customRange, '', undefined, deviceAccountScope), value: desktopPreview.desktopSpendFlow, capturedAt: desktopSourceAt }
                  : undefined} period={period} provider={provider} range={customRange} overview={overview} refreshToken={refreshToken} ready={ready} onInvestigate={investigate} deviceAccountScope={deviceAccountScope} />
              ) : section === 'optimize' ? (
                <OptimizeContent period={period} provider={provider} range={customRange} overview={overview} refreshToken={refreshToken} ready={ready} configSource={claudeConfigSource} scope={scope} deviceAccountScope={deviceAccountScope} />
              ) : section === 'models' ? (
                <Models overviewModels={Array.isArray(desktopPreview?.desktopModels)
                  ? { key: reportMemoKey('models', period, provider, customRange, 'false', undefined, deviceAccountScope), rows: desktopPreview.desktopModels, capturedAt: desktopSourceAt }
                  : undefined} period={period} provider={provider} range={customRange} refreshToken={refreshToken} onNavigate={navigate} onInvestigate={investigate} ready={ready} deviceAccountScope={deviceAccountScope} />
              ) : section === 'compare' ? (
                <Compare period={period} provider={provider} range={customRange} refreshToken={refreshToken} ready={ready} onInvestigate={investigate} deviceAccountScope={deviceAccountScope} />
              ) : section === 'periods' ? (
                <PeriodCompare provider={provider} refreshToken={refreshToken} ready={ready} onInspectContribution={inspectContribution} deviceAccountScope={deviceAccountScope} />
              ) : (
                <SectionPlaceholder title={sectionTitles()[section]} />
              )}
            </div>
          </>
        )}
        </ErrorBoundary>
        {section !== 'settings' && (
          <Hint
            items={isIdeHost() ? [] : [
              { k: shortcutLabel('1-9'), label: t('shell.hint.navigate') },
              { k: shortcutLabel(','), label: t('shell.nav.settings') },
              { k: shortcutLabel('R'), label: t('shell.action.refresh') },
            ]}
            right={<RefreshedAt lastSuccessAt={selectedLastSuccessAt} refreshing={refreshing} />}
          />
        )}
      </div>
    </Window>
  )
}

/** The footer's "refreshed Ns ago" note. The only part of the shell that needs
 *  a 1-second tick, so the tick lives here: a clock in AppMain would reconcile
 *  the whole tree — sidebar, hero, chart, heatmap, tables — 60 times a minute
 *  for a label one row wide. Props re-renders (a new lastSuccessAt) still land
 *  immediately; the interval only repaints elapsed time. The RefreshMark it
 *  renders keeps the fixed icon and screen-reader state main's footer added. */
function RefreshedAt({ lastSuccessAt, refreshing }: { lastSuccessAt: number | null; refreshing: boolean }) {
  const [, setTick] = useState(0)
  useEffect(() => {
    const id = window.setInterval(() => setTick(tick => tick + 1), 1000)
    return () => window.clearInterval(id)
  }, [])
  return <RefreshMark refreshing={refreshing} label={refreshedLabel(lastSuccessAt, refreshing, Date.now())} />
}

/** Footer refresh state. The icon is always in the DOM at a fixed 12px so the
 *  "refreshed Ns ago" text never moves between idle and in-flight, and it sits
 *  LAST in a right-anchored row so the label re-flowing never shifts it. */
function RefreshMark({ refreshing, label }: { refreshing: boolean; label: string }) {
  return (
    <>
      <span className="sr-only" role="status" aria-live="polite">{refreshing ? t('shell.status.refreshing') : ''}</span>
      <span title={t('shell.refreshedAt.explanation')}>{label}</span>
      <Icon name="refresh-cw" className={refreshing ? 'refresh-mark spinning' : 'refresh-mark'} />
    </>
  )
}

function StatusLine({ polled, snapshot }: { polled: ReturnType<typeof usePolled<MenubarPayload>>; snapshot?: ReturnType<typeof readOverviewHeadline> }) {
  if (polled.data) {
    return (
      <>
        {polled.data.current.label} <b>{formatUsd(polled.data.current.cost)}</b>
      </>
    )
  }
  if (snapshot) return <>{snapshot.label} <b>{formatUsd(snapshot.cost)}</b> · {snapshot.provisional ? `${t('overview.snapshot.dailyStatus')} · ` : ''}{t('shell.status.updating')}</>
  if (polled.error?.kind === 'not-found') return <>{t('shell.status.cliNotFound')}</>
  if (polled.loading) return <>{t('shell.status.scanning')}</>
  return <>—</>
}

function SectionPlaceholder({ title }: { title: string }) {
  return (
    <Panel title={title}>
      <EmptyNote>{t('shell.placeholder.body', { title })}</EmptyNote>
    </Panel>
  )
}

/** Honest partiality (#1110): on a cold cache the resident serve child answers
 * from the files the selected period can show and indexes the rest behind it.
 * Wording mirrors the TUI banner. Absent `hydration` means a full parse (a
 * one-shot spawn, or a CLI predating the field), so nothing is shown. */
function IndexingBanner({ payload }: { payload: MenubarPayload | null }) {
  const hydration = payload?.hydration
  if (payload?.stale) {
    return (
      <div role="status" className="stale-banner">
        {t('shell.indexing.stale')}
      </div>
    )
  }
  if (!hydration || hydration.complete || hydration.indexedFiles >= hydration.totalFiles) return null
  return (
    <div role="status" className="stale-banner">
      {t('shell.indexing.progress', { indexed: Math.min(hydration.indexedFiles, hydration.totalFiles), total: hydration.totalFiles })}
    </div>
  )
}

/** App-wide daily-budget alert: reads today's usage from the overview payload and
 * warns at >=80% / alerts at >=100% of the configured cap. Dismissible per day. */
function DailyBudgetBanner({ payload, provider }: { payload: MenubarPayload | null; provider: string }) {
  const [, bumpDismiss] = useState(0)
  const budget = readDailyBudget()
  if (!budget || !payload) return null

  // Token totals in history.daily are zeroed under a specific-provider filter
  // (only cost is per-provider), so a token cap can only be evaluated honestly on
  // the all-providers view; otherwise we'd compare usage against a false zero.
  if (budget.kind === 'tokens' && provider !== 'all') return null

  const todayKey = localDateKey(new Date())
  let dismissed: string | null = null
  try { dismissed = globalThis.localStorage?.getItem('codeburn.dailyBudget.dismissed') ?? null } catch { /* storage can be unavailable */ }
  if (dismissed === todayKey) return null

  // Today's entry may be absent when there has been no activity yet: that's 0 used.
  const entry = payload.history.daily.find(day => day.date === todayKey)
  if (budget.kind === 'tokens' && entry && ![entry.inputTokens, entry.outputTokens, entry.cacheReadTokens, entry.cacheWriteTokens].every(Number.isFinite)) return null
  const used = budget.kind === 'usd'
    ? entry?.cost ?? 0
    : entry ? entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens : 0
  const percent = (used / budget.value) * 100
  if (percent < 80) return null

  const exceeded = percent >= 100
  const spent = budget.kind === 'usd' ? formatUsd(used) : formatCompact(used)
  const cap = budget.kind === 'usd' ? formatUsd(budget.value) : formatCompact(budget.value)
  const text = exceeded
    ? t('shell.budget.exceeded', { spent, cap })
    : t('shell.budget.warning', { percent: Math.floor(percent) })

  const dismiss = () => {
    try { globalThis.localStorage?.setItem('codeburn.dailyBudget.dismissed', todayKey) } catch { /* storage can be unavailable */ }
    bumpDismiss(tick => tick + 1)
  }

  return (
    <div role="status" className={exceeded ? 'budget-banner exceeded' : 'budget-banner'}>
      <span>{text}</span>
      <button type="button" className="set-text-button" onClick={dismiss}>{t('shell.action.dismiss')}</button>
    </div>
  )
}
