import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawn, type ChildProcess } from 'child_process'
import { mkdtemp, mkdir, writeFile, rm, utimes } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { parseAllSessions, clearSessionCache } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { MirrorStore } from '../src/hub/mirror-store.js'
import { readCacheOnDisk } from './fixtures/session-cache-io.js'

const DAY_MS = 24 * 60 * 60 * 1000

// End-to-end for the progressive cold start of the resident serve child
// (#1110): a cold cache is answered from the files the requested period can
// show, the answer says so in-band, and the background fill converges the
// on-disk cache to exactly what a full cold parse would have written.
describe('codeburn serve --stdio progressive cold start', () => {
  let home: string
  let child: ChildProcess
  let buffer = ''
  const waiters = new Map<number, (msg: Record<string, unknown>) => void>()
  let readyResolve: () => void
  const ready = new Promise<void>(resolve => { readyResolve = resolve })

  function request(id: number, args: string[]): Promise<Record<string, unknown>> {
    return new Promise(resolve => {
      waiters.set(id, resolve)
      child.stdin!.write(JSON.stringify({ id, args }) + '\n')
    })
  }

  async function session(name: string, ageDays: number): Promise<void> {
    const dir = join(home, '.claude', 'projects', 'proj')
    await mkdir(dir, { recursive: true })
    const at = new Date(Date.now() - ageDays * DAY_MS)
    const path = join(dir, `${name}.jsonl`)
    await writeFile(path, JSON.stringify({
      type: 'assistant',
      sessionId: name,
      timestamp: at.toISOString(),
      cwd: '/tmp/proj',
      message: {
        id: `msg-${name}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [], usage: { input_tokens: 100, output_tokens: 50 },
      },
    }) + '\n')
    await utimes(path, at, at)
  }

  const PAYLOAD_ARGS = ['status', '--format', 'menubar-json', '--period', 'week', '--no-timeline', '--no-optimize']

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), 'serve-progressive-'))
    await session('recent', 1)
    await session('today', 0)
    await session('future', -1)
    await session('old', 200)

    child = spawn(process.execPath, ['--import', 'tsx', join(__dirname, '..', 'src', 'cli.ts'), 'serve', '--stdio'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {
        ...process.env,
        HOME: home, USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        CODEBURN_CACHE_DIR: join(home, 'cache'),
        CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop-sessions'),
        // The desktop app's opt-in: only a client that renders the indexing
        // indicator may be answered partially.
        CODEBURN_SERVE_PROGRESSIVE: '1',
        CODEBURN_DESKTOP_REPORTS: '1',
        // The fill normally waits for the client's opening burst to land.
        CODEBURN_SERVE_FILL_DELAY_MS: '200',
      },
    })
    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      buffer += chunk
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim()
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line) as Record<string, unknown>
        if (msg['ready']) { readyResolve(); continue }
        // Progress frames keep a waiting client's watchdog armed; they are not
        // the answer.
        if (typeof msg['progress'] === 'string') continue
        const waiter = waiters.get(msg['id'] as number)
        if (waiter) { waiters.delete(msg['id'] as number); waiter(msg) }
      }
    })
    await ready
  }, 60_000)

  afterAll(async () => {
    child?.kill('SIGKILL')
    await rm(home, { recursive: true, force: true })
  })

  it('answers cold with labelled partial data, then converges to complete', async () => {
    const first = await request(1, PAYLOAD_ARGS)
    expect(first['ok']).toBe(true)
    const partial = JSON.parse(first['output'] as string) as {
      hydration?: { complete: boolean; indexedFiles: number; totalFiles: number }
      stale?: boolean
    }
    // Explicit partiality: a consumer can tell this apart from a final answer
    // programmatically, and it is NOT the unrelated `stale` claim.
    expect(partial.hydration?.complete).toBe(false)
    expect(partial.hydration!.totalFiles).toBeGreaterThan(partial.hydration!.indexedFiles)
    expect(partial.stale).toBeUndefined()
    expect(partial).not.toHaveProperty('desktopModels')
    expect(partial).not.toHaveProperty('desktopSessions')
    expect(partial).not.toHaveProperty('desktopSpendFlow')

    // Poll the way every consumer does. The partial answer is never memoized,
    // so a later poll re-derives (or picks up the fill's converged payload).
    let converged: { hydration?: { complete: boolean; indexedFiles: number; totalFiles: number } } | null = null
    for (let id = 2; id < 40; id++) {
      const response = await request(id, PAYLOAD_ARGS)
      const payload = JSON.parse(response['output'] as string)
      // Convergence = the hydration block disappears (absence means complete).
      if (payload.hydration === undefined) { converged = payload; break }
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    expect(converged).not.toBeNull()
    expect(converged!.hydration).toBeUndefined()
  }, 60_000)

  it('shares complete desktop reports equal to the three direct reports without titles', async () => {
    const status = JSON.parse((await request(100, PAYLOAD_ARGS)).output as string)
    const models = JSON.parse((await request(101, ['models', '--format', 'json', '--period', 'week', '--min-cost', '0'])).output as string)
    const sessions = JSON.parse((await request(102, ['sessions', '--format', 'json', '--period', 'week'])).output as string)
    const flow = JSON.parse((await request(103, ['spend', '--format', 'flow-json', '--period', 'week'])).output as string)
    const withoutTitles = (row: Record<string, unknown>): Record<string, unknown> => {
      const { title: _title, subagents, ...safe } = row
      return { ...safe, ...(Array.isArray(subagents) ? { subagents: subagents.map(withoutTitles) } : {}) }
    }
    expect(status.desktopModels).toEqual(models)
    expect(status.desktopSessions).toEqual(sessions.map(withoutTitles))
    expect(status.desktopSpendFlow).toEqual(flow)
    expect(JSON.stringify(status.desktopSessions)).not.toContain('"title"')
    expect(JSON.stringify(status.desktopSessions)).not.toContain('"summary"')
    const filtered = JSON.parse((await request(104, [...PAYLOAD_ARGS, '--provider', 'claude'])).output as string)
    expect(filtered).not.toHaveProperty('desktopModels')
    expect(filtered).not.toHaveProperty('desktopSessions')
    expect(filtered).not.toHaveProperty('desktopSpendFlow')
    const today = JSON.parse((await request(105, ['status', '--format', 'menubar-json', '--period', 'today', '--no-timeline', '--no-optimize'])).output as string)
    expect(today).not.toHaveProperty('desktopModels')
    expect(Array.isArray(today.desktopSessions)).toBe(true)
    expect(today.desktopSessionsAsOf).toBe(today.desktopTodaySessionsAsOf)
    expect(today.desktopTodaySessions).toEqual(today.desktopSessions)
    expect(Number.isFinite(Date.parse(today.desktopSessionsAsOf))).toBe(true)
    expect(Array.isArray(status.desktopTodaySessions)).toBe(true)
    expect(Number.isFinite(Date.parse(status.desktopTodaySessionsAsOf))).toBe(true)
    expect(status.desktopTodaySessions).toEqual(today.desktopSessions)
    expect(JSON.stringify(status.desktopTodaySessions)).toContain('today')
    expect(JSON.stringify(status.desktopTodaySessions)).not.toContain('future')
    const accounted = JSON.parse((await request(106, [...PAYLOAD_ARGS, '--account', 'all'])).output as string)
    expect(accounted).not.toHaveProperty('desktopModels')
    expect(accounted).not.toHaveProperty('desktopSessions')
    expect(accounted).not.toHaveProperty('desktopSpendFlow')
  }, 60_000)

  it('shares all-device reports with harness fallback and unrelated Claude rules', async () => {
    const configDir = join(home, '.config', 'codeburn')
    await mkdir(configDir, { recursive: true })
    const configPath = join(configDir, 'config.json')
    await writeFile(configPath, JSON.stringify({
      harnessAccountFallback: true,
      accountBackfillRules: [{ provider: 'claude', id: 'claude-example', deviceId: 'local', configDir: '/synthetic', dailyDate: '2000-01-01', from: '2000-01-01T00:00:00Z', until: '2000-01-02T00:00:00Z' }],
    }))
    try {
      const status = JSON.parse((await request(110, [...PAYLOAD_ARGS, '--device', 'all'])).output as string)
      const models = JSON.parse((await request(111, ['models', '--format', 'json', '--period', 'week', '--min-cost', '0', '--device', 'all'])).output as string)
      const sessions = JSON.parse((await request(112, ['sessions', '--format', 'json', '--period', 'week', '--device', 'all'])).output as string)
      const flow = JSON.parse((await request(113, ['spend', '--format', 'flow-json', '--period', 'week', '--device', 'all'])).output as string)
      const safe = (row: Record<string, unknown>): Record<string, unknown> => {
        const { title: _title, account, subagents, ...rest } = row
        const a = account as { id?: string; provider?: string } | undefined
        const safeAccount = a?.id === 'harness:claude' && a.provider === 'claude'
          ? { id: 'harness:claude', provider: 'claude', label: 'Claude（工具）' } : undefined
        return { ...rest, ...(safeAccount ? { account: safeAccount } : {}), ...(Array.isArray(subagents) ? { subagents: subagents.map(safe) } : {}) }
      }
      expect(sessions.some((row: { account?: { id: string } }) => row.account?.id === 'harness:claude')).toBe(true)
      const scoped = JSON.parse((await request(114, ['sessions', '--format', 'json', '--period', 'week', '--device', 'all', '--account', 'harness:claude'])).output as string)
      expect(scoped.length).toBeGreaterThan(0)
      expect(scoped.every((row: { account?: { id: string } }) => row.account?.id === 'harness:claude')).toBe(true)
      expect(status.desktopModels).toEqual(models)
      expect(status.desktopSessions).toEqual(sessions.map(safe))
      expect(status.desktopSpendFlow).toEqual(flow)
      expect(status).not.toHaveProperty('desktopTodaySessions')
    } finally { await writeFile(configPath, '{}') }
  }, 60_000)

  it('checks complete all-device detail reports against the same sources as their overview', async () => {
    const commands = [
      ['sessions', '--format', 'json'],
      ['models', '--format', 'json', '--min-cost', '0'],
      ['spend', '--format', 'flow-json'],
    ]
    const expected = await Promise.all(commands.map(async (cmd, i) => {
      const result = await request(140 + i, [...cmd, '--device', 'all', '--period', 'week'])
      return JSON.parse(result.output as string)
    }))
    const overview = await request(143, [...PAYLOAD_ARGS, '--device', 'all'])
    for (const [i, cmd] of commands.entries()) {
      const result = await request(144 + i, [...cmd.slice(0, 3), '--period', 'week', ...cmd.slice(3), '--device', 'all'])
      expect(JSON.parse(result.output as string)).toEqual(expected[i])
      expect(result.generation).toEqual(overview.generation)
      if (i === 0) expect(result.reportComplete).toBe(true)
    }
    const today = await request(147, [...PAYLOAD_ARGS.slice(0, 4), 'today', '--no-timeline', '--no-optimize', '--device', 'all'])
    const direct = await request(148, ['sessions', '--format', 'json', '--period', 'today', '--device', 'all'])
    expect(direct.generation).not.toEqual(today.generation)
    const filtered = await request(149, ['models', '--format', 'json', '--period', 'week', '--min-cost', '0', '--device', 'all', '--provider', 'codex'])
    expect(JSON.parse(filtered.output as string)).toEqual([])
  }, 60_000)

  it('reuses checked usage across sync heartbeats while tracking device, account and day changes', async () => {
    const dir = join(home, 'cache', 'mirrors')
    const device = join(dir, 'peer')
    const meta = (lastSyncAt: string, name = 'Peer') => writeFile(join(dir, 'devices-meta.json'), JSON.stringify({
      version: 1, devices: { peer: { id: 'peer', name, lastSyncAt } }, cursors: { peer: lastSyncAt },
    }))
    const args = [...PAYLOAD_ARGS, '--device', 'all']
    await mkdir(device, { recursive: true })
    try {
      await meta('2026-01-01T00:00:00Z')
      await writeFile(join(device, 'quota.json'), JSON.stringify([{ deviceId: 'peer', provider: 'codex', accountId: 'a', used: 5 }]))
      const initial = await request(120, args)
      const second = '2026-01-01T00:00:10Z'
      await meta(second)
      await writeFile(join(dir, 'sync-state.json'), '{}')
      await writeFile(join(device, 'quota.json'), JSON.stringify([{ deviceId: 'peer', provider: 'codex', accountId: 'a', used: 6 }]))
      const checked = await request(121, args)
      expect(checked.generation).toEqual(initial.generation)
      expect(JSON.parse(checked.output as string).availableDevices).toContainEqual(expect.objectContaining({ id: 'peer', lastSyncAt: second }))
      await meta(second, 'Renamed')
      const renamed = await request(122, args)
      expect(JSON.parse(renamed.output as string).availableDevices).toContainEqual(expect.objectContaining({ id: 'peer', name: 'Renamed' }))
      await writeFile(join(device, 'quota.json'), JSON.stringify([{ deviceId: 'peer', provider: 'codex', accountId: 'b' }]))
      const changed = await request(123, args)
      expect(changed.generation).not.toEqual(renamed.generation)
      await writeFile(join(device, 'daily.json'), '[]')
      expect((await request(124, args)).generation).not.toEqual(changed.generation)
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('leaves the on-disk cache exactly where a full cold parse would', async () => {
    process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache')
    clearSessionCache()
    clearLoadCacheMemo()
    const converged = await readCacheOnDisk()
    expect(converged.complete).toBe(true)

    // Same corpus, one plain cold parse, in a cache dir of its own.
    process.env['CLAUDE_CONFIG_DIR'] = join(home, '.claude')
    process.env['CODEBURN_CACHE_DIR'] = join(home, 'cache-baseline')
    process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(home, 'desktop-sessions')
    clearSessionCache()
    clearLoadCacheMemo()
    await parseAllSessions()
    const baseline = await readCacheOnDisk()

    expect(converged.providers['claude']?.files).toEqual(baseline.providers['claude']?.files)
    expect(converged.complete).toBe(baseline.complete)
  }, 60_000)
  it('labels a lock-contended sessions result incomplete and retries after release', async () => {
    const lock = join(home, 'cache', 'session-refresh.lock')
    await session('during-lock', 1)
    await new Promise(resolve => setTimeout(resolve, 150))
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: 'test-holder', at: Date.now() }))
    try {
      const started = Date.now()
      const partial = await request(120, ['sessions', '--format', 'json', '--period', '30days'])
      expect(partial.ok).toBe(true)
      expect(partial.reportComplete).toBe(false)
      expect(Date.now() - started).toBeLessThan(5000)
      expect(Array.isArray(JSON.parse(partial.output as string))).toBe(true)
    } finally { await rm(lock, { force: true }) }
    const complete = await request(121, ['sessions', '--format', 'json', '--period', '30days'])
    expect(complete.ok).toBe(true)
    expect(complete.reportComplete).toBe(true)
    expect(JSON.stringify(complete.output)).toContain('during-lock')
  }, 60_000)

  it('retires an abandoned desktop read without poisoning the next request', async () => {
    const args = [...PAYLOAD_ARGS.slice(0, 4), 'all', '--no-timeline', '--no-optimize', '--device', 'all']
    const old = request(151, args)
    child.stdin!.write(JSON.stringify({ cancel: 151 }) + '\n')
    const next = request(152, PAYLOAD_ARGS)
    expect(await old).toMatchObject({ ok: false, error: 'cancelled' })
    const current = await next
    expect(current.ok).toBe(true)
    expect(JSON.parse(current.output as string).current.label).toBe('Last 7 Days')
  }, 60_000)

  it('invalidates previously shared reports on local writes and mirror publication or deletion', async () => {
    const args = [...PAYLOAD_ARGS, '--device', 'all']
    const rows = ['sessions', '--format', 'json', '--period', 'week', '--device', 'all']
    const overview = async (id: number) => JSON.parse((await request(id, args)).output as string)
    const initial = await overview(160)
    const oldRows = JSON.parse((await request(161, rows)).output as string)
    await session('live-append', 0)
    await new Promise(resolve => setTimeout(resolve, 300))
    const local = await overview(162)
    expect(local.current.calls).toBe(initial.current.calls + 1)
    expect(JSON.parse((await request(163, rows)).output as string)).toHaveLength(oldRows.length + 1)

    process.env['CLAUDE_CONFIG_DIR'] = join(home, '.claude')
    process.env['CODEBURN_CACHE_DIR'] = join(home, 'remote-fixture')
    clearSessionCache()
    clearLoadCacheMemo()
    const source = (await parseAllSessions(undefined, 'claude')).flatMap(p => p.sessions).find(s => s.sessionId === 'live-append')!
    const dir = join(home, 'cache', 'mirrors')
    const store = new MirrorStore(dir)
    const remote = {
      ...source, sessionId: 'remote-only', updatedAt: new Date().toISOString(),
      device: { id: 'second', name: 'Second' },
      turns: source.turns.map(t => ({ ...t, sessionId: 'remote-only', assistantCalls: t.assistantCalls.map(c => ({ ...c, deduplicationKey: 'remote-call' })) })),
    }
    await store.upsertSessions('second', [remote])
    const changed = await overview(164)
    expect(changed.current.calls).toBe(local.current.calls + 1)
    expect(changed.current.inputTokens).toBe(local.current.inputTokens + 100)
    expect(changed.current.outputTokens).toBe(local.current.outputTokens + 50)
    expect(JSON.parse((await request(165, rows)).output as string)).toHaveLength(oldRows.length + 2)
    await rm(dir, { recursive: true, force: true })
    expect((await overview(166)).current).toEqual(local.current)
  }, 60_000)

})
