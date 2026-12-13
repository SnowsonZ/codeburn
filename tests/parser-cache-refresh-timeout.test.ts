import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

const lockState = vi.hoisted(() => ({ real: false }))
vi.mock('../src/cache-refresh-lock.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/cache-refresh-lock.js')>()
  return {
    ...original,
    acquireCacheRefreshLock: async (...args: Parameters<typeof original.acquireCacheRefreshLock>) =>
      lockState.real ? original.acquireCacheRefreshLock(...args) : { outcome: 'timed-out' as const },
  }
})

import { clearSessionCache, isSessionHydrationComplete, parseAllSessions } from '../src/parser.js'
import { cacheDirSnapshot } from './fixtures/session-cache-io.js'

let root: string
let sessionPath: string

function output(projects: Awaited<ReturnType<typeof parseAllSessions>>): number {
  return projects.flatMap(p => p.sessions).flatMap(s => s.turns)
    .flatMap(t => t.assistantCalls).reduce((sum, call) => sum + call.usage.outputTokens, 0)
}

async function writeSession(value: number): Promise<void> {
  await writeFile(sessionPath, JSON.stringify({
    type: 'assistant',
    sessionId: 'sess',
    timestamp: '2026-05-15T10:00:00Z',
    cwd: '/tmp/proj',
    message: {
      id: `msg-${value}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
      content: [], usage: { input_tokens: 100, output_tokens: value },
    },
  }) + '\n')
}

beforeEach(async () => {
  clearSessionCache()
  lockState.real = false
  root = await mkdtemp(join(tmpdir(), 'cb-refresh-timeout-'))
  const home = join(root, 'home')
  const project = join(home, 'projects', 'proj')
  await mkdir(project, { recursive: true })
  sessionPath = join(project, 'sess.jsonl')
  process.env['CLAUDE_CONFIG_DIR'] = home
  process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
  process.env['CODEBURN_DESKTOP_SESSIONS_DIR'] = join(home, 'desktop-sessions')
})

afterEach(async () => {
  clearSessionCache()
  await rm(root, { recursive: true, force: true })
})

describe('parseAllSessions warm refresh timeout', () => {
  it('serves the prior complete snapshot and leaves the holder cache untouched', async () => {
    await writeSession(50)
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    const before = await cacheDirSnapshot()

    await writeSession(5000)
    clearSessionCache()
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    expect(await cacheDirSnapshot()).toBe(before)
  })

  // The snapshot a timed-out refresh serves is only as good as what has changed
  // under it. Anything the daily backfill finalizes off a snapshot that skipped
  // real files freezes those days out of history for good, so the completeness
  // signal has to distinguish the two cases.
  it('does not report a complete hydration when the served snapshot is stale', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(true)

    await writeSession(5000)
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(false)
  })

  it('retries a stale partial snapshot as soon as the refresh lock becomes available', async () => {
    await writeSession(50)
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    // Rewrite in place to exercise inode reuse on every filesystem.
    await writeSession(5000)
    clearSessionCache()
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    expect(isSessionHydrationComplete()).toBe(false)
    lockState.real = true
    const retried = await parseAllSessions(undefined, 'claude')
    expect(output(retried)).toBe(5000)
    expect(isSessionHydrationComplete()).toBe(true)
  })

  it('marks a read-only cached source stale when its file was removed', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')
    await rm(sessionPath)
    clearSessionCache()
    expect(output(await parseAllSessions(undefined, 'claude'))).toBe(50)
    expect(isSessionHydrationComplete()).toBe(false)
  })

  it('does not report a complete hydration when a session file is missing from the snapshot', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')

    await writeFile(join(sessionPath, '..', 'other.jsonl'), JSON.stringify({
      type: 'assistant',
      sessionId: 'sess-2',
      timestamp: '2026-05-16T10:00:00Z',
      cwd: '/tmp/proj',
      message: {
        id: 'msg-other', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5',
        content: [], usage: { input_tokens: 100, output_tokens: 7 },
      },
    }) + '\n')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(false)
  })

  it('still reports a complete hydration when nothing changed under the snapshot', async () => {
    await writeSession(50)
    await parseAllSessions(undefined, 'claude')
    clearSessionCache()
    await parseAllSessions(undefined, 'claude')
    expect(isSessionHydrationComplete()).toBe(true)
  })
})
