// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({
  onDataChanged: vi.fn(() => () => {}),
  getSessions: vi.fn(), getSessionsContributions: vi.fn(),
}))
vi.mock('../lib/ipc', () => ({ codeburn: bridge, normalizeCliError: (error: unknown) => error }))
vi.resetModules()
const { Sessions } = await import('./Sessions')
const { __resetPolledMemo, primePolledMemo, sharedPolledRequest } = await import('../hooks/usePolled')
const { reportMemoKey } = await import('../lib/reportMemoKey')
const { EMPTY_FILTERS } = await import('../lib/investigation')
const { fetchSessionReport } = await import('../lib/sessionReport')
const { RefreshCadenceContext } = await import('../lib/refreshCadence')
afterEach(() => { cleanup(); __resetPolledMemo(); vi.useRealTimers(); bridge.getSessions.mockReset(); bridge.getSessionsContributions.mockReset(); delete (bridge as typeof bridge & { getSessionsWithStatus?: unknown }).getSessionsWithStatus })

it('cancels a cold query on a short visit and starts after a stable visit', async () => {
  vi.useFakeTimers()
  bridge.getSessions.mockResolvedValue([])
  const first = render(<Sessions period="week" provider="all" hasCompleteOverview />)
  await act(async () => { await vi.advanceTimersByTimeAsync(210) })
  expect(bridge.getSessions).not.toHaveBeenCalled()
  first.unmount()
  await act(async () => { await vi.advanceTimersByTimeAsync(100) })
  expect(bridge.getSessions).not.toHaveBeenCalled()
  render(<Sessions period="week" provider="all" hasCompleteOverview />)
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(bridge.getSessions).toHaveBeenCalledTimes(1)
})

it('immediately validates a matching all-device overview instead of delaying full session details', async () => {
  vi.useFakeTimers()
  const scope = { devices: ['all'] }
  const key = reportMemoKey('sessions', 'week', 'all', null, '', undefined, scope)
  bridge.getSessions.mockResolvedValue([])
  render(<Sessions period="week" provider="all" deviceAccountScope={scope} hasCompleteOverview
    overviewSessions={{ key, rows: [], capturedAt: Date.now() }} />)
  await act(async () => {})
  expect(bridge.getSessions).toHaveBeenCalledWith('week', 'all', undefined, undefined, scope)
  expect(screen.queryByText(/Overview snapshot/)).toBeNull()
})

it('uses a cached report immediately and revalidates without delay', async () => {
  vi.useFakeTimers()
  const key = reportMemoKey('sessions', 'week', 'all')
  primePolledMemo(key, [])
  bridge.getSessions.mockResolvedValue([])
  render(<Sessions period="week" provider="all" hasCompleteOverview />)
  await act(async () => {})
  expect(screen.getByText(/No sessions/)).toBeInTheDocument()
  expect(bridge.getSessions).toHaveBeenCalledTimes(1)
})

it('joins an in-flight prefetch immediately', async () => {
  vi.useFakeTimers()
  const key = reportMemoKey('sessions', 'week', 'all')
  let finish!: (value: unknown[]) => void
  const prefetch = sharedPolledRequest(key, () => new Promise<unknown[]>(resolve => { finish = resolve }))
  render(<Sessions period="week" provider="all" hasCompleteOverview />)
  await act(async () => {})
  await act(async () => { finish([]); await prefetch })
  expect(screen.getByText(/No sessions/)).toBeInTheDocument()
  expect(bridge.getSessions).not.toHaveBeenCalled()
})

it('does not delay a period change during the initial wait', async () => {
  vi.useFakeTimers()
  bridge.getSessions.mockResolvedValue([])
  const view = render(<Sessions period="week" provider="all" hasCompleteOverview />)
  view.rerender(<Sessions period="30days" provider="all" hasCompleteOverview />)
  await act(async () => {})
  expect(bridge.getSessions).toHaveBeenCalledWith('30days', 'all')
})


it('starts an investigation or a cold entry without overview immediately', async () => {
  vi.useFakeTimers()
  bridge.getSessions.mockResolvedValue([])
  bridge.getSessionsContributions.mockResolvedValue([])
  const first = render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  expect(bridge.getSessions).toHaveBeenCalledTimes(1)
  first.unmount()
  render(<Sessions period="30days" provider="all" hasCompleteOverview filters={{ ...EMPTY_FILTERS, days: ['2026-06-01'] }} />)
  await act(async () => {})
  expect(bridge.getSessionsContributions).toHaveBeenCalledTimes(1)
})

it('shows the overview session preview but waits for full details before opening it', async () => {
  vi.useFakeTimers()
  let finish!: (rows: unknown[]) => void
  bridge.getSessions.mockReturnValue(new Promise(resolve => { finish = resolve }))
  const key = reportMemoKey('sessions', 'week', 'all')
  const row = { sessionId: 'sample-id', project: 'synthetic-project', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1, inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0 }
  render(<Sessions period="week" provider="all" hasCompleteOverview overviewSessions={{ key, rows: [row], capturedAt: Date.now() }} />)
  expect(screen.getByText('Overview snapshot · report not yet verified')).toBeInTheDocument()
  expect(screen.getByText('synthetic/project').closest('button')).toBeDisabled()
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  await act(async () => { finish([{ ...row, title: 'Full session title' }]) })
  expect(screen.queryByText('Overview snapshot · report not yet verified')).toBeNull()
  expect(screen.getByText('Full session title').closest('button')).toBeEnabled()
})

it('does not reuse an overview session preview for another period', () => {
  bridge.getSessions.mockReturnValue(new Promise(() => {}))
  const key = reportMemoKey('sessions', 'week', 'all')
  render(<Sessions period="30days" provider="all" overviewSessions={{ key, rows: [], capturedAt: Date.now() }} />)
  expect(screen.queryByText('Overview snapshot · report not yet verified')).toBeNull()
})

it('keeps a complete session report when a later status reports incomplete', async () => {
  vi.useFakeTimers()
  const statusBridge = bridge as typeof bridge & { getSessionsWithStatus?: ReturnType<typeof vi.fn> }
  const complete = { sessionId: 'complete', project: 'complete-project', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1, inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0 }
  statusBridge.getSessionsWithStatus = vi.fn().mockResolvedValueOnce({ rows: [complete], reportComplete: true }).mockResolvedValueOnce({ rows: [], reportComplete: false }).mockResolvedValueOnce({ rows: [], reportComplete: true })
  const view = render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  expect(screen.getByText('complete/project')).toBeInTheDocument()
  view.rerender(<Sessions period="week" provider="all" refreshToken={1} />)
  await act(async () => {})
  expect(screen.getByText('complete/project')).toBeInTheDocument()
  expect(screen.getByText('Session report is incomplete; recent activity may be missing.')).toBeInTheDocument()
  view.rerender(<Sessions period="week" provider="all" refreshToken={2} />)
  await act(async () => {})
  expect(screen.queryByText('Session report is incomplete; recent activity may be missing.')).toBeNull()
  expect(screen.getByText(/No sessions/)).toBeInTheDocument()
  delete statusBridge.getSessionsWithStatus
})

it('labels status-unknown session rows and does not persist them', async () => {
  const statusBridge = bridge as typeof bridge & { getSessionsWithStatus?: ReturnType<typeof vi.fn> }
  statusBridge.getSessionsWithStatus = vi.fn().mockResolvedValue({ rows: [] })
  render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  expect(screen.getByText('Session report completeness could not be verified.')).toBeInTheDocument()
  expect(screen.getByText('No verified session data is available yet.')).toBeInTheDocument()
  expect(screen.queryByText(/No sessions in this range yet/)).toBeNull()
  const key = reportMemoKey('sessions', 'week', 'all')
  expect(localStorage.getItem(`codeburn.reportSnapshot.v1.${key}`)).toBeNull()
  delete statusBridge.getSessionsWithStatus
})

it('reports cached token reads and writes in default totals and sorts', async () => {
  const make = (id: string, inputTokens: number, outputTokens: number, cacheReadTokens: number, cacheWriteTokens: number) => ({
    sessionId: id, project: id, provider: 'codex', models: ['model'], cost: 1, savingsUSD: 0, calls: 1, turns: 1,
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0,
  })
  bridge.getSessions.mockResolvedValue([make('input-heavy', 300, 0, 0, 0), make('cache-heavy', 100, 20, 800, 30)])
  const { container } = render(<Sessions period="today" provider="all" sort="tokens" />)
  await act(async () => {})
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('1.3K tokens')
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('input + output 420 · cache read 800 · cache write 30')
  expect(container.querySelector('.sessions-summary')).toHaveAttribute('title', expect.stringContaining('Codex, ZCode and Antigravity'))
  expect(container.querySelectorAll('.session-row')[0]).toHaveTextContent('cache/heavy')
})


it('rechecks an unknown prefetch in Manual without treating it as complete', async () => {
  vi.useFakeTimers()
  const statusBridge = bridge as typeof bridge & { getSessionsWithStatus?: ReturnType<typeof vi.fn> }
  const status = vi.fn().mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [], reportComplete: true })
  statusBridge.getSessionsWithStatus = status
  const key = reportMemoKey('sessions', 'week', 'all')
  const pending = sharedPolledRequest(key, () => fetchSessionReport('week', 'all', undefined, true))
  render(<RefreshCadenceContext.Provider value={{ value: 'manual', intervalMs: null, setValue: () => {} }}><Sessions period="week" provider="all" hasCompleteOverview /></RefreshCadenceContext.Provider>)
  await act(async () => { await pending })
  expect(screen.getByText('Session report completeness could not be verified.')).toBeInTheDocument()
  await act(async () => { await vi.advanceTimersByTimeAsync(0) })
  expect(status).toHaveBeenCalledTimes(2)
  expect(status.mock.calls[0]![3]).toBe(true)
  expect(status.mock.calls[1]![3]).toBeUndefined()
  expect(screen.queryByText('Session report completeness could not be verified.')).toBeNull()
})

it('retains known cache tokens when another selected segment lacks them', async () => {
  const row = { sessionId: 'partial', project: 'partial', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 2, turns: 2,
    inputTokens: 200, outputTokens: 40, cacheReadTokens: 9000, cacheWriteTokens: 500, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0,
    contributions: { segments: [
      { day: '2026-06-01', category: 'coding', branch: null, models: { model: 1 }, prs: [], cost: 1, calls: 1, savingsUSD: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 800, cacheWriteTokens: 30 },
      { day: '2026-06-01', category: 'coding', branch: null, models: { model: 1 }, prs: [], cost: 1, calls: 1, savingsUSD: 0, inputTokens: 100, outputTokens: 20 },
    ] } }
  bridge.getSessionsContributions.mockResolvedValue([row])
  const { container } = render(<Sessions period="week" provider="all" sort="tokens" filters={{ ...EMPTY_FILTERS, days: ['2026-06-01'] }} />)
  await act(async () => {})
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('≥1.1K tokens in selection (some cache tokens unavailable)')
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('cache read ≥800 · cache write ≥30')
  expect(container.querySelector('.session-row')).toHaveTextContent('≥1.1K')
})

it('labels a restored pre-status session snapshot as cached until verified', async () => {
  const statusBridge = bridge as typeof bridge & { getSessionsWithStatus?: ReturnType<typeof vi.fn> }
  statusBridge.getSessionsWithStatus = vi.fn(() => new Promise(() => {}))
  const key = reportMemoKey('sessions', 'week', 'all')
  primePolledMemo(key, [])
  __resetPolledMemo()
  render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  expect(screen.getByText('Cached session report · not yet verified.')).toBeInTheDocument()
})

it('marks old rows with missing cache counters as lower bounds', async () => {
  const row = { sessionId: 'old', project: 'old', provider: 'codex', models: ['model'], cost: 1, savingsUSD: 0, calls: 1, turns: 1,
    inputTokens: 100, outputTokens: 20, cacheWriteTokens: 0, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0 }
  bridge.getSessions.mockResolvedValue([row])
  const { container } = render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('≥120 tokens')
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('cache read —')
  expect(container.querySelector('.sessions-summary')).toHaveTextContent('cache tokens unavailable')
})


it('keeps the as-of preview through six incomplete reports until a complete report arrives', async () => {
  vi.useFakeTimers()
  const statusBridge = bridge as typeof bridge & { getSessionsWithStatus?: ReturnType<typeof vi.fn> }
  const status = vi.fn()
  for (let i = 0; i < 6; i++) status.mockResolvedValueOnce({ rows: [], reportComplete: false })
  status.mockResolvedValue({ rows: [], reportComplete: true })
  statusBridge.getSessionsWithStatus = status
  const key = reportMemoKey('sessions', 'today', 'all')
  const now = new Date().toISOString()
  const row = { sessionId: 'sample', project: 'demo', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1, inputTokens: 3, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: now, endedAt: now, durationMs: 0 }
  render(<Sessions period="today" provider="all" hasCompleteOverview overviewSessions={{ key, rows: [row], capturedAt: Date.now(), asOf: now }} />)
  await act(async () => { await vi.advanceTimersByTimeAsync(250) })
  expect(status).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/Overview snapshot at/)).toBeInTheDocument()
  expect(screen.getByText('Session report is incomplete; recent activity may be missing.')).toBeInTheDocument()
  for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
  expect(status).toHaveBeenCalledTimes(6)
  expect(screen.getByText(/Overview snapshot at/)).toBeInTheDocument()
  await act(async () => { await vi.advanceTimersByTimeAsync(2500) })
  expect(status).toHaveBeenCalledTimes(7)
  await act(async () => { await vi.advanceTimersByTimeAsync(10_000) })
  expect(status).toHaveBeenCalledTimes(7)
  expect(screen.queryByText(/Overview snapshot at/)).toBeNull()
  expect(screen.getByText(/No sessions in this range yet/)).toBeInTheDocument()
})

it.each([true, false])('uses only evidenced cache tokens in an investigation: %s', async complete => {
  const row = { sessionId: 'slice', project: 'slice', provider: 'codex', models: ['model'], cost: 2, savingsUSD: 0, calls: 1, turns: 1,
    inputTokens: 1000, outputTokens: 200, cacheReadTokens: 9000, cacheWriteTokens: 500, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0,
    contributions: { segments: [{ day: '2026-06-01', category: 'coding', branch: null, models: { model: 1 }, prs: [], cost: 1, calls: 1, savingsUSD: 0, inputTokens: 100, outputTokens: 20,
      ...(complete ? { cacheReadTokens: 800, cacheWriteTokens: 30 } : {}) }] } }
  bridge.getSessionsContributions.mockResolvedValue([row])
  const { container } = render(<Sessions period="week" provider="all" sort="tokens" filters={{ ...EMPTY_FILTERS, days: ['2026-06-01'] }} />)
  await act(async () => {})
  const summary = container.querySelector('.sessions-summary')
  if (complete) {
    expect(summary).toHaveTextContent('950 tokens in selection')
    expect(summary).toHaveTextContent('input + output 120 · cache read 800 · cache write 30')
  } else {
    expect(summary).toHaveTextContent('≥120 tokens in selection (some cache tokens unavailable)')
    expect(summary).not.toHaveTextContent('9K')
  }
})

it('shows a mixed session with its Fast premium and keeps pending charges distinct from zero', async () => {
  const base = { project: 'sample', provider: 'codex', models: ['model'], savingsUSD: 0, turns: 1, inputTokens: 3, outputTokens: 4,
    cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T00:00:00Z', durationMs: 0 }
  bridge.getSessions.mockResolvedValue([
    { ...base, sessionId: 'mixed', cost: 7, calls: 2, speedBreakdown: {
      standard: { calls: 1, tokens: 3, costUSD: 1 }, fast: { calls: 1, tokens: 4, costUSD: 6, premiumUSD: 3 },
    } },
    { ...base, sessionId: 'unknown', cost: 0, calls: 1, speedBreakdown: { fast: { calls: 1, tokens: 7, costUSD: 0, unpricedCalls: 1, premiumUSD: null } } },
  ])
  render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  const missing = screen.getByRole('button', { name: /unknown/ })
  expect(missing).toHaveTextContent('Pending pricing')
  expect(missing).not.toHaveTextContent('$0.00')
  const mixed = screen.getByRole('button', { name: /mixed/i })
  expect(mixed).toHaveTextContent('Mixed · Fast')
  fireEvent.click(mixed)
  const details = within(await screen.findByRole('group', { name: 'Usage by mode' }))
  expect(details.getByText('Standard')).toBeInTheDocument()
  expect(details.getByText('Fast')).toBeInTheDocument()
  expect(details.getByText('$3.00')).toBeInTheDocument()
})

it('identifies both accounts in the row and shows the split in the session drawer', async () => {
  const sample = { sessionId: 'multi', project: 'demo', provider: 'codex', models: ['a', 'b'], calls: 2, cost: 7, savingsUSD: 0,
    turns: 2, inputTokens: 75, outputTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0,
    startedAt: '2026-06-01T00:00:00Z', endedAt: '2026-06-01T01:00:00Z', durationMs: 3600000,
    accountBreakdown: [
      { provider: 'codex', id: 'a', label: 'ChatGPT Codex', calls: 1, costUSD: 5, tokens: 60 },
      { provider: 'minimax', id: 'b', label: 'MiniMax', calls: 1, costUSD: 2, tokens: 40 },
    ] }
  bridge.getSessions.mockResolvedValue([sample])
  render(<Sessions period="week" provider="all" />)
  await act(async () => {})
  const row = screen.getByRole('button', { name: /multi/ })
  expect(row).toHaveTextContent('ChatGPT Codex')
  expect(row).toHaveTextContent('MiniMax')
  fireEvent.click(row)
  const detail = within(await screen.findByRole('group', { name: 'Session by account' }))
  expect(detail.getByText('$5.00')).toBeInTheDocument()
  expect(detail.getByText('$2.00')).toBeInTheDocument()
})
