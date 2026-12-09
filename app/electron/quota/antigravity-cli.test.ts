import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { userInfo } from 'node:os'
import { PassThrough } from 'node:stream'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createAntigravityCliReader, decodeAntigravityCliUsage, fetchAntigravityCliQuota } from './antigravity-cli'
import usage from './fixtures/antigravity-cli-usage.json'

vi.mock('node:child_process', { spy: true })

const group = usage.command.data.groups[0]!
const exhausted = group.buckets[0]!
const withBuckets = (buckets: unknown[]) => ({
  ...usage,
  command: { ...usage.command, data: { ...usage.command.data, groups: [{ ...group, buckets }] } },
})
const alternateCounters = {
  input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0,
}
const stdout = JSON.stringify(usage)
const agy = '/fake-home/.local/bin/agy'
const hardenedArgs = ['usage', '--json']
const help = 'Usage of agy:\n  -p Prompt\n\nAvailable subcommands:\n  usage           Show account quota usage\n'
const active = () => new AbortController().signal

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('official Antigravity CLI output', () => {
  it.each([
    ['original', usage.usage],
    ['alternate', alternateCounters],
    ['alternate with an extra zero counter', { ...alternateCounters, extra_tokens: 0 }],
  ])('decodes the %s envelope with four enabled windows', (_shape, counters) => {
    expect(decodeAntigravityCliUsage({ ...usage, usage: counters })).toEqual([
      { label: 'Fixture Group A · Fixture Bucket A1 · weekly', percent: 1, resetsAt: '2026-11-24T12:00:00.000Z' },
      { label: 'Fixture Group A · Fixture Bucket A2 · daily', percent: 0, resetsAt: '2026-11-23T00:00:00.000Z' },
      { label: 'Fixture Group B · Fixture Bucket B2 · weekly', percent: 0.25, resetsAt: '2026-11-24T13:00:00.000Z' },
      { label: 'Fixture Group C · Fixture Bucket C1 · weekly', percent: 0.5, resetsAt: '2026-11-24T14:00:00.000Z' },
    ])
  })

  it.each([
    ['nonzero extra counter', { ...alternateCounters, extra_tokens: 1 }],
    ['missing counter', { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0 }],
    ['mixed incomplete schemas', {
      input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, reasoning_output_tokens: 0,
    }],
    ['string counter', { ...alternateCounters, total_tokens: '0' }],
    ['nonnumeric extra counter', { ...alternateCounters, extra_tokens: false }],
  ])('rejects the alternate counter envelope with %s', (_reason, counters) => {
    expect(decodeAntigravityCliUsage({ ...usage, usage: counters })).toEqual([])
  })

  it('rejects wrong commands, failed envelopes and any evidence of a model turn', () => {
    for (const invalid of [
      { ...usage, command: { ...usage.command, name: '/usage' } },
      { ...usage, status: 'success' },
      { ...usage, status: 'ERROR' },
      { ...usage, num_turns: 1 },
      { ...usage, num_turns: '0' },
      { ...usage, num_turns: undefined },
      { ...usage, conversation_id: 'fixture-conversation' },
      { ...usage, conversation_id: undefined },
      { ...usage, usage: {} },
      { ...usage, usage: { ...usage.usage, input_tokens: undefined } },
      { ...usage, usage: { ...usage.usage, output_tokens: '0' } },
      { ...usage, usage: { ...usage.usage, reasoning_output_tokens: 1 } },
      { ...usage, usage: { ...usage.usage, total_tokens: 1 } },
      { status: 'SUCCESS', result: usage.command.data },
    ]) expect(decodeAntigravityCliUsage(invalid)).toEqual([])
  })

  it('rejects the entire result if any active bucket or group is malformed', () => {
    for (const bad of [
      null, {}, { ...exhausted, disabled: 'false' }, { ...exhausted, remaining_fraction: undefined },
      { ...exhausted, remaining_fraction: '0' }, { ...exhausted, remaining_fraction: -1 },
      { ...exhausted, remaining_fraction: 2 }, { ...exhausted, remaining_fraction: Infinity },
      { ...exhausted, reset_time: null }, { ...exhausted, reset_time: 'invalid' },
      { ...exhausted, reset_time: '2026-02-30T12:00:00Z' },
      { ...exhausted, reset_time: '2026-11-24T24:00:00Z' },
    ]) expect(decodeAntigravityCliUsage(withBuckets([exhausted, bad]))).toEqual([])
    const malformedGroup = structuredClone(usage)
    malformedGroup.command.data.groups.push({ ...group, name: '' })
    expect(decodeAntigravityCliUsage(malformedGroup)).toEqual([])
  })

  it('rejects duplicate model windows even when their bucket labels differ', () => {
    expect(decodeAntigravityCliUsage(withBuckets([exhausted, { ...exhausted, name: 'Other', remaining_fraction: 1 }]))).toEqual([])
    expect(decodeAntigravityCliUsage(withBuckets([
      { ...exhausted, window: '5h' },
      { ...exhausted, window: 'Five Hour', name: 'Other' },
    ]))).toEqual([])
  })

  it('skips explicitly disabled rows and allows an omitted reset on an active zero', () => {
    const disabled = { disabled: true }
    expect(decodeAntigravityCliUsage(withBuckets([disabled]))).toEqual([])
    expect(decodeAntigravityCliUsage(withBuckets([disabled, { ...exhausted, reset_time: undefined }]))).toEqual([
      { label: 'Fixture Group A · Fixture Bucket A1 · weekly', percent: 1, resetsAt: null },
    ])
  })
})

describe('desktop Antigravity quota command', () => {
  it('lets Plans use a validated read already started by a widget', async () => {
    let enter!: () => void
    let finish!: (text: string) => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === '--help') return help
      enter()
      return new Promise<string>(resolve => { finish = resolve })
    })
    const cli = createAntigravityCliReader({ executable: async () => agy, run })
    const widget = cli()
    await entered
    const cancelledPlans = new AbortController()
    const cancelledRead = cli(cancelledPlans.signal, true)
    cancelledPlans.abort()
    expect(await cancelledRead).toBeNull()

    const plansReader = vi.fn(cli)
    const plans = fetchAntigravityCliQuota(active(), true, plansReader)
    await vi.waitFor(() => expect(plansReader).toHaveBeenCalledOnce())
    finish(stdout)
    expect(await widget).toHaveLength(4)
    expect(await plans).toMatchObject({ connection: 'connected', source: 'antigravity-cli' })
    expect(run.mock.calls.map(([, args]) => args)).toEqual([['--help'], hardenedArgs])
  })

  it('spawns without shell, stdin or inherited credentials and kills excess output', async () => {
    const kill = vi.fn()
    const mockSpawn = vi.mocked(spawn).mockImplementation((_file, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill })
      queueMicrotask(() => {
        if (Array.isArray(args) && args[0] === '--help') child.stderr.write(help)
        else {
          child.stdout.write(stdout)
          child.stderr.write(Buffer.alloc(256 * 1024))
        }
        child.emit('close', 0, null)
      })
      return child as unknown as ReturnType<typeof spawn>
    })
    const cli = createAntigravityCliReader({ executable: async () => agy })
    expect(await cli()).toBeNull()
    expect(mockSpawn.mock.calls.map(([file, args]) => [file, args])).toEqual([
      [agy, ['--help']],
      [agy, hardenedArgs],
    ])
    for (const [, , options] of mockSpawn.mock.calls) {
      expect(options).toMatchObject({ shell: false, cwd: '/', stdio: ['ignore', 'pipe', 'pipe'] })
      expect(options?.env).toEqual({
        HOME: userInfo().homedir,
        PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      })
    }
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
  })

  it('uses only the registered quota command and never falls back to print mode', async () => {
    const run = vi.fn(async (_path: string, args: string[]) => args[0] === '--help' ? help : stdout)
    const cli = createAntigravityCliReader({ executable: async () => agy, run })
    const row = await fetchAntigravityCliQuota(active(), false, cli)
    expect(row).toMatchObject({ connection: 'connected', source: 'antigravity-cli', primary: { percent: 1 } })
    expect(run.mock.calls).toEqual([[agy, ['--help'], expect.any(AbortSignal)], [agy, hardenedArgs, expect.any(AbortSignal)]])
    run.mockClear().mockResolvedValueOnce('Available subcommands:\n  update   Update CLI\n')
    expect((await fetchAntigravityCliQuota(active(), false, cli)).connection).toBe('disconnected')
    expect(run.mock.calls.map(([, args]) => args)).toEqual([['--help']])
  })

  it('times out, rejects overlapping calls and discards a late answer', async () => {
    vi.useFakeTimers()
    let finish!: (value: string) => void
    const run = vi.fn(async (_file: string, args: string[]) => args[0] === '--help' ? help
      : new Promise<string>(resolve => { finish = resolve }))
    const cli = createAntigravityCliReader({ executable: async () => agy, run, timeoutMs: 25 })
    const first = cli()
    await vi.advanceTimersByTimeAsync(0)
    expect(run).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(25)
    expect(await first).toBeNull()
    expect(await cli()).toBeNull()
    expect(run).toHaveBeenCalledTimes(2)
    finish(stdout)
    await vi.advanceTimersByTimeAsync(0)
    run.mockResolvedValueOnce(help).mockResolvedValueOnce(stdout)
    expect(await cli()).toHaveLength(4)
    expect(run).toHaveBeenCalledTimes(4)
  })

  it('cancels promptly on disconnect and suppresses rejected or oversized output', async () => {
    const parent = new AbortController()
    const run = vi.fn(async (_file: string, args: string[], signal: AbortSignal) => {
      if (args[0] === '--help') return help
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Error('private output')), { once: true })
        parent.abort()
      })
    })
    const cli = createAntigravityCliReader({ executable: async () => agy, run })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect((await fetchAntigravityCliQuota(parent.signal, false, cli)).connection).toBe('transientFailure')
    expect(warn).not.toHaveBeenCalled()
    const oversized = createAntigravityCliReader({ executable: async () => agy,
      run: async (_file, args) => args[0] === '--help' ? help : stdout + ' '.repeat(1024 * 1024) })
    expect((await fetchAntigravityCliQuota(active(), false, oversized)).connection).toBe('transientFailure')
  })

  it('kills a child when cancellation lands before the spawn listener is registered', async () => {
    const parent = new AbortController()
    const kill = vi.fn()
    const mockSpawn = vi.mocked(spawn).mockImplementation((_file, args) => {
      const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill })
      if (Array.isArray(args) && args[0] === '--help') {
        queueMicrotask(() => {
          child.stderr.write(help)
          child.emit('close', 0, null)
        })
      } else {
        parent.abort()
        queueMicrotask(() => child.emit('close', 0, null))
      }
      return child as unknown as ReturnType<typeof spawn>
    })
    const cli = createAntigravityCliReader({ executable: async () => agy })
    expect(await cli(parent.signal)).toBeNull()
    expect(mockSpawn).toHaveBeenCalledTimes(2)
    expect(kill).toHaveBeenCalledExactlyOnceWith('SIGKILL')
  })
})
