// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

const bridge = vi.hoisted(() => ({ onDataChanged: vi.fn<(cb: (event: { source: 'local' | 'mirror' }) => void) => () => void>() }))
vi.mock('../lib/ipc', () => ({ codeburn: bridge, normalizeCliError: (error: unknown) => error }))
vi.resetModules()
const { usePolled, usePolledInFlight, sharedPolledRequest, __resetPolledMemo } = await import('./usePolled')
afterEach(() => { vi.useRealTimers(); bridge.onDataChanged.mockReset(); __resetPolledMemo() })

it('paints cached data and revalidates a quick return', async () => {
  bridge.onDataChanged.mockReturnValue(() => {})
  const fetcher = vi.fn(async (key: string) => key + fetcher.mock.calls.length)
  const { result, rerender } = renderHook(({ key }) => usePolled(() => fetcher(key), [key], { memoKey: key, intervalMs: null }), { initialProps: { key: 'a' } })
  await act(async () => {})
  rerender({ key: 'b' }); await act(async () => {})
  rerender({ key: 'a' })
  expect(result.current.data).toBe('a1')
  await act(async () => {})
  expect(fetcher.mock.calls.map(call => call[0])).toEqual(['a', 'b', 'a'])
  expect(result.current.data).toBe('a3')
})

it('joins a prefetch and revalidates a change arriving during the request', async () => {
  vi.useFakeTimers()
  let notify: ((event: { source: 'local' | 'mirror' }) => void) | undefined
  bridge.onDataChanged.mockImplementation(cb => { notify = cb; return () => {} })
  let resolve!: (value: string) => void
  const fetcher = vi.fn().mockImplementationOnce(() => new Promise<string>(r => { resolve = r })).mockResolvedValue('new')
  const prefetched = sharedPolledRequest('shared', fetcher)
  const { result } = renderHook(() => usePolled(fetcher, [], { memoKey: 'shared', intervalMs: 30_000, subscribeChanges: true }))
  await act(async () => {})
  expect(fetcher).toHaveBeenCalledTimes(1)
  act(() => notify!({ source: 'mirror' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  expect(fetcher).toHaveBeenCalledTimes(1)
  await act(async () => { resolve('old'); await prefetched })
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  expect(fetcher).toHaveBeenCalledTimes(2)
  expect(result.current.data).toBe('new')
})

it('does not subscribe in manual mode', async () => {
  const fetcher = vi.fn().mockResolvedValue('x')
  renderHook(() => usePolled(fetcher, [], { memoKey: 'manual', intervalMs: null, subscribeChanges: true }))
  await act(async () => {})
  expect(bridge.onDataChanged).not.toHaveBeenCalled()
})

it('starts a new request on rapid return and ignores the abandoned result', async () => {
  bridge.onDataChanged.mockReturnValue(() => {})
  const pending: Array<{ key: string; resolve: (value: string) => void }> = []
  const fetcher = vi.fn((key: string) => new Promise<string>(resolve => pending.push({ key, resolve })))
  const { result, rerender } = renderHook(({ key }) => usePolled(() => fetcher(key), [key], { memoKey: key, intervalMs: null }), { initialProps: { key: 'a' } })
  await act(async () => {})
  rerender({ key: 'b' }); await act(async () => {})
  rerender({ key: 'a' }); await act(async () => {})
  expect(pending.map(row => row.key)).toEqual(['a', 'b', 'a'])
  await act(async () => { pending[2]!.resolve('new'); await Promise.resolve() })
  await act(async () => { pending[0]!.resolve('old'); await Promise.resolve() })
  expect(result.current.data).toBe('new')
})

it('retains a complete result and retries a transient incomplete response', async () => {
  vi.useFakeTimers()
  bridge.onDataChanged.mockReturnValue(() => {})
  const fetcher = vi.fn().mockResolvedValueOnce({ calls: 10 }).mockResolvedValueOnce({ calls: 11, stale: true, hydration: { complete: false } }).mockResolvedValue({ calls: 11 })
  const { result } = renderHook(() => usePolled(fetcher, [], { memoKey: 'partial', intervalMs: 30_000, retryIncomplete: true }))
  await act(async () => {})
  act(() => result.current.refresh()); await act(async () => {})
  expect(result.current.data).toEqual({ calls: 10 })
  expect(result.current.degraded).toMatchObject({ calls: 11 })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(result.current.data).toEqual({ calls: 11 })
  expect(fetcher).toHaveBeenCalledTimes(3)
})

it('stops retrying incomplete responses after three attempts', async () => {
  vi.useFakeTimers()
  bridge.onDataChanged.mockReturnValue(() => {})
  const fetcher = vi.fn().mockResolvedValueOnce({ calls: 10 }).mockResolvedValue({ calls: 11, stale: true })
  const { result } = renderHook(() => usePolled(fetcher, [], { memoKey: 'bounded', intervalMs: 30_000, retryIncomplete: true }))
  await act(async () => {})
  act(() => result.current.refresh()); await act(async () => {})
  for (let n = 0; n < 6; n++) await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(fetcher).toHaveBeenCalledTimes(5)
  expect(result.current.data).toEqual({ calls: 10 })
})

it('retires busy state immediately when a desktop poll is disabled', async () => {
  bridge.onDataChanged.mockReturnValue(() => {})
  const fetcher = vi.fn(() => new Promise<string>(() => {}))
  const { result, rerender } = renderHook(({ enabled }) => ({ report: usePolled(fetcher, [], { enabled, memoKey: 'disabled', intervalMs: 30_000 }), busy: usePolledInFlight() }), { initialProps: { enabled: true } })
  await act(async () => {})
  expect(result.current.report.loading).toBe(true)
  expect(result.current.busy).toBe(true)
  rerender({ enabled: false })
  expect(result.current.report.loading).toBe(false)
  expect(result.current.report.switching).toBe(false)
  expect(result.current.busy).toBe(false)
})


it('does not rejoin a retired coalesced request after disable and enable', async () => {
  bridge.onDataChanged.mockReturnValue(() => {})
  const resolvers: Array<(value: string) => void> = []
  const fetcher = vi.fn(() => new Promise<string>(resolve => { resolvers.push(resolve) }))
  const { result, rerender } = renderHook(({ enabled }) => usePolled(fetcher, [], { enabled, memoKey: 'retired', intervalMs: null, coalescePending: true }), { initialProps: { enabled: true } })
  await act(async () => {})
  rerender({ enabled: false }); rerender({ enabled: true })
  await act(async () => {})
  expect(fetcher).toHaveBeenCalledTimes(2)
  await act(async () => { resolvers[1]!('new') })
  await act(async () => { resolvers[0]!('old') })
  expect(result.current.data).toBe('new')
})

it('lets a mirror publication advance a throttled local refresh without duplicating a burst', async () => {
  vi.useFakeTimers()
  let notify!: (event: { source: 'local' | 'mirror' }) => void
  bridge.onDataChanged.mockImplementation(cb => { notify = cb; return () => {} })
  const fetcher = vi.fn().mockResolvedValue({ calls: 1 })
  renderHook(() => usePolled(fetcher, [], { memoKey: 'live', intervalMs: 30_000, subscribeChanges: true }))
  await act(async () => {})
  act(() => notify({ source: 'local' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  expect(fetcher).toHaveBeenCalledTimes(2)
  act(() => notify({ source: 'local' }))
  await act(async () => { await vi.advanceTimersByTimeAsync(300) })
  expect(fetcher).toHaveBeenCalledTimes(2)
  act(() => {
    notify({ source: 'mirror' })
    notify({ source: 'mirror' })
    notify({ source: 'local' })
  })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(fetcher).toHaveBeenCalledTimes(3)
  await act(async () => { await vi.advanceTimersByTimeAsync(5000) })
  expect(fetcher).toHaveBeenCalledTimes(3)
})
