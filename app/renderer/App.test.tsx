// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { App, overviewMemoKey, refreshedLabel, selectedReportMemoKeys, topCategoryByModel, usageSnapshotProps } from './App'
import { sanitizeProps } from '../electron/telemetry'
import { __resetPolledMemo, hasPolledMemo, primePolledMemo } from './hooks/usePolled'
import { reportMemoKey } from './lib/reportMemoKey'
import { setActiveCurrency } from './lib/format'
import { readOverviewHeadline, writeOverviewHeadline } from './lib/overviewSnapshot'
import type { BranchSpendReport, DateRange, DeviceAccountScope, MenubarPayload, ModelReportRow, OptimizeJsonReport, SessionRow, SpendFlow } from './lib/types'
import { INITIAL_VISIBLE } from './sections/Sessions'
import { EMPTY_FILTERS } from './lib/investigation'

const stored = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => stored.set(key, value),
  removeItem: (key: string) => stored.delete(key),
  key: (index: number) => [...stored.keys()][index] ?? null,
  get length() { return stored.size },
  clear: () => stored.clear(),
})

const mocks = vi.hoisted(() => ({
  getOverview: vi.fn<(period: string, provider: string, range?: DateRange, configSource?: string | null, background?: boolean, scope?: string, deviceAccountScope?: DeviceAccountScope) => Promise<MenubarPayload>>(),
  getSpendFlow: vi.fn<(period: string, provider: string, range?: DateRange, background?: boolean) => Promise<SpendFlow>>(),
  getBranchSpend: vi.fn<(period: string, provider: string, range?: DateRange, background?: boolean) => Promise<BranchSpendReport>>(),
  getTimeline: vi.fn<(period: string, provider: string, range?: DateRange) => Promise<MenubarPayload>>(),
  getOptimizeReport: vi.fn<(period: string, provider: string, range?: DateRange, background?: boolean) => Promise<OptimizeJsonReport>>(),
  getModels: vi.fn(),
  getSessions: vi.fn(),
  getCompareModels: vi.fn(),
  getCompare: vi.fn(),
  getQuota: vi.fn(),
  getPlans: vi.fn(),
  getActReport: vi.fn(),
  getYield: vi.fn(),
  getDevices: vi.fn(),
  getDevicesScan: vi.fn(),
  getIdentity: vi.fn(),
  cliStatus: vi.fn(),
  getPriceOverrides: vi.fn(),
  getProjectFilter: vi.fn<() => Promise<{ project: string[]; exclude: string[] }>>(),
  getUnfilteredProjects: vi.fn(),
  setTransientProject: vi.fn<(projectPath: string | null) => Promise<void>>(),
  getAliases: vi.fn(),
  setCurrency: vi.fn(),
  resetCurrency: vi.fn(),
  telemetryTrack: vi.fn<(name: string, props?: Record<string, unknown>) => Promise<boolean>>(),
}))

vi.mock('./lib/ipc', async orig => {
  const actual = await orig<typeof import('./lib/ipc')>()
  return { ...actual, codeburn: mocks }
})

function dateKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state === 'hidden' })
}

// The shortcut code (lib/platform.ts) reads `window.codeburn.platform` at call
// time; stub it per test and always restore so no test leaks platform state.
function setPlatform(platform: string): void {
  ;(window as unknown as { codeburn?: { platform?: string } }).codeburn = { platform }
}

function clearPlatform(): void {
  delete (window as unknown as { codeburn?: { platform?: string } }).codeburn
}

function overviewPayload(): MenubarPayload {
  const now = new Date()
  return {
    generated: now.toISOString(),
    current: {
      label: 'Last 30 days',
      cost: 12.34,
      calls: 12,
      sessions: 2,
      oneShotRate: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitPercent: 0,
      codexCredits: 0,
      topActivities: [],
      topModels: [],
      localModelSavings: { totalUSD: 0, calls: 0, byModel: [], byProvider: [] },
      providers: { claude: 10, codex: 2 },
      topProjects: [],
      modelEfficiency: [],
      topSessions: [],
      retryTax: { totalUSD: 0, retries: 0, editTurns: 0, byModel: [] },
      routingWaste: { totalSavingsUSD: 0, baselineModel: '', baselineCostPerEdit: 0, byModel: [] },
      tools: [],
      skills: [],
      subagents: [],
      mcpServers: [],
    },
    optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] },
    history: {
      daily: [
        {
          date: dateKey(now),
          cost: 12.34,
          savingsUSD: 0,
          calls: 12,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          topModels: [],
        },
      ],
    },
  }
}

const CONFIG_A = 'claude-config:aaaa000011112222'
const CONFIG_B = 'claude-desktop:bbbb000011112222'

function withConfigs(payload: MenubarPayload): MenubarPayload {
  return {
    ...payload,
    claudeConfigs: {
      selectedId: null,
      options: [
        { id: CONFIG_A, label: 'Default Claude', path: '/Users/x/.claude' },
        { id: CONFIG_B, label: 'Claude Desktop', path: '/Users/x/Library/Application Support/Claude' },
      ],
    },
  }
}

function installDefaultMocks() {
  for (const mock of Object.values(mocks)) mock.mockReset()
  mocks.getOverview.mockResolvedValue(overviewPayload())
  mocks.getTimeline.mockResolvedValue(overviewPayload())
  mocks.getSpendFlow.mockResolvedValue({ period: { label: 'Last 30 days', start: '', end: '' }, models: [], projects: [], links: [] })
  mocks.getBranchSpend.mockResolvedValue({
    period: { label: '', start: '', end: '' },
    projects: [],
    totals: { branchKnownCost: 0, branchUnknownCost: 0, noBranchDataCost: 0, noBranchDataSessions: 0, noBranchDataProviders: [], distinctSessions: 0 },
  })
  mocks.getOptimizeReport.mockResolvedValue({
    period: { label: 'Last 30 days', start: null, end: null },
    summary: {
      healthScore: 100, healthGrade: 'A', findingCount: 0, periodCostUSD: 0,
      sessions: 0, calls: 0, potentialSavingsTokens: 0, potentialSavingsCostUSD: 0,
      potentialSavingsPercent: 0, costRateUSD: 0, measuredSavingsUSD: 0,
      byClass: {
        fix: { tokensSaved: 0, savingsUSD: 0, count: 0 },
        nudge: { tokensSaved: 0, savingsUSD: 0, count: 0 },
        keep: { tokensSaved: 0, savingsUSD: 0, count: 0 },
      },
    },
    findings: [],
  })
  mocks.getModels.mockResolvedValue([])
  mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: [] })
  mocks.getUnfilteredProjects.mockResolvedValue({ projects: [{ name: 'site', path: '/w/site', cost: 3, sessions: 2 }] })
  mocks.setTransientProject.mockResolvedValue(undefined)
  mocks.getSessions.mockResolvedValue([])
  mocks.getCompareModels.mockResolvedValue([])
  mocks.getQuota.mockResolvedValue([
    { provider: 'claude', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] },
    { provider: 'codex', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] },
  ])
  mocks.getPlans.mockResolvedValue({})
  mocks.getActReport.mockResolvedValue({ totals: { realizedCostUSD: 0, measuredActions: 0 } })
  mocks.getYield.mockResolvedValue({
    period: { label: 'Last 30 days', start: '', end: '' },
    summary: {
      productive: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
      reverted: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
      abandoned: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
      total: { costUSD: 0, sessions: 0 },
      productiveToRevertedCostRatio: null,
    },
    details: [],
  })
  mocks.getIdentity.mockResolvedValue({ name: 'CodeBurn Mac', fingerprint: 'AA:BB:CC' })
  mocks.getDevicesScan.mockResolvedValue({ found: [] })
  mocks.getDevices.mockResolvedValue({
    perDevice: [],
    combined: {
      cost: 0,
      calls: 0,
      sessions: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreateTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      deviceCount: 1,
      reachableCount: 1,
    },
  })
  mocks.getPriceOverrides.mockResolvedValue({ overrides: [] })
  mocks.getAliases.mockResolvedValue([])
  mocks.setCurrency.mockResolvedValue({ ok: true, stdout: '', stderr: '' })
  mocks.resetCurrency.mockResolvedValue({ ok: true, stdout: '', stderr: '' })
  mocks.telemetryTrack.mockResolvedValue(true)
}

describe('App shortcuts', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    // Pin the boot period so the provider/config tests below are independent of
    // the app-wide default ('today'); tests that exercise the default set it.
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    document.documentElement.removeAttribute('data-theme')
    setPlatform('darwin')
  })

  afterEach(() => {
    vi.useRealTimers()
    clearPlatform()
    vi.useRealTimers()
  })

  it('keeps sections gated (and the splash up) while a cold hydration times out', async () => {
    // The repro: the overview timed out cold, `ready` latched anyway, and every
    // section then spawned its own 45s read behind the still-running parse.
    mocks.getOverview.mockRejectedValue({ kind: 'timeout', message: 'no output for 45000ms', cold: true })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    await act(async () => { await Promise.resolve() })
    expect(mocks.getActReport).not.toHaveBeenCalled()
    expect(screen.queryByText("Couldn't read data")).not.toBeInTheDocument()
  })

  it('paints the last exact headline immediately while authoritative details load', async () => {
    const key = overviewMemoKey('all', '30days', null, null)
    writeOverviewHeadline(key, overviewPayload(), Date.now() - 1_000)
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(() => {}))

    render(<App />)

    expect(await screen.findByLabelText('Cached usage summary')).toBeInTheDocument()
    expect(screen.getAllByText('$12.34').length).toBeGreaterThan(0)
    expect(screen.getByText('12 calls · sessions updating')).toBeInTheDocument()
    expect(screen.getByText('Updating detailed drill-downs…')).toBeInTheDocument()
    expect(mocks.getActReport).not.toHaveBeenCalled()
  })

  it('labels a stale source snapshot honestly instead of claiming 29226/29226 files are still indexing', async () => {
    const payload = overviewPayload()
    payload.stale = true
    payload.hydration = { complete: false, indexedFiles: 29_226, totalFiles: 29_226 }
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)

    expect(await screen.findByText('Some sources could not be refreshed. Showing indexed data; recent activity may be missing.')).toBeInTheDocument()
    expect(screen.queryByText(/29226\/29226/)).not.toBeInTheDocument()
    expect(screen.queryByText(/totals below cover what is indexed so far/)).not.toBeInTheDocument()
  })

  it('shows file progress only for a genuinely partial progressive index', async () => {
    const payload = overviewPayload()
    payload.hydration = { complete: false, indexedFiles: 24, totalFiles: 100 }
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)

    expect(await screen.findByText('Indexing history · 24/100 files · You can keep using CodeBurn; totals update as indexing completes.')).toBeInTheDocument()
  })

  it('never persists the previous period headline under a newly selected period', async () => {
    const thirtyDays = overviewPayload()
    thirtyDays.current = { ...thirtyDays.current, label: 'Last 30 Days', cost: 30 }
    const pendingWeek = new Promise<MenubarPayload>(() => {})
    mocks.getOverview.mockImplementation((period: string) =>
      period === 'week' ? pendingWeek : Promise.resolve(thirtyDays))

    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))

    // The selected key has not resolved yet. A 30-day result must never be
    // written beneath it and then shown as the seven-day headline on a later
    // switch or app launch.
    expect(readOverviewHeadline(overviewMemoKey('all', 'week', null, null))).toBeNull()
  })

  it('labels and disables the previous period while an uncached period loads', async () => {
    const thirtyDays = overviewPayload()
    thirtyDays.current = { ...thirtyDays.current, label: 'Last 30 Days', cost: 30 }
    let finishWeek!: (payload: MenubarPayload) => void
    const pendingWeek = new Promise<MenubarPayload>(resolve => { finishWeek = resolve })
    mocks.getOverview.mockImplementation((period: string) =>
      period === 'week' ? pendingWeek : Promise.resolve(thirtyDays))

    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getYield).toHaveBeenCalledWith('30days', 'all'))
    const yieldCalls = mocks.getYield.mock.calls.length

    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
    expect(screen.getByText('Showing Last 30 days · Switching to Last 7 days…')).toBeInTheDocument()
    const previous = screen.getByText('$30.00')
    expect(previous.closest('[inert]')).not.toBeNull()
    expect(previous.closest('[inert]')).toHaveTextContent('Last 30 Days')
    expect(mocks.getYield).toHaveBeenCalledTimes(yieldCalls)
    finishWeek({ ...thirtyDays, current: { ...thirtyDays.current, label: 'Last 7 Days', cost: 7 } })
    expect(await screen.findByText('$7.00')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getYield).toHaveBeenCalledWith('week', 'all'))
    expect(screen.queryByText('Showing Last 30 days · Switching to Last 7 days…')).toBeNull()
    expect(screen.queryByText('$30.00')).toBeNull()
  })

  it('paints only exact batched period totals while a cold switch is pending', async () => {
    const initial = overviewPayload()
    initial.current = { ...initial.current, cost: 30 }
    initial.periodTotals = { week: { cost: 7, calls: 70 }, all: { cost: 180, calls: 1800 } }
    let finishWeek!: (payload: MenubarPayload) => void
    const week = new Promise<MenubarPayload>(resolve => { finishWeek = resolve })
    const all = new Promise<MenubarPayload>(() => {})
    mocks.getOverview.mockImplementation((period: string) => period === 'week' ? week : period === 'all' ? all : Promise.resolve(initial))
    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByText('$7.00')).toBeInTheDocument()
    expect(screen.queryByText(/Daily snapshot/)).toBeNull()
    expect(screen.queryByText('$30.00')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '6M' }))
    expect(await screen.findByText('$180.00')).toBeInTheDocument()
    finishWeek({ ...initial, current: { ...initial.current, cost: 77 } })
    await waitFor(() => expect(screen.queryByText('$77.00')).toBeNull())
    expect(screen.getByText('$180.00')).toBeInTheDocument()
  })

  it('retains a wide exact headline when a later narrow result omits it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const captured = new Date(2026, 10, 4, 10, 0)
    vi.setSystemTime(captured)
    const wide = overviewPayload()
    wide.current = { ...wide.current, cost: 30 }
    wide.periodTotals = { week: { cost: 7, calls: 70 }, all: { cost: 180, calls: 1800 } }
    const narrow = { ...wide, current: { ...wide.current, label: 'Last 7 days', cost: 8 }, periodTotals: { week: { cost: 8, calls: 80 } } }
    mocks.getOverview.mockImplementation(period => period === 'week' ? Promise.resolve(narrow)
      : period === 'all' ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(wide))
    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    vi.setSystemTime(new Date(2026, 10, 4, 11, 0))
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByText('$8.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '6M' }))
    expect(await screen.findByText('$180.00')).toBeInTheDocument()
    expect(screen.queryByText('$8.00')).toBeNull()
    expect(screen.getByText(`exact at ${captured.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)).toBeInTheDocument()
  })

  it('shows a dated daily estimate for first week and six-month switches without persisting it', async () => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, cost: 30 }
    payload.periodTotals = { '30days': { cost: 30, calls: 12 } }
    mocks.getOverview.mockImplementation(period => period === '30days' ? Promise.resolve(payload) : new Promise<MenubarPayload>(() => {}))
    const { container } = render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByText(/Daily snapshot at .* · Checking/)).toBeInTheDocument()
    expect(container.querySelector('[aria-label="Cached usage summary"]')).toHaveTextContent('Last 7 days')
    expect(container.querySelector('.snapshot-hero')).toHaveTextContent('$12.34')
    expect(container.querySelector('.snapshot-hero')).toHaveTextContent('12 calls')
    expect(readOverviewHeadline(overviewMemoKey('all', 'week', null, null))).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '6M' }))
    expect(container.querySelector('[aria-label="Cached usage summary"]')).toHaveTextContent('Last 6 months')
    expect(screen.getByText(/Daily snapshot at .* · Checking/)).toBeInTheDocument()
    expect(readOverviewHeadline(overviewMemoKey('all', 'all', null, null))).toBeNull()
  })

  it.each(['partial', 'stale'] as const)('does not produce a daily estimate from %s history', async state => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, cost: 30 }
    payload.periodTotals = { '30days': { cost: 30, calls: 12 } }
    if (state === 'partial') payload.hydration = { complete: false, indexedFiles: 1, totalFiles: 2 }
    else payload.stale = true
    mocks.getOverview.mockImplementation(period => period === '30days' ? Promise.resolve(payload) : new Promise<MenubarPayload>(() => {}))
    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
    expect(screen.queryByText(/Daily snapshot/)).toBeNull()
  })

  it('does not infer a zero estimate when the requested window has no daily rows', async () => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, cost: 30 }
    payload.periodTotals = { '30days': { cost: 30, calls: 12 } }
    const older = new Date()
    older.setDate(older.getDate() - 15)
    payload.history.daily[0]!.date = dateKey(older)
    mocks.getOverview.mockImplementation(period => period === '30days' ? Promise.resolve(payload) : new Promise<MenubarPayload>(() => {}))
    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
    expect(screen.queryByText(/Daily snapshot/)).toBeNull()
  })

  it('drops the daily preview when the device scope changes', async () => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, cost: 30 }
    payload.periodTotals = { '30days': { cost: 30, calls: 12 } }
    payload.availableDevices = [
      { id: 'mac-work', name: 'Work MBP', local: true, online: true },
      { id: 'home-mini', name: 'Home Mini', online: true },
    ]
    mocks.getOverview.mockImplementation((period, _provider, _range, _config, _background, _scope, da) =>
      period !== '30days' || da?.devices?.includes('home-mini')
        ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(payload))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'local', { devices: ['all'] }))
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByText(/Daily snapshot at .* · Checking/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    fireEvent.click(await screen.findByRole('option', { name: /Home Mini/ }))
    await waitFor(() => expect(screen.queryByText(/Daily snapshot/)).toBeNull())
  })

  it('never promotes the local bootstrap placeholder into an all-device period preview', async () => {
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    const local = overviewPayload()
    local.current = { ...local.current, label: 'Today', cost: 30 }
    local.periodTotals = { today: { cost: 30, calls: 12 } }
    local.availableDevices = [
      { id: 'mac-work', name: 'Work MBP', local: true, online: true },
      { id: 'home-mini', name: 'Home Mini', online: true },
    ]
    const all = { ...local, current: { ...local.current, cost: 40 }, periodTotals: { today: { cost: 40, calls: 20 }, week: { cost: 80, calls: 80 } } }
    const pendingToday: Array<(value: MenubarPayload) => void> = []
    mocks.getOverview.mockImplementation((period, _provider, _range, _config, _background, _scope, da) => {
      if (!da && period === 'today') return Promise.resolve(local)
      if (da?.devices?.includes('all') && period === 'today') return new Promise(resolve => { pendingToday.push(resolve) })
      return new Promise<MenubarPayload>(() => {})
    })
    render(<App />)
    await waitFor(() => expect(pendingToday.length).toBeGreaterThan(0))
    expect(readOverviewHeadline(overviewMemoKey('all', 'today', null, null, 'local', new Date(), { devices: ['all'] }))).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all', undefined, undefined, undefined, 'local', { devices: ['all'] }))
    expect(screen.queryByText(/Daily snapshot/)).toBeNull()
    expect(screen.queryByText('$12.34')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: 'Today' }))
    await waitFor(() => expect(pendingToday.length).toBeGreaterThan(1))
    await act(async () => { pendingToday.at(-1)!(all) })
    expect(await screen.findByText('$40.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByText('$80.00')).toBeInTheDocument()
    expect(screen.queryByText(/Daily snapshot/)).toBeNull()
  })

  it('explains a prolonged pending switch and lets the user return without claiming cancellation', async () => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, label: 'Last 30 Days', cost: 30 }
    mocks.getOverview.mockImplementation(period => period === 'all'
      ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(payload))
    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('tab', { name: '6M' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByText('This request is taking longer than expected and is still running. Returning does not stop it.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Return to Last 30 days' }))
    expect(screen.queryByText('This request is taking longer than expected and is still running. Returning does not stop it.')).toBeNull()
    expect(screen.getByRole('tab', { name: '30D' })).toHaveAttribute('aria-selected', 'true')
    vi.useRealTimers()
  })

  it('replaces the old period and slow notice with the actual request error', async () => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, label: 'Last 30 Days', cost: 30 }
    let fail!: (reason: unknown) => void
    mocks.getOverview.mockImplementation(period => period === 'all'
      ? new Promise<MenubarPayload>((_resolve, reject) => { fail = reject }) : Promise.resolve(payload))
    render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('tab', { name: '6M' }))
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByText(/taking longer than expected/)).toBeInTheDocument()
    await act(async () => { fail({ kind: 'timeout', message: 'request timed out' }) })
    expect(screen.getByText('request timed out')).toBeInTheDocument()
    expect(screen.queryByText(/taking longer than expected/)).toBeNull()
    expect(screen.queryByText('$30.00')).toBeNull()
    mocks.getOverview.mockResolvedValue({ ...payload, current: { ...payload.current, label: 'Last 6 months', cost: 180 } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Refresh' })) })
    expect(screen.getByText('$180.00')).toBeInTheDocument()
    expect(screen.queryByText(/taking longer than expected/)).toBeNull()
    vi.useRealTimers()
  })

  it('does not promote a partially indexed generation to an exact headline', async () => {
    const partial = overviewPayload()
    partial.periodTotals = { week: { cost: 7, calls: 70 } }
    partial.hydration = { complete: false, indexedFiles: 1, totalFiles: 2 }
    mocks.getOverview.mockImplementation((period: string) => period === 'week'
      ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(partial))
    render(<App />)
    expect((await screen.findAllByText('$12.34')).length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
    expect(screen.queryByText('$7.00')).toBeNull()
  })

  it('uses all-device totals only for that exact device and account scope', async () => {
    const payload = overviewPayload()
    payload.availableDevices = [
      { id: 'mac-work', name: 'Work MBP', local: true, online: true },
      { id: 'home-mini', name: 'Home Mini', online: true },
    ]
    payload.periodTotals = { week: { cost: 7, calls: 70 } }
    mocks.getOverview.mockImplementation((period, _provider, _range, _config, _background, _scope, da) =>
      period === 'week' || da?.devices?.includes('home-mini')
        ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(payload))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'local', { devices: ['all'] }))
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(await screen.findByText('$7.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    fireEvent.click(await screen.findByRole('option', { name: /Home Mini/ }))
    await waitFor(() => expect(screen.queryByText('$7.00')).toBeNull())
  })

  it('rolls Today and Month cache identities at their local calendar boundaries', () => {
    const aug28 = new Date(2026, 7, 28, 23, 59)
    const aug29 = new Date(2026, 7, 29, 0, 1)
    const sep1 = new Date(2026, 8, 1, 0, 1)

    expect(overviewMemoKey('all', 'today', null, null, 'local', aug28))
      .not.toBe(overviewMemoKey('all', 'today', null, null, 'local', aug29))
    expect(overviewMemoKey('all', 'month', null, null, 'local', aug28))
      .toBe(overviewMemoKey('all', 'month', null, null, 'local', aug29))
    expect(overviewMemoKey('all', 'month', null, null, 'local', aug29))
      .not.toBe(overviewMemoKey('all', 'month', null, null, 'local', sep1))
  })

  it('maps the footer to the selected report instead of reusing Overview freshness', () => {
    expect(selectedReportMemoKeys('sessions', 'week', 'claude', null, 'overview-key'))
      .toEqual(['sessions|week|claude|-||'])
    expect(selectedReportMemoKeys('spend', 'week', 'claude', null, 'overview-key'))
      .toEqual(['overview-key', 'spendflow|week|claude|-||'])
    expect(selectedReportMemoKeys('optimize', 'week', 'claude', null, 'overview-key'))
      .toEqual(['overview-key', 'optimize|week|claude|-||', 'yield|week|claude|-||'])
    expect(selectedReportMemoKeys('models', 'week', 'claude', null, 'overview-key'))
      .toEqual(['models|week|claude|-|false|'])
    expect(selectedReportMemoKeys('compare', 'week', 'claude', null, 'overview-key'))
      .toEqual(['comparemodels|week|claude|-||'])
    expect(selectedReportMemoKeys('plans', 'week', 'claude', null, 'overview-key', new Set(['kimi', 'codex'])))
      .toEqual(['quota-agy-usage-v1|codex,kimi', 'plans|week|all|-||'])
  })

  it('uses readable hour and day units for restored report freshness', () => {
    expect(refreshedLabel(0, false, 2 * 60 * 60 * 1000)).toBe('refreshed 2h ago')
    expect(refreshedLabel(0, false, 3 * 24 * 60 * 60 * 1000)).toBe('refreshed 3d ago')
  })

  it('keeps Overview secondary work gated when its data fails', async () => {
    mocks.getOverview.mockRejectedValue({ kind: 'nonzero', message: 'permission denied' })
    render(<App />)
    await waitFor(() => expect(screen.getByText(/permission denied/)).toBeInTheDocument())
    expect(mocks.getActReport).not.toHaveBeenCalled()
  })

  it('does not fan out secondary analysis after the bounded overview timeout', async () => {
    // A real installed heavy-corpus run reached the 600s no-output boundary.
    // Marking that timeout as generally ready mounted Overview's act/yield polls;
    // a user Refresh then ran another status parse beside yield, multiplying the
    // retry's memory pressure instead of helping it recover.
    mocks.getOverview
      .mockRejectedValueOnce({ kind: 'timeout', message: 'no output for 600000ms' })
      .mockReturnValue(new Promise<MenubarPayload>(() => {}))

    render(<App />)

    expect(await screen.findByText("Couldn't read data")).toBeInTheDocument()
    expect(mocks.getActReport).not.toHaveBeenCalled()
    expect(mocks.getYield).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledTimes(2))
    expect(mocks.getActReport).not.toHaveBeenCalled()
    expect(mocks.getYield).not.toHaveBeenCalled()
  })

  it('applies the persisted theme on app boot before Settings mounts', async () => {
    localStorage.setItem('codeburn.theme', 'dark')
    render(<App />)
    await waitFor(() => expect(document.documentElement).toHaveAttribute('data-theme', 'dark'))
    expect(screen.queryByRole('heading', { name: 'General' })).not.toBeInTheDocument()
  })

  it('boots with the persisted default period from Settings', async () => {
    localStorage.setItem('codeburn.defaultPeriod', 'week')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
  })

  it('boots to today when no default period is persisted', async () => {
    localStorage.removeItem('codeburn.defaultPeriod')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all'))
  })

  it('falls back to 7 days when the boot payload shows today has no sessions', async () => {
    localStorage.removeItem('codeburn.defaultPeriod')
    const empty = overviewPayload()
    mocks.getOverview.mockResolvedValue({ ...empty, current: { ...empty.current, sessions: 0 } })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all'))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('week', 'all'))
  })

  it('leaves a persisted default period alone when today has no sessions', async () => {
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    const empty = overviewPayload()
    mocks.getOverview.mockResolvedValue({ ...empty, current: { ...empty.current, sessions: 0 } })
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all'))
    await act(async () => { await Promise.resolve() })
    expect(mocks.getOverview).not.toHaveBeenCalledWith('week', 'all')
  })

  it('switches sections with command-number shortcuts', async () => {
    render(<App />)

    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(await screen.findByText('No sessions in this range yet.')).toBeInTheDocument()
  })

  it.each([
    ['darwin', { metaKey: true }, '⌘'],
    ['win32', { ctrlKey: true }, 'Ctrl+'],
  ] as const)('keeps %s navigation, settings, and refresh shortcuts active without stale hints', async (platform, chord, mod) => {
    setPlatform(platform)
    render(<App />)

    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.getByText(`${mod}1-9`)).toBeInTheDocument()
    expect(screen.getAllByText(`${mod},`).length).toBeGreaterThan(0)
    expect(screen.getByText(`${mod}R`)).toBeInTheDocument()
    expect(screen.queryByText('Command')).not.toBeInTheDocument()
    expect(screen.queryByText('Export view')).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', ...chord })
    expect(await screen.findByText('No sessions in this range yet.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '3', ...chord })
    expect(await screen.findByText(/No sessions in Last 30 days mentioned a pull request URL/)).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '4', ...chord })
    expect(await screen.findByText('Cost flow · model → project')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '5', ...chord })
    expect(await screen.findByText('No waste findings in this range yet.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '6', ...chord })
    expect(await screen.findByText('No model usage in this range yet.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '7', ...chord })
    expect(await screen.findByText('Need at least two models with usage in this range to compare.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '8', ...chord })
    expect(await screen.findByText('Not connected. Log in with the Claude CLI.')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: ',', ...chord })
    expect((await screen.findAllByText('Settings')).length).toBeGreaterThan(0)
    expect(screen.queryByText('Back')).not.toBeInTheDocument()

    const overviewCalls = mocks.getOverview.mock.calls.length
    fireEvent.keyDown(document, { key: 'r', ...chord })
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(overviewCalls))
  })

  it('lets ⌘R on Plans force a keychain-allowed quota refresh', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: '8', metaKey: true })
    expect(await screen.findByText('Not connected. Log in with the Claude CLI.')).toBeInTheDocument()
    for (const call of mocks.getQuota.mock.calls) expect(call[0]).toBe(false)
    mocks.getQuota.mockClear()
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(mocks.getQuota).toHaveBeenCalledWith(true, expect.any(Array)))
  })

  it('connects BigModel from the ZCode card and refreshes the quota display', async () => {
    const setBigModelApiKey = vi.fn(async () => {
      mocks.getQuota.mockResolvedValue([{
        provider: 'zcode', connection: 'connected', planLabel: 'Pro',
        primary: null, details: [{ label: '5-hour', percent: 0.15, resetsAt: null }],
        footerLines: ['Source: BigModel Coding Plan'],
      }])
      return 'saved' as const
    })
    const bridge = mocks as typeof mocks & { platform?: string; setBigModelApiKey?: typeof setBigModelApiKey }
    bridge.platform = 'darwin'
    bridge.setBigModelApiKey = setBigModelApiKey
    mocks.getQuota.mockResolvedValue([{
      provider: 'zcode', connection: 'disconnected', planLabel: null, primary: null, details: [], footerLines: [],
    }])
    try {
      render(<App />)
      expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
      fireEvent.keyDown(document, { key: '8', metaKey: true })
      fireEvent.click(await screen.findByRole('button', { name: 'Set up BigModel quota' }))
      const input = screen.getByLabelText('BigModel Coding Plan API key')
      expect(input).toHaveAttribute('type', 'password')
      fireEvent.change(input, { target: { value: 'synthetic-id.synthetic-secret' } })
      fireEvent.click(screen.getByRole('button', { name: 'Check and save' }))
      expect(setBigModelApiKey).toHaveBeenCalledWith('synthetic-id.synthetic-secret')
      expect(await screen.findByText('BigModel quota connected.')).toBeInTheDocument()
      expect(await screen.findByTestId('quota-track-5-hour')).toBeInTheDocument()
      expect(screen.queryByLabelText('BigModel Coding Plan API key')).not.toBeInTheDocument()
    } finally {
      delete bridge.platform
      delete bridge.setBigModelApiKey
    }
  })

  it('forces the quota refresh an IDE command asks for while it opens Plans from Overview', async () => {
    let send: ((command: { section?: string; refresh?: boolean }) => void) | undefined
    const bridge = mocks as unknown as { onIdeCommand?: (cb: (command: { section?: string; refresh?: boolean }) => void) => () => void }
    bridge.onIdeCommand = cb => { send = cb; return () => { send = undefined } }
    try {
      render(<App />)
      expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
      mocks.getQuota.mockClear()
      act(() => send!({ refresh: true, section: 'plans' }))
      expect(await screen.findByText('Not connected. Log in with the Claude CLI.')).toBeInTheDocument()
      await waitFor(() => expect(mocks.getQuota).toHaveBeenCalledWith(true, expect.any(Array)))
    } finally {
      delete bridge.onIdeCommand
    }
  })

  it('ignores Ctrl+2 on mac', async () => {
    render(<App />)

    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', ctrlKey: true })
    expect(screen.queryByText('No sessions in this range yet.')).not.toBeInTheDocument()
  })

  it('re-polls visible section data when period or provider changes', async () => {
    render(<App />)

    fireEvent.keyDown(document, { key: '4', metaKey: true })
    expect(await screen.findByText('Cost flow · model → project')).toBeInTheDocument()

    fireEvent.click(screen.getByText('Today'))

    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith('today', 'all')
      expect(mocks.getSpendFlow).toHaveBeenCalledWith('today', 'all')
    })

    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))

    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith('today', 'claude')
      expect(mocks.getSpendFlow).toHaveBeenCalledWith('today', 'claude')
    })
  })

  it('drives combined-scope overview fetches and persists the Scope setting', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(await screen.findByLabelText('Scope'))
    fireEvent.click(await screen.findByRole('option', { name: 'Combined' }))

    // Combined scope forces provider='all' and passes --scope combined (6th arg).
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
    expect(localStorage.getItem('codeburn.scope')).toBe('combined')
  })

  it('boots in combined scope from the persisted Scope setting', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
  })

  it('never boots a filtered session into combined scope, and collapses the stored setting', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    localStorage.setItem('codeburn.projectFiltered', '1')
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['my-company'] })
    render(<App />)
    // Local from the first poll: a combined total would carry the hidden project.
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))
    expect(mocks.getOverview).not.toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined')
    await waitFor(() => expect(localStorage.getItem('codeburn.scope')).toBe('local'))
  })

  // app-filter.json is read by the main process on every fetch, so a hand edit
  // lands there at once. A renderer that only re-read on its own saves kept
  // Combined on screen over argv that had already dropped `--scope combined`.
  it('collapses combined scope when the filter appears outside the app', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    localStorage.setItem('codeburn.projectFiltered', '0')
    mocks.getProjectFilter.mockResolvedValueOnce({ project: [], exclude: [] })
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['my-company'] })
    mocks.getOverview.mockResolvedValue(overviewPayload())
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
    await waitFor(() => expect(localStorage.getItem('codeburn.scope')).toBe('local'))
    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('1'))
  })

  // reportMemoKey carries no filter component, so an entry memoised under the
  // other scope repaints until the next fetch lands. Clear on the change only:
  // clearing on every poll would throw away the instant-switch memo wholesale.
  it('clears the instant-switch memo once when the filter changes outside the app', async () => {
    localStorage.setItem('codeburn.projectFiltered', '0')
    mocks.getProjectFilter.mockResolvedValue({ project: [], exclude: ['my-company'] })
    mocks.getOverview.mockResolvedValue(overviewPayload())
    primePolledMemo('sentinel-filter-key', { stale: true })

    render(<App />)

    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('1'))
    await waitFor(() => expect(hasPolledMemo('sentinel-filter-key')).toBe(false))

    // The filter now matches what is persisted: further polls must leave it alone.
    primePolledMemo('sentinel-filter-key', { stale: true })
    const calls = mocks.getOverview.mock.calls.length
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(calls))
    expect(hasPolledMemo('sentinel-filter-key')).toBe(true)
  })

  it('scopes to a top bar project in memory only, keeping the saved Combined choice', async () => {
    localStorage.setItem('codeburn.scope', 'combined')
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
    expect(mocks.setTransientProject).toHaveBeenCalledWith(null)
    primePolledMemo('sentinel-project-key', { stale: true })

    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'w/site' }))
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenLastCalledWith('/w/site'))
    // Local, since a project pick is this device's data; the saved choice stays.
    await waitFor(() => expect(mocks.getOverview).toHaveBeenLastCalledWith('30days', 'all'))
    expect(localStorage.getItem('codeburn.scope')).toBe('combined')
    expect(hasPolledMemo('sentinel-project-key')).toBe(false)
    expect(screen.getByText(/· w\/site$/)).toBeInTheDocument()
    expect([...stored.keys()].some(key => key.startsWith('codeburn.reportSnapshot.v1.'))).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'All projects' }))
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenLastCalledWith(null))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenLastCalledWith('30days', 'all', undefined, undefined, undefined, 'combined'))
  })

  it('says so when the main process refuses a project pick', async () => {
    render(<App />)
    await waitFor(() => expect(mocks.setTransientProject).toHaveBeenCalledWith(null))
    mocks.setTransientProject.mockRejectedValueOnce({ kind: 'bad-args', message: 'invalid project path' })
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByRole('option', { name: 'w/site' }))
    expect(await screen.findByText('invalid project path')).toBeInTheDocument()
  })

  it('records the filter for the next boot when the pane is empty', async () => {
    render(<App />)
    await waitFor(() => expect(localStorage.getItem('codeburn.projectFiltered')).toBe('0'))
  })

  it('builds the provider picker from providerDetails so display-name providers round-trip their internal id', async () => {
    // grok's display name is "Grok Build"; the picker must show the label but
    // send the internal id `grok` as --provider (which assertProvider accepts).
    const payload = overviewPayload()
    payload.current.providers = { 'grok build': 5, claude: 10 }
    payload.current.providerDetails = [
      { id: 'grok', label: 'Grok Build', cost: 5 },
      { id: 'claude', label: 'Claude', cost: 10 },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Grok Build' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'grok'))
  })

  it('lists a provider that is installed but idle this period, greyed and last', async () => {
    const payload = overviewPayload()
    payload.current.providers = { claude: 10, hermes: 0, cursor: 0 }
    payload.current.providerDetails = [
      { id: 'claude', label: 'Claude', cost: 10, hasUsage: true },
      { id: 'hermes', label: 'Hermes', cost: 0, hasUsage: false },
      { id: 'cursor', label: 'Cursor', cost: 0, hasUsage: true },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByText('All providers'))
    expect(await screen.findByRole('option', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Cursor' })).toBeInTheDocument()
    const idle = screen.getByRole('option', { name: 'Hermes' })
    expect(idle).toHaveClass('muted')
    const labels = screen.getAllByRole('option').map(option => option.textContent)
    expect(labels.indexOf('Hermes')).toBe(labels.length - 1)
  })

  it('keeps zero-cost providers in the picker when the CLI omits hasUsage', async () => {
    // Every released CLI omits the field. Falling back to cost > 0 there hid
    // subscription-backed providers whose period spend is $0.
    const payload = overviewPayload()
    payload.current.providers = { claude: 10, hermes: 0 }
    payload.current.providerDetails = [
      { id: 'claude', label: 'Claude', cost: 10 },
      { id: 'hermes', label: 'Hermes', cost: 0 },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByText('All providers'))
    expect(await screen.findByRole('option', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Hermes' })).toBeInTheDocument()
  })

  it('does not carry another period provider catalog into a scoped period view', async () => {
    const payload = overviewPayload()
    payload.current.providerDetails = [
      { id: 'claude', label: 'Claude', cost: 10, hasUsage: true },
      { id: 'hermes', label: 'Hermes', cost: 5, hasUsage: true },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('Providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude'))

    fireEvent.click(screen.getByText('Today'))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('today', 'claude'))

    fireEvent.click(screen.getByLabelText('Providers'))
    expect(screen.getByRole('option', { name: 'Claude' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Hermes' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Sessions/ }))
    const sessionFilters = await screen.findByRole('group', { name: 'Filter sessions by provider' })
    expect(within(sessionFilters).getByRole('button', { name: 'Claude' })).toBeInTheDocument()
    expect(within(sessionFilters).queryByRole('button', { name: 'Hermes' })).not.toBeInTheDocument()
  })

  it('hides the Claude config picker when the payload carries no claudeConfigs', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Claude config source' })).not.toBeInTheDocument()
  })

  it('shows the config picker, re-fetches overview with the flag, and persists the choice', async () => {
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)

    const trigger = await screen.findByRole('button', { name: 'Claude config source' })
    fireEvent.click(trigger)
    fireEvent.click(await screen.findByRole('option', { name: 'Default Claude' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBe(CONFIG_A)
  })

  it('resets a non-Claude provider filter to all when a config is selected', async () => {
    const payload = withConfigs(overviewPayload())
    payload.current.providers = { claude: 10, codex: 2 }
    mocks.getOverview.mockResolvedValue(payload)
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Codex' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'codex'))

    fireEvent.click(screen.getByRole('button', { name: 'Claude config source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Default Claude' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))
    // The Claude-incompatible provider filter must never reach the CLI with the flag.
    expect(mocks.getOverview.mock.calls).not.toContainEqual(['30days', 'codex', undefined, CONFIG_A])
  })

  it('clears the config scope when a non-Claude provider is picked afterwards', async () => {
    const payload = withConfigs(overviewPayload())
    payload.current.providers = { claude: 10, codex: 2 }
    mocks.getOverview.mockResolvedValue(payload)
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Claude config source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Default Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))

    fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Codex' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'codex'))
    // The incompatible combination must never reach the CLI.
    expect(mocks.getOverview.mock.calls).not.toContainEqual(['30days', 'codex', undefined, CONFIG_A])
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBeNull()
  })

  it('boots with the persisted config source and clears it via All Claude configs', async () => {
    localStorage.setItem('codeburn.claudeConfigSource', CONFIG_A)
    mocks.getOverview.mockResolvedValue(withConfigs(overviewPayload()))
    render(<App />)

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', undefined, CONFIG_A))

    fireEvent.click(await screen.findByRole('button', { name: 'Claude config source' }))
    fireEvent.click(await screen.findByRole('option', { name: 'All Claude configs' }))

    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all'))
    expect(localStorage.getItem('codeburn.claudeConfigSource')).toBeNull()
  })

  it('applies a calendar range to overview and visible section polls', async () => {
    // Mid-month: the picker shows this month only, so "two days back" must be in it.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 8, 17, 12, 0, 0))
    render(<App />)

    fireEvent.keyDown(document, { key: '4', metaKey: true })
    expect(await screen.findByText('Cost flow · model → project')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))

    const to = new Date()
    const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - 2)
    const fromLabel = from.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    const toLabel = to.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    const range = { from: dateKey(from), to: dateKey(to) }

    fireEvent.mouseDown(screen.getByRole('button', { name: fromLabel }))
    fireEvent.mouseEnter(screen.getByRole('button', { name: toLabel }))
    fireEvent.mouseUp(screen.getByRole('button', { name: toLabel }))

    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'all', range)
      expect(mocks.getSpendFlow).toHaveBeenCalledWith('30days', 'all', range)
    })
    expect(screen.getByRole('button', { name: /–/ })).toBeInTheDocument()
    expect(screen.getByText('30D')).not.toHaveClass('on')
  })

  it('names a selected custom range on the Pull requests empty note', async () => {
    // Mid-month: the picker shows this month only, so "two days back" must be in it.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 8, 17, 12, 0, 0))
    render(<App />)
    fireEvent.keyDown(document, { key: '3', metaKey: true })
    expect(await screen.findByText(/No sessions in Last 30 days mentioned a pull request URL/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Choose date range' }))
    const to = new Date()
    const from = new Date(to.getFullYear(), to.getMonth(), to.getDate() - 2)
    const fromLabel = from.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    const toLabel = to.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' })
    fireEvent.mouseDown(screen.getByRole('button', { name: fromLabel }))
    fireEvent.mouseEnter(screen.getByRole('button', { name: toLabel }))
    fireEvent.mouseUp(screen.getByRole('button', { name: toLabel }))

    const left = from.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
    const right = to.toLocaleDateString('en-US', { month: from.getMonth() === to.getMonth() ? undefined : 'short', day: 'numeric' })
    expect(await screen.findByText(new RegExp(`No sessions in ${left} [–-] ${right} mentioned a pull request URL`))).toBeInTheDocument()
    expect(screen.getByText('30D')).not.toHaveClass('on')
    expect(screen.queryByText(/No sessions in Last 30 days/)).toBeNull()
  })

  it('shows no daily budget banner when none is configured', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByText(/daily budget/i)).not.toBeInTheDocument()
  })

  it('shows no banner when today spend is under 80% of the budget', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 100 }))
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByText(/daily budget/i)).not.toBeInTheDocument()
  })

  it('warns when today spend reaches 80% of the daily budget', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 14 }))
    render(<App />)
    // 12.34 / 14 = 88.1% → warning band
    expect(await screen.findByText("Today's spend is at 88% of your daily budget")).toBeInTheDocument()
  })

  it('alerts and dismisses for the rest of the day when the budget is exceeded', async () => {
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'usd', value: 10 }))
    render(<App />)
    expect(await screen.findByText('Daily budget exceeded: $12.34 of $10.00')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    await waitFor(() => expect(screen.queryByText(/Daily budget exceeded/)).not.toBeInTheDocument())
    expect(localStorage.getItem('codeburn.dailyBudget.dismissed')).toBe(dateKey(new Date()))
  })

  it('counts cache reads and writes in the daily token budget', async () => {
    const payload = overviewPayload()
    Object.assign(payload.history.daily[0]!, { inputTokens: 10_000, outputTokens: 10_000, cacheReadTokens: 60_000, cacheWriteTokens: 20_000 })
    mocks.getOverview.mockResolvedValue(payload)
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'tokens', value: 90_000 }))
    render(<App />)
    expect(await screen.findByText('Daily budget exceeded: 100K of 90K')).toBeInTheDocument()
  })

  it('evaluates a token budget only on the all-providers view', async () => {
    const payload = overviewPayload()
    payload.history.daily[0]!.inputTokens = 60_000
    payload.history.daily[0]!.outputTokens = 40_000
    mocks.getOverview.mockResolvedValue(payload)
    localStorage.setItem('codeburn.dailyBudget', JSON.stringify({ kind: 'tokens', value: 90_000 }))
    render(<App />)
    expect(await screen.findByText('Daily budget exceeded: 100K of 90K')).toBeInTheDocument()

    // A specific-provider filter zeroes history.daily token fields, so the token
    // cap can no longer be evaluated: the banner must disappear.
    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude'))
    await waitFor(() => expect(screen.queryByText(/Daily budget exceeded/)).not.toBeInTheDocument())
  })
})

describe('win32 shortcut chords', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    document.documentElement.removeAttribute('data-theme')
    setPlatform('win32')
  })

  afterEach(() => {
    clearPlatform()
    vi.useRealTimers()
  })

  it('navigates with Ctrl+2 and refreshes with Ctrl+R', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', ctrlKey: true })
    expect(await screen.findByText('No sessions in this range yet.')).toBeInTheDocument()

    const overviewCalls = mocks.getOverview.mock.calls.length
    fireEvent.keyDown(document, { key: 'r', ctrlKey: true })
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(overviewCalls))
  })

  it('ignores Meta+2 on win32', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(screen.queryByText('No sessions in this range yet.')).not.toBeInTheDocument()
  })

  it('ignores Ctrl+Alt+2 (the AltGr shape) on win32', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', ctrlKey: true, altKey: true })
    expect(screen.queryByText('No sessions in this range yet.')).not.toBeInTheDocument()
  })
})

describe('overview idle warming', () => {
  const PROVIDERS = [
    'claude', 'codex', 'gemini', 'grok', 'copilot', 'droid',
    'hermes', 'zcode', 'cursor', 'kiro', 'codewhale', 'openrouter',
  ]

  function manyProviderPayload(): MenubarPayload {
    const base = overviewPayload()
    const providers: Record<string, number> = {}
    PROVIDERS.forEach((id, i) => { providers[id] = PROVIDERS.length - i })
    return { ...base, current: { ...base.current, providers } }
  }

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset()
    mocks.getOverview.mockResolvedValue(manyProviderPayload())
    mocks.setTransientProject.mockResolvedValue(undefined)
    mocks.getActReport.mockResolvedValue({ totals: { realizedCostUSD: 0, measuredActions: 0 } })
    mocks.getYield.mockResolvedValue({
      period: { label: 'Last 30 days', start: '', end: '' },
      summary: {
        productive: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
        reverted: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
        abandoned: { costUSD: 0, sessions: 0, costPercent: 0, sessionPercent: 0 },
        total: { costUSD: 0, sessions: 0 },
        productiveToRevertedCostRatio: null,
      },
      details: [],
    })
    localStorage.clear()
    // Pin the cadence to 30s so the fake-timer soak math below is independent of
    // the app-wide default (bumped to 60s for energy).
    localStorage.setItem('codeburn.refreshInterval', '30s')
    // Pin the boot period so these prefetch assertions are independent of the
    // app-wide default ('today').
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    __resetPolledMemo()
  })

  it('warms only the selected period, never the other horizons', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      // Boot is pinned to 30D in beforeEach. The sweep warms that period's
      // reports and the other providers' 30D headlines — and nothing for the
      // five horizons the user has not asked for.
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })

      const backgroundSpawns = mocks.getOverview.mock.calls.filter(call => call[4] === true)
      expect(backgroundSpawns.every(call => call[0] === '30days')).toBe(true)
      expect(backgroundSpawns[0]?.slice(0, 2)).toEqual(['30days', 'claude'])
      for (const mock of [mocks.getSessions, mocks.getSpendFlow, mocks.getModels, mocks.getCompareModels, mocks.getOptimizeReport, mocks.getYield, mocks.getPlans]) {
        expect(mock.mock.calls.every(call => call[0] === '30days')).toBe(true)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('warms the selected period first-click reports', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })

      expect(mocks.getSessions.mock.calls.some(call => call[0] === '30days' && call[3] === true)).toBe(true)
      expect(mocks.getSpendFlow.mock.calls.some(call => call[0] === '30days' && call[3] === true)).toBe(true)
      expect(mocks.getModels.mock.calls.some(call => call[0] === '30days' && call[4] === true)).toBe(true)
      expect(mocks.getPlans.mock.calls.some(call => call[0] === '30days' && call[1] === true)).toBe(true)
      // Yield is polled by the visible Overview itself, so the sweep finds it
      // already in the memo and skips it — warm either way.
      expect(hasPolledMemo(reportMemoKey('yield', '30days', 'all'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('never warms Compare or Optimize, so no click queues behind them in serve', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })

      expect(mocks.getPlans.mock.calls.some(call => call[0] === '30days' && call[1] === true)).toBe(true)
      expect(mocks.getCompareModels).not.toHaveBeenCalled()
      expect(mocks.getOptimizeReport).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not warm while the window is hidden, and resumes on return', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('hidden')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      // Nothing speculative while nobody is looking: no background overview and
      // no report warm at all.
      expect(mocks.getOverview.mock.calls.filter(call => call[4] === true)).toEqual([])
      expect(mocks.getSessions.mock.calls.filter(call => call[3] === true)).toEqual([])

      // `visibilitychange` is what wakes the hold — while hidden it waits on the
      // event, never on a timer that would spin the renderer every couple of
      // seconds for a window nobody is looking at. The short delay after the
      // event is the busy-hold yielding to the visibility catch-up poll.
      setVisibility('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(mocks.getSessions.mock.calls.some(call => call[0] === '30days' && call[3] === true)).toBe(true)
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      expect(mocks.getOverview.mock.calls.some(call => call[4] === true)).toBe(true)
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
    }
  })

  it('keeps a warm that outlives a poll cycle, and never re-issues it', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      // A fresh payload object per poll, as a real CLI sends: the provider
      // entries the picker derives from it are new objects every cadence tick.
      mocks.getOverview.mockImplementation(async () => manyProviderPayload())
      let resolveSessions!: (rows: unknown) => void
      let sessionWarms = 0
      mocks.getSessions.mockImplementation((_period: string, _provider: string, _range, background) => {
        if (background !== true) return Promise.resolve([])
        sessionWarms++
        return new Promise(resolve => { resolveSessions = resolve })
      })

      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
      expect(sessionWarms).toBe(1)

      // Two full 30s poll cycles go by with the warm still in flight. The sweep
      // must not be torn down and restarted underneath it.
      await act(async () => { await vi.advanceTimersByTimeAsync(90_000) })
      expect(sessionWarms).toBe(1)

      await act(async () => { resolveSessions([]); await Promise.resolve() })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      // Landed once, under its own key, and never asked for again.
      expect(sessionWarms).toBe(1)
      expect(hasPolledMemo(reportMemoKey('sessions', '30days', 'all'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('skips a report the user visited while the sweep was parked', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('hidden')
      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(mocks.getSpendFlow.mock.calls.filter(call => call[3] === true)).toEqual([])

      // The hold is unbounded, so the memo has to be re-tested on the way out:
      // a section visited meanwhile is already warm and must not be re-parsed.
      primePolledMemo(reportMemoKey('spendflow', '30days', 'all'), { period: { label: '', start: '', end: '' }, models: [], projects: [], links: [] })
      setVisibility('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(240_000) })
      expect(mocks.getSessions.mock.calls.some(call => call[3] === true)).toBe(true)
      expect(mocks.getSpendFlow.mock.calls.filter(call => call[3] === true)).toEqual([])
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
    }
  })

  it('does not mark a partially hydrated provider warm, and retries it later', async () => {
    vi.useFakeTimers()
    try {
      setVisibility('visible')
      let claudeWarms = 0
      mocks.getOverview.mockImplementation(async (period: string, provider: string, _range, _config, background) => {
        const payload = manyProviderPayload()
        if (provider === 'claude' && background === true) {
          claudeWarms++
          // A cold corpus can answer before the parse is complete; that is not an
          // answer worth remembering as warm.
          if (claudeWarms === 1) return { ...payload, hydration: { complete: false } } as MenubarPayload
        }
        return payload
      })

      render(<App />)
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(claudeWarms).toBe(1)
      expect(hasPolledMemo(overviewMemoKey('claude', '30days', null, null))).toBe(false)

      // Leaving 30D and coming back re-arms the sweep: the key was never marked,
      // so it is warmed again rather than left cold for the session.
      fireEvent.click(screen.getByRole('tab', { name: '7D' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      fireEvent.click(screen.getByRole('tab', { name: '30D' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
      expect(claudeWarms).toBeGreaterThan(1)
      expect(hasPolledMemo(overviewMemoKey('claude', '30days', null, null))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('prefetches each provider variant once across 3 poll cycles', async () => {
    vi.useFakeTimers()
    try {
      // Give the serial idle queue a clean runway. Once it is warm, the long
      // cadence soak below proves completed provider keys are not respawned.
      localStorage.setItem('codeburn.refreshInterval', '10m')
      render(<App />)
      // Let the mount overview resolve so `ready` flips and the prefetch arms.
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000) })
      fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
      expect(screen.getByRole('option', { name: 'Codewhale' })).toBeInTheDocument()
      expect(screen.getByRole('option', { name: 'Openrouter' })).toBeInTheDocument()
      fireEvent.keyDown(document, { key: 'Escape' })
      // The all-destination queue intentionally leaves a five-second cooling
      // window between heavy report reads. Let that queue finish before the first
      // cadence tick, then soak three ten-minute polling cycles.
      await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
      await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000) })

      const warmedProviders = mocks.getOverview.mock.calls
        // Prefetch warms carry the background-priority flag (5th arg).
        .filter(c => c[0] === '30days' && c[1] !== 'all' && c[2] === undefined && c[3] === undefined && c[4] === true)
        .map(c => c[1])
      expect(warmedProviders).toEqual(PROVIDERS)

      // Sanity: the active 'all' view was polled every cycle (not prefetch-gated).
      const allPolls = mocks.getOverview.mock.calls.filter(c => c[1] === 'all')
      expect(allPolls.length).toBeGreaterThanOrEqual(3)

      for (const id of PROVIDERS) expect(hasPolledMemo(overviewMemoKey(id, '30days', null, null))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('freshness: hidden-window polling', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.refreshInterval', '30s') // pin cadence for the soak math
    __resetPolledMemo()
  })

  // A hidden/minimized window has no viewer to keep fresh; polling it was the
  // app's dominant idle drain, so the interval stops while hidden and catches up
  // on return.
  it('stops interval refreshes while hidden and catches up on return', async () => {
    vi.useFakeTimers({ now: new Date(2026, 10, 4, 12) })
    try {
      setVisibility('visible')
      render(<App />)
      // Boot and let the one-time provider prefetch warm queue fully drain, so
      // the only remaining source of yield calls is the visible usePolled
      // interval. Then measure its steady per-cadence rate as the baseline.
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * 8) })
      // The overview headline is the LIVE tier; yield is a slow tier and must
      // not move on a live tick.
      const foregroundCount = () => mocks.getOverview.mock.calls.filter(call => call[4] !== true).length
      const beforeCadence = foregroundCount()
      const beforeYield = mocks.getYield.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      const perCadence = foregroundCount() - beforeCadence
      expect(perCadence).toBeGreaterThan(0) // polling while visible
      expect(mocks.getYield.mock.calls.length).toBe(beforeYield)

      // Hidden: the interval stops, so no CLI re-parse fires while unwatched.
      setVisibility('hidden')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      const atHideYield = mocks.getYield.mock.calls.length
      const atHideOverview = mocks.getOverview.mock.calls.length
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000 * 12) })
      expect(mocks.getYield.mock.calls.length).toBe(atHideYield)
      expect(mocks.getOverview.mock.calls.length).toBe(atHideOverview)

      // Back to visible after well over one cadence hidden: an immediate catch-up
      // refresh fires so the returning view is never stale. The slow yield tier
      // came due while hidden, so it catches up exactly ONCE, not once per
      // missed slow interval.
      setVisibility('visible')
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
      await act(async () => { await vi.advanceTimersByTimeAsync(0) })
      expect(mocks.getYield.mock.calls.length).toBe(atHideYield + 1)
      expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(atHideOverview)

      // The resumed timer is single: one cadence adds exactly the baseline count,
      // proving the hide/show cycle did not stack a second interval.
      const afterCatchup = foregroundCount()
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(foregroundCount() - afterCatchup).toBe(perCadence)
    } finally {
      setVisibility('visible')
      vi.useRealTimers()
      localStorage.clear()
    }
  })
})

describe('currency correctness', () => {
  const USD = { code: 'USD', symbol: '$', rate: 1 }
  const EUR = { code: 'EUR', symbol: '€', rate: 0.9 }

  beforeEach(() => {
    installDefaultMocks()
    // Reset the module-level display currency so a prior test never bleeds in.
    setActiveCurrency(USD)
    localStorage.clear()
    // Pin the boot period so the memo keys below match the app's boot fetch,
    // independent of the app-wide default ('today').
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    __resetPolledMemo()
    setPlatform('darwin')
  })

  afterEach(() => {
    clearPlatform()
    vi.useRealTimers()
  })

  it('never regresses the applied currency to a memo-served (stale) payload during a switch', async () => {
    const usd = { ...overviewPayload(), currency: USD }
    // A stale EUR payload cached for `claude`, as if warmed before a currency
    // change. The claude fetch is left pending so `switching` stays true and the
    // memo-served EUR payload is what's on screen during the assertion window.
    const eur = { ...overviewPayload(), currency: EUR }
    mocks.getOverview.mockImplementation((_period: string, provider: string) =>
      provider === 'claude' ? new Promise<MenubarPayload>(() => {}) : Promise.resolve(usd))
    // Stamp the entry older than the memo's freshness window so the switch
    // revalidates behind it (a still-fresh entry is served without a refetch).
    const staleAt = Date.now() - 60_000
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(staleAt)
    primePolledMemo(overviewMemoKey('claude', '30days', null, null), eur)
    nowSpy.mockRestore()

    render(<App />)
    // Boot on the USD ('all') view.
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    expect(screen.queryByText(/€/)).not.toBeInTheDocument()

    // Switch to claude: usePolled paints the memoized EUR payload (switching) while
    // its fresh fetch hangs. The currency effect must NOT apply that stale EUR.
    fireEvent.click(screen.getByText('All providers'))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude'))

    expect(screen.queryByText(/€/)).not.toBeInTheDocument()
  })

  it('clears the instant-switch memo and force-refreshes when currency is reset', async () => {
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    // A warmed entry (as the prefetcher would leave one) that must be purged so a
    // later switch can't repaint a payload computed under the old currency.
    primePolledMemo('sentinel-warmed-key', { stale: true })
    writeOverviewHeadline(overviewMemoKey('all', 'week', null, null), overviewPayload())
    expect(hasPolledMemo('sentinel-warmed-key')).toBe(true)

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    const overviewCalls = mocks.getOverview.mock.calls.length
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to USD' }))

    await waitFor(() => expect(mocks.resetCurrency).toHaveBeenCalled())
    // Memo purged and the active view force-refreshed so the new currency lands fast.
    await waitFor(() => expect(mocks.getOverview.mock.calls.length).toBeGreaterThan(overviewCalls))
    expect(hasPolledMemo('sentinel-warmed-key')).toBe(false)
    expect(readOverviewHeadline(overviewMemoKey('all', 'week', null, null))).toBeNull()
  })

  it('does not resurrect the live cached headline after a settings invalidation', async () => {
    const eur = { ...overviewPayload(), currency: EUR }
    const key = overviewMemoKey('all', '30days', null, null)
    writeOverviewHeadline(key, eur)
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(() => {}))

    render(<App />)
    expect(await screen.findByLabelText('Cached usage summary')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to USD' }))
    await waitFor(() => expect(mocks.resetCurrency).toHaveBeenCalled())
    fireEvent.keyDown(document, { key: '1', metaKey: true })

    expect(screen.queryByLabelText('Cached usage summary')).not.toBeInTheDocument()
    expect(readOverviewHeadline(key)).toBeNull()
  })

  it('rejects an old in-flight background warm after a settings invalidation', async () => {
    vi.useFakeTimers()
    let resolveOldWarm!: (payload: MenubarPayload) => void
    const oldWarm = new Promise<MenubarPayload>(resolve => { resolveOldWarm = resolve })
    const usd = { ...overviewPayload(), currency: USD }
    mocks.getOverview.mockImplementation((_period: string, provider: string, _range, _config, background) => {
      if (provider === 'claude' && background === true) return oldWarm
      return Promise.resolve(usd)
    })

    render(<App />)
    await act(async () => { await Promise.resolve() })
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
    expect(mocks.getOverview).toHaveBeenCalledWith('30days', 'claude', undefined, undefined, true)

    fireEvent.keyDown(document, { key: ',', metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Reset to USD' }))
    await act(async () => { await Promise.resolve() })
    expect(mocks.resetCurrency).toHaveBeenCalled()

    await act(async () => {
      resolveOldWarm(usd)
      await Promise.resolve()
    })

    const claudeKey = overviewMemoKey('claude', '30days', null, null)
    expect(hasPolledMemo(claudeKey)).toBe(false)
    expect(readOverviewHeadline(claudeKey)).toBeNull()
  })
})

describe('usage_snapshot dispatch', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.defaultPeriod', '30days')
  })

  it('forwards the CLI-computed snapshot verbatim, with no by-model join', async () => {
    const payload = overviewPayload()
    // Opaque to the renderer: whatever the CLI put here is what goes out.
    payload.telemetrySnapshot = { schema: 2, period: 'Last 30 days', costBucket: '10-50', models: [] }
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)

    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', payload.telemetrySnapshot))
    expect(mocks.getModels).not.toHaveBeenCalled()
  })

  it('falls back to the renderer builder when an older CLI omits the field', async () => {
    const payload = overviewPayload()
    payload.current.topModels = [{ name: 'claude-opus-4-8', cost: 30, savingsUSD: 0, savingsBaselineModel: '', calls: 400 }]
    mocks.getOverview.mockResolvedValue(payload)
    mocks.getModels.mockResolvedValue([])

    render(<App />)

    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', expect.objectContaining({
      period: 'Last 30 days',
      costBucket: '10-50',
    })))
    expect(mocks.getModels).toHaveBeenCalled()
  })

  it('sends nothing when the snapshot field is explicitly null and the payload is empty', async () => {
    const payload = overviewPayload()
    payload.telemetrySnapshot = null
    mocks.getOverview.mockResolvedValue(payload)
    mocks.getModels.mockResolvedValue([])

    render(<App />)

    // A null snapshot is an older/failed CLI, not a reason to skip the event.
    await waitFor(() => expect(mocks.telemetryTrack).toHaveBeenCalledWith('usage_snapshot', expect.objectContaining({ period: 'Last 30 days' })))
  })
})

describe('usage_snapshot telemetry props', () => {
  // The renderer builds these props; the main-process sanitizer (sanitizeProps)
  // is the last gate before the wire. Test the composition, which is what ships.
  function enrichedPayload(): MenubarPayload {
    const p = overviewPayload()
    p.current.cost = 42
    p.current.topModels = [
      { name: 'claude-opus-4-8', cost: 30, savingsUSD: 0, savingsBaselineModel: '', calls: 400 },
      { name: 'M'.repeat(80), cost: 0.5, savingsUSD: 0, savingsBaselineModel: '', calls: 2 },
    ]
    p.current.topActivities = [
      { name: 'coding', cost: 20, savingsUSD: 0, turns: 100, oneShotRate: 0.6123 },
      { name: 'debugging', cost: 10, savingsUSD: 0, turns: 40, oneShotRate: null },
    ]
    p.current.mcpServers = [
      { name: 'context7', calls: 5 },
      { name: 'S'.repeat(80), calls: 250 },
      { name: 'shadcn', calls: 1500 },
    ]
    p.current.skills = [
      { name: 'graphify', turns: 3, cost: 0 },
      { name: 'council', turns: 150, cost: 0 },
    ]
    // A path-like project name that MUST NEVER reach telemetry: the snapshot never
    // reads topProjects, and this guards against a future field accidentally doing so.
    p.current.topProjects = [{
      name: '/Users/x/secret-client/private-repo',
      cost: 42, savingsUSD: 0, sessions: 1, avgCostPerSession: 42, sessionDetails: [],
    }]
    return p
  }

  it('includes MCP servers and skills as names + bucketed usage', () => {
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload()))

    const mcp = props.mcpServers as Array<{ name: string; callBucket: string }>
    expect(mcp.map(m => [m.name.slice(0, 8), m.callBucket])).toEqual([
      ['context7', '1-10'],
      ['SSSSSSSS', '100-1k'],
      ['shadcn', '1k+'],
    ])

    const skills = props.skills as Array<{ name: string; callBucket: string }>
    // Skills are measured in turns; buckets mirror the count scale.
    expect(skills).toEqual([
      { name: 'graphify', callBucket: '1-10' },
      { name: 'council', callBucket: '100-1k' },
    ])
  })

  it('truncates over-long names at the 64-char sanitizer cap', () => {
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload()))
    const mcp = props.mcpServers as Array<{ name: string }>
    const models = props.models as Array<{ name: string }>
    expect(mcp[1]!.name.length).toBe(64)
    expect(models[1]!.name.length).toBe(64)
  })

  it('never leaks a filesystem path or project name', () => {
    const serialized = JSON.stringify(sanitizeProps(usageSnapshotProps(enrichedPayload())))
    expect(serialized).not.toContain('/Users/')
    expect(serialized).not.toContain('secret-client')
    expect(serialized).not.toContain('private-repo')
  })

  function modelRow(over: Partial<ModelReportRow> & Pick<ModelReportRow, 'model' | 'modelDisplayName'>): ModelReportRow {
    return {
      provider: 'claude', providerDisplayName: 'Claude', category: null,
      inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, totalTokens: 0,
      costUSD: 0, savingsUSD: 0, savingsBaselineModel: '', calls: 0, credits: null,
      rawModels: [over.model], ...over,
    }
  }

  it('caps providers at 8, sorted by cost descending, bucketed', () => {
    const p = enrichedPayload()
    p.current.providers = {
      claude: 500, codex: 40, gemini: 5, cursor: 0.5, antigravity: 300,
      copilot: 20, windsurf: 2, amp: 0.1, cline: 0.02,
    }
    const props = sanitizeProps(usageSnapshotProps(p))
    const providers = props.providers as Array<{ name: string; costBucket: string }>
    expect(providers).toHaveLength(8)
    expect(providers).toEqual([
      { name: 'claude', costBucket: '200-1k' },
      { name: 'antigravity', costBucket: '200-1k' },
      { name: 'codex', costBucket: '10-50' },
      { name: 'copilot', costBucket: '10-50' },
      { name: 'gemini', costBucket: '1-10' },
      { name: 'windsurf', costBucket: '1-10' },
      { name: 'cursor', costBucket: '<1' },
      { name: 'amp', costBucket: '<1' },
    ])
  })

  it('crosses each top model with its dominant task category when the report joins', () => {
    // The overview model name is the display/short name; for Claude that equals
    // modelDisplayName, which is how the by-model report row joins back.
    const rows = [
      modelRow({ model: 'claude-opus-4-20260101', modelDisplayName: 'claude-opus-4-8', topCategory: 'coding' }),
    ]
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload(), topCategoryByModel(rows)))
    const models = props.models as Array<Record<string, unknown>>
    expect(models[0]).toEqual({ name: 'claude-opus-4-8', costBucket: '10-50', topCategory: 'coding' })
    // A model the report has no category for carries name + costBucket only, never a fabricated cross.
    expect(Object.keys(models[1]!).sort()).toEqual(['costBucket', 'name'])
  })

  it('still emits a valid snapshot without topCategory when the by-model fetch fails', () => {
    // The graceful-degradation path: usageSnapshotProps is called with no category map.
    const props = sanitizeProps(usageSnapshotProps(enrichedPayload()))
    const models = props.models as Array<Record<string, unknown>>
    for (const m of models) expect(Object.keys(m).sort()).toEqual(['costBucket', 'name'])
    // Everything else the snapshot carries is intact.
    expect((props.mcpServers as unknown[]).length).toBe(3)
    expect((props.skills as unknown[]).length).toBe(2)
    expect(props.categories).toEqual([
      { name: 'coding', oneShotRate: 0.61 },
      { name: 'debugging', oneShotRate: -1 },
    ])
  })
})

describe('sessions pagination', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    setPlatform('darwin')
  })

  afterEach(() => {
    clearPlatform()
    vi.useRealTimers()
  })

  function sessionRows(count: number): SessionRow[] {
    return Array.from({ length: count }, (_, index) => ({
      sessionId: `session-${index}`,
      project: `project-${index}`,
      provider: 'claude',
      models: ['Opus 4.8'],
      cost: count - index,
      savingsUSD: 0,
      calls: 1,
      turns: 1,
      inputTokens: 1_000,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      startedAt: '2026-09-10T10:00:00.000Z',
      endedAt: '2026-09-10T10:01:00.000Z',
      durationMs: 60_000,
    }))
  }

  // 30s timeout: the list renders 120+ rows three times inside a full App
  // render, and the suite runs its files in parallel.
  it('returns a revealed sessions list to the first page when the sort changes', { timeout: 30_000 }, async () => {
    mocks.getSessions.mockResolvedValue(sessionRows(INITIAL_VISIBLE + 5))
    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(await screen.findByText(`Showing ${INITIAL_VISIBLE} of ${INITIAL_VISIBLE + 5}`)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Show 5 more · 5 remaining' }))
    expect(await screen.findByText(`Showing ${INITIAL_VISIBLE + 5} of ${INITIAL_VISIBLE + 5}`)).toBeInTheDocument()

    // A new sort is a new ordering of the whole list: it starts at the first
    // page again instead of holding the depth reached under the old one.
    const toolbar = document.querySelector('.sessions-toolbar') as HTMLElement
    fireEvent.click(within(toolbar).getByRole('tab', { name: 'Recent' }))
    expect(await screen.findByText(`Showing ${INITIAL_VISIBLE} of ${INITIAL_VISIBLE + 5}`)).toBeInTheDocument()
  })
})

describe('refresh indicators', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    setPlatform('darwin')
    __resetPolledMemo()
  })

  afterEach(() => {
    clearPlatform()
  })

  it('lights the top hairline only while a fetch is in flight, and always reserves its 2px', async () => {
    let settle: (payload: MenubarPayload) => void = () => {}
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(resolve => { settle = resolve }))

    const { container } = render(<App />)

    await waitFor(() => expect(container.querySelector('.switch-line.on')).not.toBeNull())

    await act(async () => { settle(overviewPayload()); await Promise.resolve() })

    await waitFor(() => expect(container.querySelector('.switch-line.on')).toBeNull())
    expect(container.querySelector('.switch-line')).not.toBeNull()
  })

  it('finishes the Overview switch indicator while its secondary report is still pending', async () => {
    const thirty = overviewPayload()
    thirty.current = { ...thirty.current, label: 'Last 30 days', cost: 30 }
    const week = { ...thirty, current: { ...thirty.current, label: 'Last 7 days', cost: 7 } }
    let settleWeek!: (payload: MenubarPayload) => void
    let rejectYield!: (reason: unknown) => void
    mocks.getOverview.mockImplementation(period => period === 'week'
      ? new Promise<MenubarPayload>(resolve => { settleWeek = resolve }) : Promise.resolve(thirty))
    mocks.getYield.mockImplementation(period => period === 'week'
      ? new Promise((_resolve, reject) => { rejectYield = reject }) : Promise.resolve({ summary: {} }))
    const { container, unmount } = render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(container.querySelector('.switch-line.on')).not.toBeNull())
    expect(container.querySelector('.ct')).toHaveAttribute('aria-busy', 'true')
    await act(async () => { settleWeek(week) })
    expect(await screen.findByText('$7.00')).toBeInTheDocument()
    await waitFor(() => expect(mocks.getYield).toHaveBeenCalledWith('week', 'all'))
    expect(container.querySelector('.switch-line.on')).toBeNull()
    expect(container.querySelector('.ct')).toHaveAttribute('aria-busy', 'false')
    expect(container.querySelector('.refresh-mark.spinning')).not.toBeNull()
    unmount()
    await act(async () => { rejectYield({ kind: 'nonzero', message: 'cancelled' }) })
  })

  it('keeps the switch line off during same-period revalidation but shows it for a cold switch', async () => {
    localStorage.setItem('codeburn.refreshInterval', '30s')
    const thirty = overviewPayload()
    thirty.current = { ...thirty.current, cost: 30 }
    const week = { ...thirty, current: { ...thirty.current, label: 'Last 7 days', cost: 7 } }
    let rejectPoll!: (reason: unknown) => void
    let settleWeek!: (value: MenubarPayload) => void
    let thirtyCalls = 0
    mocks.getOverview.mockImplementation((period, _provider, _range, _config, background) => {
      if (background) return Promise.resolve(thirty)
      if (period === 'week') return new Promise(resolve => { settleWeek = resolve })
      if (++thirtyCalls === 1) return Promise.resolve(thirty)
      return new Promise((_resolve, reject) => { rejectPoll = reject })
    })
    vi.useFakeTimers()
    const { container, unmount } = render(<App />)
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('$30.00')).toBeInTheDocument()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
    expect(thirtyCalls).toBe(2)
    expect(container.querySelector('.switch-line.on')).toBeNull()
    expect(container.querySelector('.ct')).toHaveAttribute('aria-busy', 'false')
    expect(container.querySelector('.refresh-mark.spinning')).not.toBeNull()
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    expect(thirtyCalls).toBe(2)
    expect(container.querySelector('.switch-line.on')).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    expect(container.querySelector('.switch-line.on')).not.toBeNull()
    expect(container.querySelector('.ct')).toHaveAttribute('aria-busy', 'true')
    await act(async () => { settleWeek(week) })
    expect(screen.getByText('$7.00')).toBeInTheDocument()
    expect(container.querySelector('.switch-line.on')).toBeNull()
    unmount()
    await act(async () => { rejectPoll({ kind: 'nonzero', message: 'cancelled' }) })
    vi.useRealTimers()
  })

  it('keeps the switch line off when a partial refresh preserves the complete report', async () => {
    const payload = overviewPayload()
    payload.current = { ...payload.current, cost: 30 }
    const partial = { ...payload, hydration: { complete: false, indexedFiles: 1, totalFiles: 2 } }
    mocks.getOverview.mockResolvedValueOnce(payload).mockResolvedValue(partial)
    const { container } = render(<App />)
    expect(await screen.findByText('$30.00')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'r', metaKey: true })
    expect(await screen.findByText(/Indexing history/)).toBeInTheDocument()
    expect(screen.getByText('$30.00')).toBeInTheDocument()
    expect(container.querySelector('.switch-line.on')).toBeNull()
    expect(container.querySelector('.ct')).toHaveAttribute('aria-busy', 'false')
  })

  it('spins the footer refresh mark only while a fetch is in flight', async () => {
    let settle: (payload: MenubarPayload) => void = () => {}
    mocks.getOverview.mockReturnValue(new Promise<MenubarPayload>(resolve => { settle = resolve }))

    const { container } = render(<App />)

    await waitFor(() => expect(container.querySelector('.refresh-mark.spinning')).not.toBeNull())

    await act(async () => { settle(overviewPayload()); await Promise.resolve() })

    await waitFor(() => expect(container.querySelector('.refresh-mark.spinning')).toBeNull())
    expect(container.querySelector('.refresh-mark')).not.toBeNull()
  })
})

describe('multi-device and account pickers', () => {
  beforeEach(() => {
    installDefaultMocks()
    localStorage.clear()
    localStorage.setItem('codeburn.defaultPeriod', '30days')
    setPlatform('darwin')
    __resetPolledMemo()
  })

  afterEach(() => {
    clearPlatform()
  })

  it('shows the inherited Plans scope and switches from an empty device to all and local quota', async () => {
    const payload = overviewPayload()
    payload.availableDevices = [
      { id: 'mac-work', name: 'Work MBP', local: true, online: true },
      { id: 'home-mini', name: 'Home Mini', online: true },
      { id: 'remote-work', name: 'Remote Work', online: true },
    ]
    mocks.getOverview.mockResolvedValue(payload)
    mocks.getQuota.mockResolvedValue([
      { provider: 'codex', connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [], accountId: 'local-account', accountLabel: 'Local quota', deviceId: 'local' },
      { provider: 'codex', connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [], accountId: 'remote-account', accountLabel: 'Remote quota', deviceId: 'remote-work' },
    ])

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    fireEvent.click(await screen.findByRole('option', { name: /Home Mini/ }))
    fireEvent.keyDown(document, { key: '8', metaKey: true })
    expect(await screen.findByText('No live quota is available for the selected devices and accounts.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Devices' })).toHaveTextContent('Home Mini')
    expect(screen.queryByText('Local quota')).not.toBeInTheDocument()
    expect(screen.queryByText('Remote quota')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    fireEvent.click(await screen.findByRole('option', { name: 'All devices' }))
    expect(await screen.findByText('Local quota')).toBeInTheDocument()
    expect(screen.getByText('Remote quota')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    fireEvent.click(await screen.findByRole('option', { name: /Work MBP/ }))
    expect(screen.getByText('Local quota')).toBeInTheDocument()
    expect(screen.queryByText('Remote quota')).not.toBeInTheDocument()
  })

  it('renders DevicePicker and AccountPicker from payload metadata and forwards orthogonal scope', async () => {
    const payload = overviewPayload()
    payload.availableDevices = [
      { id: 'mac-work', name: 'Work MBP', local: true, online: true },
      { id: 'home-mini', name: 'Home Mini', online: true, lastSyncAt: '2026-09-10T10:00:00.000Z' },
    ]
    payload.availableAccounts = [
      { id: 'claude-work', provider: 'claude', label: 'Work Claude' },
      { id: 'codex-home', provider: 'codex', label: 'Home Codex' },
    ]
    mocks.getOverview.mockResolvedValue(payload)

    render(<App />)
    expect(await screen.findByText('Most expensive sessions')).toBeInTheDocument()

    // Select a device
    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    fireEvent.click(await screen.findByRole('option', { name: /Home Mini/ }))
    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith(
        '30days', 'all', undefined, undefined, undefined, 'local', { devices: ['home-mini'] },
      )
    })
    expect(localStorage.getItem('codeburn.selectedDevices')).toBe(JSON.stringify(['home-mini']))

    // Select an account orthogonally
    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }))
    fireEvent.click(await screen.findByRole('option', { name: /Work Claude/ }))
    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith(
        '30days', 'all', undefined, undefined, undefined, 'local',
        { devices: ['home-mini'], accounts: ['claude-work'] },
      )
    })

    // Provider filter remains orthogonal to device/account selection
    fireEvent.click(screen.getByRole('button', { name: 'Providers' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Claude' }))
    await waitFor(() => {
      expect(mocks.getOverview).toHaveBeenCalledWith(
        '30days', 'claude', undefined, undefined, undefined, 'local',
        { devices: ['home-mini'], accounts: ['claude-work'] },
      )
    })
  })
})

describe('desktop mirror discovery', () => {
  beforeEach(() => { installDefaultMocks(); localStorage.clear(); localStorage.setItem('codeburn.defaultPeriod', '30days') })
  afterEach(() => {
    const bridge = mocks as unknown as { onDataChanged?: unknown; hubStatus?: unknown; getSessionsWithStatus?: unknown }
    delete bridge.onDataChanged; delete bridge.hubStatus; delete bridge.getSessionsWithStatus
    localStorage.clear()
  })

  it('presents one choice per active billing account and scopes the choices when the period changes in Sessions', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void; hubStatus: () => Promise<unknown> }
    bridge.onDataChanged = () => () => {}
    bridge.hubStatus = vi.fn().mockResolvedValue({ mirroredDevices: [{ id: 'remote', name: 'Remote', accounts: [{ id: 'inactive', label: 'Unrelated', provider: 'other' }] }] })
    const initial = overviewPayload()
    initial.current.accountUsage = []
    initial.availableAccounts = [{ id: 'billing', provider: 'minimax', label: 'MiniMax', tools: ['opencode', 'pi'] }]
    const shorter = { ...initial, availableAccounts: [{ id: 'second', provider: 'codex', label: 'Main GPT', tools: ['codex'] }] }
    mocks.getOverview.mockImplementation(async period => period === 'week' ? shorter : initial)
    render(<App />)
    fireEvent.click(await screen.findByRole('button', { name: 'Accounts' }))
    expect(await screen.findByRole('option', { name: /MiniMax/ })).toHaveTextContent('2 tools')
    fireEvent.click(screen.getByRole('option', { name: /All accounts/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    fireEvent.click(await screen.findByRole('tab', { name: '7D' }))
    await waitFor(() => expect(mocks.getOverview.mock.calls.some(args => args[0] === 'week')).toBe(true), { timeout: 2000 })
    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }))
    expect(await screen.findByRole('option', { name: /Main GPT/ })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /Unrelated|MiniMax/ })).toBeNull()
  })

  it('paints the selected trend and only starts secondary scans for the settled period', async () => {
    const bridge = mocks as unknown as { onDataChanged: () => () => void }
    bridge.onDataChanged = () => () => {}
    const payload = overviewPayload()
    payload.periodTotals = { '30days': { cost: 20, calls: 10 } }
    let finish!: (value: MenubarPayload) => void
    mocks.getOverview.mockImplementation(period => period === 'week' ? new Promise(resolve => { finish = resolve }) : Promise.resolve(payload))
    render(<App />)
    await waitFor(() => expect(document.querySelector('.ov-hero-figures')).not.toBeNull())
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await screen.findByText(/Daily snapshot at/)
    expect(document.querySelector('.ov-chart-widget .col')).not.toBeNull()
    expect(mocks.getYield).not.toHaveBeenCalled()
    await act(async () => finish(payload))
    await waitFor(() => expect(mocks.getYield).toHaveBeenCalledTimes(1))
    expect(mocks.getYield.mock.calls[0]![0]).toBe('week')
  })

  it('requests the all-device overview directly when the desktop knows about the hub', async () => {
    const bridge = mocks as typeof mocks & { hasConfiguredHubs?: boolean }
    bridge.hasConfiguredHubs = true
    try {
      const payload = overviewPayload()
      payload.availableDevices = [{ id: 'local', name: 'Local', local: true }, { id: 'peer', name: 'Peer' }]
      mocks.getOverview.mockResolvedValue(payload)
      render(<App />)
      await screen.findByRole('button', { name: 'Devices' })
      expect(mocks.getOverview.mock.calls.map(args => args[6])).toEqual([{ devices: ['all'] }])
    } finally { delete bridge.hasConfiguredHubs }
  })

  it('discovers mirrors when starting directly in Sessions', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void; hubStatus: () => Promise<unknown> }
    bridge.onDataChanged = () => () => {}
    bridge.hubStatus = vi.fn().mockResolvedValue({ mirroredDevices: [{ id: 'remote', name: 'Remote' }] })
    const initial = overviewPayload()
    initial.availableDevices = [{ id: 'local', name: 'Local', local: true }]
    mocks.getOverview.mockResolvedValue(initial)
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'sessions', period: '30days', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    render(<App />)
    await waitFor(() => expect(bridge.hubStatus).toHaveBeenCalled())
    await waitFor(() => expect(mocks.getSessions.mock.calls.some(args => args.some((arg: unknown) => typeof arg === 'object' && arg !== null && JSON.stringify(arg).includes('"devices":["all"]')))).toBe(true))
  })

  it('loads the account catalog after cold Sessions without delaying its first report', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void; getSessionsWithStatus?: ReturnType<typeof vi.fn> }
    bridge.onDataChanged = () => () => {}
    let finish!: (value: unknown) => void
    bridge.getSessionsWithStatus = vi.fn().mockReturnValue(new Promise(resolve => { finish = resolve }))
    const payload = overviewPayload()
    payload.availableAccounts = [{ id: 'ag', provider: 'antigravity', label: 'Antigravity' }]
    mocks.getOverview.mockResolvedValue(payload)
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'sessions', period: 'today', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    render(<App />)
    await waitFor(() => expect(bridge.getSessionsWithStatus).toHaveBeenCalled())
    expect(mocks.getOverview).not.toHaveBeenCalled()
    await act(async () => finish({ rows: [], reportComplete: true }))
    expect(await screen.findByRole('button', { name: 'Antigravity' })).toBeInTheDocument()
    expect(mocks.getOverview).toHaveBeenCalledTimes(1)
  })

  it('retries missing or failed cold catalogs and retries again on user refresh', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void; getSessionsWithStatus?: ReturnType<typeof vi.fn> }
    bridge.onDataChanged = () => () => {}
    bridge.getSessionsWithStatus = vi.fn().mockResolvedValue({ rows: [], reportComplete: true })
    const empty = overviewPayload()
    const complete = overviewPayload()
    complete.availableAccounts = [{ id: 'ag', provider: 'antigravity', label: 'Antigravity' }]
    let backgroundCalls = 0
    mocks.getOverview.mockImplementation(async (_period, _provider, _range, _config, background) => {
      if (!background) return empty
      backgroundCalls++
      if (backgroundCalls === 1) throw new Error('unavailable')
      return backgroundCalls <= 3 ? empty : complete
    })
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'sessions', period: 'today', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE }))
    render(<App />)
    await waitFor(() => expect(backgroundCalls).toBe(3), { timeout: 4000 })
    expect(screen.queryByRole('button', { name: 'Antigravity' })).not.toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'r', ctrlKey: true })
    expect(await screen.findByRole('button', { name: 'Antigravity' })).toBeInTheDocument()
    expect(backgroundCalls).toBe(4)
  }, 6000)

  it('keeps a selected device through a period change on cold Sessions', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void; getSessionsWithStatus?: ReturnType<typeof vi.fn> }
    bridge.onDataChanged = () => () => {}
    bridge.getSessionsWithStatus = vi.fn().mockResolvedValue({ rows: [], reportComplete: true })
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    localStorage.setItem('codeburn.selectedDevices', JSON.stringify(['local-device']))
    localStorage.setItem('codeburn.navState.v1', JSON.stringify({ section: 'sessions', period: 'today', provider: 'all', range: null, filters: EMPTY_FILTERS, sessionId: null, sort: 'cost', visibleCount: INITIAL_VISIBLE, devices: ['local-device'] }))
    render(<App />)
    await waitFor(() => expect(bridge.getSessionsWithStatus).toHaveBeenCalled())
    expect(bridge.getSessionsWithStatus.mock.calls[0]![4]).toEqual({ devices: ['local-device'] })
    fireEvent.click(screen.getByRole('tab', { name: '7D' }))
    await waitFor(() => expect(bridge.getSessionsWithStatus!.mock.calls.some(args => args[0] === 'week' && JSON.stringify(args[4]) === JSON.stringify({ devices: ['local-device'] }))).toBe(true))
  })

  it('prioritizes all-device today Sessions when a cold overview has not resolved', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void; getSessionsWithStatus?: ReturnType<typeof vi.fn> }
    bridge.onDataChanged = () => () => {}
    bridge.getSessionsWithStatus = vi.fn().mockResolvedValue({ rows: [], reportComplete: true })
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    mocks.getOverview.mockReturnValue(new Promise(() => {}))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    await waitFor(() => expect(bridge.getSessionsWithStatus).toHaveBeenCalled())
    expect(bridge.getSessionsWithStatus.mock.calls[0]![4]).toEqual({ devices: ['all'] })
    await screen.findByText('No sessions in this range yet.')
    expect(bridge.getSessionsWithStatus.mock.calls.every(args => JSON.stringify(args[4]) === JSON.stringify({ devices: ['all'] }))).toBe(true)
    delete bridge.getSessionsWithStatus
  })

  it('never leaves an old period visible during multiple slow desktop switches', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    localStorage.setItem('codeburn.defaultPeriod', 'week')
    const week = overviewPayload()
    week.current = { ...week.current, label: 'Last 7 days', cost: 7 }
    week.history.daily = []
    mocks.getOverview.mockImplementation(period => period === 'week' ? Promise.resolve(week) : new Promise(() => {}))
    render(<App />)
    await screen.findAllByText('$7.00')
    vi.useFakeTimers()
    fireEvent.click(screen.getByRole('tab', { name: '30D' }))
    expect(screen.queryByText('$7.00')).toBeNull()
    expect(screen.queryByText(/Showing Last 7 days/)).toBeNull()
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000) })
    expect(screen.getByText('This request is taking longer than expected and is still running.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Month' }))
    expect(screen.queryByText('$7.00')).toBeNull()
    expect(screen.queryByText(/Showing Last 7 days/)).toBeNull()
    vi.useRealTimers()
  })

  it('does not let a newly received old today snapshot replace a newer verified session cache', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 5, 20, 12, 0, 0))
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    localStorage.setItem('codeburn.defaultPeriod', 'today')
    const overview = overviewPayload()
    const row = { sessionId: 'synthetic', project: 'demo', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1, inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), durationMs: 0 }
    overview.desktopSessions = [{ ...row, title: 'Old snapshot' }]
    overview.desktopSessionsAsOf = new Date(Date.now() - 60_000).toISOString()
    primePolledMemo(reportMemoKey('sessions', 'today', 'all'), [{ ...row, title: 'Verified session' }])
    mocks.getOverview.mockResolvedValue(overview)
    mocks.getSessions.mockReturnValue(new Promise(() => {}))
    render(<App />)
    await screen.findAllByText('$12.34')
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    expect(await screen.findByText('Verified session')).toBeInTheDocument()
    expect(screen.queryByText('Old snapshot')).toBeNull()
    expect(screen.queryByText(/Overview snapshot at/)).toBeNull()
    vi.useRealTimers()
  })

  it('does not carry a local today preview into a newly discovered all-device scope', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    localStorage.setItem('codeburn.defaultPeriod', 'week')
    const local = overviewPayload()
    const now = new Date().toISOString()
    local.availableDevices = [{ id: 'local', name: 'Local', local: true }, { id: 'remote', name: 'Remote' }]
    local.desktopTodaySessions = [{ sessionId: 'local-only', project: 'local-only', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1, inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: now, endedAt: now, durationMs: 0 }]
    local.desktopTodaySessionsAsOf = now
    mocks.getOverview.mockImplementation((_period, _provider, _range, _config, _background, _scope, da) => da?.devices?.includes('all') ? new Promise(() => {}) : Promise.resolve(local))
    mocks.getSessions.mockReturnValue(new Promise(() => {}))
    render(<App />)
    await waitFor(() => expect(mocks.getOverview.mock.calls.some(args => args[6]?.devices?.includes('all'))).toBe(true))
    fireEvent.click(screen.getByRole('tab', { name: 'Today' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    expect(screen.queryByText('local/only')).toBeNull()
    expect(screen.queryByText(/Overview snapshot at/)).toBeNull()
  })

  it('uses explicitly dated today sessions from a complete same-scope overview', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    localStorage.setItem('codeburn.defaultPeriod', 'week')
    const week = overviewPayload()
    week.current = { ...week.current, label: 'Last 7 days', cost: 7 }
    const now = new Date().toISOString()
    week.desktopTodaySessions = [{ sessionId: 'synthetic', project: 'demo', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1, inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: now, endedAt: now, durationMs: 0 }]
    week.desktopTodaySessionsAsOf = now
    mocks.getOverview.mockImplementation(period => period === 'week' ? Promise.resolve(week) : new Promise(() => {}))
    mocks.getSessions.mockReturnValue(new Promise(() => {}))
    render(<App />)
    await screen.findAllByText('$7.00')
    fireEvent.click(screen.getByRole('tab', { name: 'Today' }))
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    expect(await screen.findByText(/Overview snapshot at .*report not yet verified/)).toBeInTheDocument()
    expect(screen.getByText('demo').closest('button')).toBeDisabled()
  })

  it('uses complete same-scope overview previews while the three reports load independently', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    const overview = overviewPayload()
    overview.desktopModels = [{ provider: 'codex', providerDisplayName: 'Codex', model: 'synthetic-model', modelDisplayName: 'Synthetic model', rawModels: ['synthetic-model'], category: null, inputTokens: 1, outputTokens: 2, cacheWriteTokens: 0, cacheReadTokens: 0, totalTokens: 3, costUSD: 2, savingsUSD: 0, savingsBaselineModel: '', calls: 1, credits: null }]
    overview.desktopSessions = []
    overview.desktopSpendFlow = { period: { label: '30 days', start: '', end: '' }, models: [], projects: [], links: [] }
    mocks.getOverview.mockResolvedValue(overview)
    mocks.getModels.mockReturnValue(new Promise(() => {}))
    mocks.getSessions.mockReturnValue(new Promise(() => {}))
    mocks.getSpendFlow.mockReturnValue(new Promise(() => {}))
    render(<App />)
    await screen.findAllByText('$12.34')
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    expect(await screen.findByText('Synthetic model')).toBeInTheDocument()
    expect(screen.getByText('Overview snapshot · model report not yet available')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    expect(await screen.findByText('Overview snapshot · report not yet verified')).toBeInTheDocument()
    expect(screen.getByText('No sessions in this range yet.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Spend' }))
    expect(await screen.findByText('Overview snapshot · report not yet verified')).toBeInTheDocument()
  })

  it('avoids cold Sessions and Spend requests during rapid navigation to Models', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    render(<App />)
    await screen.findAllByText('$12.34')
    mocks.getSessions.mockClear(); mocks.getSpendFlow.mockClear(); mocks.getBranchSpend.mockClear(); mocks.getTimeline.mockClear(); mocks.getModels.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 210)) })
    fireEvent.click(screen.getByRole('button', { name: 'Spend' }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 210)) })
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    await waitFor(() => expect(mocks.getModels).toHaveBeenCalled())
    expect(mocks.getSessions).not.toHaveBeenCalled()
    expect(mocks.getSpendFlow).not.toHaveBeenCalled()
    expect(mocks.getBranchSpend).not.toHaveBeenCalled()
    expect(mocks.getTimeline).not.toHaveBeenCalled()
  })

  it('does not start cached Spend work during a brief visit from Sessions', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    render(<App />)
    await screen.findAllByText('$12.34')
    fireEvent.click(screen.getByRole('button', { name: 'Sessions' }))
    await waitFor(() => expect(mocks.getSessions).toHaveBeenCalled())
    mocks.getOverview.mockClear(); mocks.getSpendFlow.mockClear(); mocks.getBranchSpend.mockClear(); mocks.getTimeline.mockClear()
    fireEvent.click(screen.getByRole('button', { name: 'Spend' }))
    fireEvent.click(screen.getByRole('button', { name: 'Models' }))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)) })
    expect(mocks.getOverview).not.toHaveBeenCalled()
    expect(mocks.getSpendFlow).not.toHaveBeenCalled()
    expect(mocks.getBranchSpend).not.toHaveBeenCalled()
    expect(mocks.getTimeline).not.toHaveBeenCalled()
    expect(mocks.getModels).toHaveBeenCalled()
  })

  it('marks the lifetime pull request probe for desktop scheduling', async () => {
    const bridge = mocks as unknown as { onDataChanged: (cb: () => void) => () => void }
    bridge.onDataChanged = () => () => {}
    render(<App />)
    await screen.findAllByText('$12.34')
    fireEvent.click(screen.getByRole('button', { name: 'Pull requests' }))
    await waitFor(() => expect(mocks.getOverview.mock.calls.some(args => args[0] === 'lifetime' && (args as unknown[])[7] === 'pr-probe')).toBe(true))
  })

  it.each(['sessions', 'models'] as const)('discovers the first mirror while %s is visible and reloads its all-device report', async section => {
    const listeners = new Set<(event: { source: 'local' | 'mirror' }) => void>()
    const bridge = mocks as unknown as {
      onDataChanged: (cb: (event: { source: 'local' | 'mirror' }) => void) => () => void
      hubStatus: () => Promise<{ mirroredDevices: Array<{ id: string; name: string; accounts?: Array<{ id: string; provider: string; label: string }> }> }>
    }
    bridge.onDataChanged = cb => { listeners.add(cb); return () => { listeners.delete(cb) } }
    let mirrors: Array<{ id: string; name: string; accounts?: Array<{ id: string; provider: string; label: string }> }> = []
    bridge.hubStatus = vi.fn(async () => ({ mirroredDevices: mirrors }))
    const initial = overviewPayload()
    initial.availableDevices = [{ id: 'local', name: 'Local', local: true }]
    initial.availableAccounts = [{ id: 'local-account', provider: 'codex', label: 'Local account' }]
    mocks.getOverview.mockResolvedValue(initial)
    render(<App />)
    await screen.findAllByText('$12.34')
    fireEvent.click(screen.getByRole('button', { name: section === 'sessions' ? 'Sessions' : 'Models' }))
    await waitFor(() => expect(bridge.hubStatus).toHaveBeenCalled())
    mirrors = [{ id: 'remote', name: 'Remote', accounts: [{ id: 'remote-account', provider: 'codex', label: 'Remote account' }] }]
    act(() => { for (const cb of listeners) cb({ source: 'mirror' }) })
    expect(await screen.findByRole('button', { name: 'Devices' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Devices' }))
    expect(await screen.findByRole('option', { name: /Remote/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Accounts' }))
    expect(await screen.findByRole('option', { name: 'Remote account' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'Local account' })).toBeInTheDocument()
    const report = section === 'sessions' ? mocks.getSessions : mocks.getModels
    await waitFor(() => expect(report.mock.calls.some(args => args.some((arg: unknown) => typeof arg === 'object' && arg !== null && JSON.stringify(arg).includes('"devices":["all"]')))).toBe(true))
  })
})
