import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ callback: undefined as undefined | ((event: string, name: string | null) => void), missing: false }))
vi.mock('node:fs', () => ({ watch: (_root: string, _opts: unknown, callback: typeof state.callback) => {
  if (state.missing) throw new Error('missing')
  state.callback = callback
  return Object.assign(new EventEmitter(), { close: vi.fn() })
} }))
import { watchMirrorChanges } from './data-changes'

afterEach(() => { state.callback = undefined; state.missing = false; vi.useRealTimers() })

it('coalesces published usage and ignores sync metadata and temporary files', async () => {
  vi.useFakeTimers()
  const emit = vi.fn()
  const stop = watchMirrorChanges('/synthetic/mirrors', emit)
  state.callback!('rename', 'sync-state.json')
  state.callback!('rename', 'devices-meta.json')
  state.callback!('rename', 'a/daily.json.tmp')
  await vi.advanceTimersByTimeAsync(400)
  expect(emit).not.toHaveBeenCalled()
  state.callback!('rename', 'a/daily.json')
  state.callback!('rename', 'a/sessions/2026-12.json')
  await vi.advanceTimersByTimeAsync(300)
  expect(emit).toHaveBeenCalledTimes(1)
  stop()
})

it('reports a mirror directory discovered after startup', async () => {
  vi.useFakeTimers()
  state.missing = true
  const emit = vi.fn()
  const stop = watchMirrorChanges('/synthetic/mirrors', emit)
  state.missing = false
  await vi.advanceTimersByTimeAsync(2300)
  expect(emit).toHaveBeenCalledTimes(1)
  stop()
})
