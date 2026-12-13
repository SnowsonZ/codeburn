import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

import { claudeKeychainService } from './claude'
import { dedupeQuotaProviders, getMergedQuota, getQuota, QuotaService, quotaService } from './index'
import { forgetKeychainRefusals, readKeychainPassword } from './security'
import type { ProviderName, QuotaProvider } from './types'

// The real Claude fetcher runs in one test; its Keychain lookup is answered here.
vi.mock('./security', async importOriginal => ({
  ...await importOriginal<typeof import('./security')>(),
  readKeychainPassword: vi.fn(),
  forgetKeychainRefusals: vi.fn(),
}))

const quota = (provider: ProviderName): QuotaProvider => ({
  provider, connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [],
})

// Every construction stubs all eight fetchers: a missing dep falls back to the
// real fetcher, which would touch disk or the network inside a test. Grok Bot's
// install check is stubbed too, so the row does not depend on the host machine.
const noopFetchers = () => ({
  claude: vi.fn(async (_options: { allowKeychain: boolean }) => ({ quota: quota('claude') })),
  codex: vi.fn(async () => ({ quota: quota('codex') })),
  gemini: vi.fn(async () => ({ quota: quota('gemini') })),
  copilot: vi.fn(async () => ({ quota: quota('copilot') })),
  antigravity: vi.fn(async () => ({ quota: quota('antigravity') })),
  kimi: vi.fn(async () => ({ quota: quota('kimi') })),
  zcode: vi.fn(async () => ({ quota: quota('zcode') })),
  grokbot: vi.fn(async () => ({ quota: quota('grokbot') })),
})

describe('QuotaService', () => {
  it('fetches and returns every registered provider', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const results = await service.getQuota({ force: true })
    expect(results.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode', 'grokbot'])
    for (const fetcher of Object.values(fetchers)) expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('lets a keychain-allowed refresh ask again after an earlier refusal, and a background poll not', async () => {
    const service = new QuotaService({
      ...noopFetchers(), grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    vi.mocked(forgetKeychainRefusals).mockClear()
    await service.getQuota({ force: true })
    expect(forgetKeychainRefusals).not.toHaveBeenCalled()
    await service.getQuota({ force: true, allowKeychain: true })
    expect(forgetKeychainRefusals).toHaveBeenCalledTimes(1)
  })

  // A forced refresh is the ONLY thing that reads the keychain, and Plans keeps
  // polling in the background while it paints from the durable memo — so the
  // click routinely lands on top of an in-flight unforced fetch.
  describe('a forced refresh landing on an in-flight background poll', () => {
    function deferred<T>() {
      let resolve!: (v: T) => void
      return { promise: new Promise<T>(r => { resolve = r }), resolve }
    }

    function service() {
      const gate = deferred<void>()
      const keychainReads: boolean[] = []
      const fetchers = noopFetchers()
      fetchers.claude = vi.fn(async (options: { allowKeychain: boolean }) => {
        keychainReads.push(options.allowKeychain)
        if (keychainReads.length === 1) await gate.promise
        return { quota: { ...quota('claude'), planLabel: options.allowKeychain ? 'Max 20x' : null } }
      })
      const svc = new QuotaService({
        ...fetchers, grokbotInstalled: () => true, now: () => 1000,
        readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
      })
      return { svc, gate, keychainReads }
    }

    it('reads the keychain and never reports the providers it aborted as disconnected', async () => {
      const { svc, gate, keychainReads } = service()
      const background = svc.getQuota({})
      await Promise.resolve()
      const forced = svc.getQuota({ force: true, allowKeychain: true })
      gate.resolve()

      const forcedRows = await forced
      expect(keychainReads).toEqual([false, true])
      expect(forcedRows.find(row => row.provider === 'claude')).toMatchObject({ connection: 'connected', planLabel: 'Max 20x' })
      expect(forcedRows.filter(row => row.connection === 'disconnected')).toEqual([])
      // The background caller is handed the run that replaced it, never the
      // all-disconnected artefact of its own abort.
      expect(await background).toEqual(forcedRows)
    })

    it('joins a second forced click onto the first, with no second keychain read', async () => {
      const { svc, gate, keychainReads } = service()
      const first = svc.getQuota({ force: true, allowKeychain: true })
      await Promise.resolve()
      const second = svc.getQuota({ force: true, allowKeychain: true })
      gate.resolve()

      const rows = await second
      // One run, one keychain read: a double click must not raise a second
      // macOS prompt, and must not abort the answer the first click is owed.
      expect(keychainReads).toEqual([true])
      expect(rows.find(row => row.provider === 'claude')).toMatchObject({ connection: 'connected', planLabel: 'Max 20x' })
      expect(rows.filter(row => row.connection === 'disconnected')).toEqual([])
      expect(await first).toEqual(rows)
    })
  })


  it('holds a live connection through an unchecked-keychain background poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    // Forced: the keychain was read, Claude is connected.
    await service.getQuota({ force: true, allowKeychain: true })
    // The next background poll cannot see a keychain-only credential, so it
    // reports "not checked". That must not flap a live card to the check-now
    // state — only a forced refresh can change the answer.
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'keychainUnchecked' } })
    now += 10 * 60_000
    const results = await service.getQuota({})
    expect(results.find(row => row.provider === 'claude')?.connection).toBe('connected')
  })

  it('holds the keychain-denied guidance through an unchecked-keychain background poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    // The user pressed Check now and denied the macOS prompt.
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'accessDenied' } })
    await service.getQuota({ force: true, allowKeychain: true })
    // One background poll later the card must still say how to fix it, not drop
    // back to "Check now" as if nothing had been tried.
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'keychainUnchecked' } })
    now += 10 * 60_000
    const results = await service.getQuota({})
    expect(results.find(row => row.provider === 'claude')?.connection).toBe('accessDenied')
  })

  it('holds an expired login\'s reconnect prompt through an unchecked-keychain background poll', async () => {
    const fetchers = noopFetchers()
    let now = 1000
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => now,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'terminalFailure', connectable: true } })
    await service.getQuota({ force: true, allowKeychain: true })
    fetchers.claude.mockResolvedValue({ quota: { ...quota('claude'), connection: 'keychainUnchecked' } })
    now += 10 * 60_000
    const results = await service.getQuota({})
    expect(results.find(row => row.provider === 'claude')?.connection).toBe('terminalFailure')
  })

  // The snap declares no Codex credential path, because the live gauge would
  // need write access to the Codex CLI's own auth.json to rotate the token.
  // Under $SNAP the Codex fetch must not run at all; Claude is unaffected.
  it('skips the Codex live gauge under snap confinement', async () => {
    const previous = process.env['SNAP']
    process.env['SNAP'] = '/snap/codeburn/current'
    try {
      const fetchers = noopFetchers()
      const service = new QuotaService({
        ...fetchers, grokbotInstalled: () => true, now: () => Date.parse('2026-08-14T00:00:00Z'),
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => {}),
        statePath: '/mock/backoff.json',
      })
      const results = await service.getQuota({ force: true })
      expect(fetchers.codex).not.toHaveBeenCalled()
      expect(fetchers.claude).toHaveBeenCalledTimes(1)
      expect(results.find(row => row.provider === 'codex')?.connection).toBe('disconnected')
      expect(results.find(row => row.provider === 'claude')?.connection).toBe('connected')
    } finally {
      if (previous === undefined) delete process.env['SNAP']
      else process.env['SNAP'] = previous
    }
  })

  // Grok Bot is an optional desktop app: with it absent there is no row to
  // show, only someone else's Cursor allowance under a Grok Bot label.
  it('omits Grok Bot entirely when the app is not installed', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => false, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const results = await service.getQuota({ force: true })
    expect(results.map(row => row.provider)).toEqual(['claude', 'codex', 'gemini', 'copilot', 'antigravity', 'kimi', 'zcode'])
    expect(fetchers.grokbot).not.toHaveBeenCalled()
  })

  it('omits disabled providers from polling and results', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    // Unknown names are ignored rather than throwing.
    const results = await service.getQuota({ force: true, disabled: ['gemini', 'copilot', 'bogus' as ProviderName] })
    expect(results.map(row => row.provider)).toEqual(['claude', 'codex', 'antigravity', 'kimi', 'zcode', 'grokbot'])
    expect(fetchers.gemini).not.toHaveBeenCalled()
    expect(fetchers.copilot).not.toHaveBeenCalled()
  })

  it('persists provider 429 blocked-until and gates the next forced fetch', async () => {
    const writes: string[] = []
    const fetchers = noopFetchers()
    fetchers.claude.mockImplementation(async () => ({ quota: quota('claude'), retryAfterSeconds: 60 }))
    fetchers.gemini.mockImplementation(async () => ({ quota: quota('gemini'), retryAfterSeconds: 120 }))
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => Date.parse('2026-07-12T00:00:00Z'),
      readFile: vi.fn(async () => writes.at(-1) ?? null),
      writeFile: vi.fn(async (_path, value) => { writes.push(value) }),
      statePath: '/mock/backoff.json',
    })
    await service.getQuota({ force: true })
    const saved = JSON.parse(writes.at(-1)!)
    expect(saved.claude).toBe('2026-07-12T00:01:00.000Z')
    expect(saved.gemini).toBe('2026-07-12T00:02:00.000Z')
    await service.getQuota({ force: true })
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    expect(fetchers.gemini).toHaveBeenCalledTimes(1)
    expect(fetchers.codex).toHaveBeenCalledTimes(2)
  })

  it('re-reads a changed provider set without the keychain, keeping the cache for the same set', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000, refreshMs: 120_000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    vi.mocked(forgetKeychainRefusals).mockClear()
    await service.getQuota({ disabled: ['codex'] })
    const enabled = await service.getQuota({ disabled: [] }) // switched back on
    expect(enabled.map(row => row.provider)).toContain('codex')
    expect(fetchers.codex).toHaveBeenCalledTimes(1)
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
    await service.getQuota({ disabled: [] })
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
    for (const call of fetchers.claude.mock.calls) expect(call[0].allowKeychain).toBe(false)
    expect(forgetKeychainRefusals).not.toHaveBeenCalled()
  })

  it('grants the keychain and forgets earlier refusals only on a forced IPC call', async () => {
    // Only the provider fan-out is stubbed, so the real IPC wrapper and service run.
    const fetchAll = vi.spyOn(quotaService as unknown as { fetchAll: (allowKeychain: boolean, disabled: Set<ProviderName>) => Promise<QuotaProvider[]> }, 'fetchAll').mockResolvedValue([])
    vi.mocked(forgetKeychainRefusals).mockClear()
    try {
      await getQuota({ disabled: ['codex'] })
      await getQuota({ force: false, disabled: ['gemini'] })
      expect(forgetKeychainRefusals).not.toHaveBeenCalled()
      expect(fetchAll.mock.calls.map(call => call[0])).toEqual([false, false])
      await getQuota({ force: true })
      expect(forgetKeychainRefusals).toHaveBeenCalledTimes(1)
      expect(fetchAll.mock.calls.at(-1)![0]).toBe(true)
    } finally {
      fetchAll.mockRestore()
    }
  })

  it('does not hand a poll for one provider set the in-flight rows of another', async () => {
    const fetchers = noopFetchers()
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    fetchers.claude.mockImplementation(async () => { await gate; return { quota: quota('claude') } })
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000, refreshMs: 120_000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const withoutCodex = service.getQuota({ disabled: ['codex'] })
    const withCodex = service.getQuota({ disabled: [] }) // switched back on mid-flight
    release()
    expect((await withoutCodex).map(row => row.provider)).not.toContain('codex')
    expect((await withCodex).map(row => row.provider)).toContain('codex')
    expect((await service.getQuota({ disabled: [] })).map(row => row.provider)).toContain('codex')
  })

  it('force re-fetches within the cache window by invalidating first', async () => {
    const fetchers = noopFetchers()
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true, now: () => 1000, refreshMs: 120_000,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    await service.getQuota()
    await service.getQuota() // fresh cache, no re-fetch
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
    await service.getQuota({ force: true }) // force clears the still-fresh cache
    expect(fetchers.claude).toHaveBeenCalledTimes(2)
  })

  it('reads the Claude login of the first configured config dir', async () => {
    const dir = path.join(os.tmpdir(), 'codeburn-no-such-claude-dir')
    const saved = { dirs: process.env.CLAUDE_CONFIG_DIRS, platform: process.platform }
    process.env.CLAUDE_CONFIG_DIRS = dir
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    vi.mocked(readKeychainPassword).mockResolvedValue({ status: 'notFound' })
    try {
      const { claude: _real, ...fetchers } = noopFetchers()
      const service = new QuotaService({
        ...fetchers, grokbotInstalled: () => false, now: () => 1000,
        readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
      })
      const results = await service.getQuota({ force: true, allowKeychain: true })
      expect(results.find(row => row.provider === 'claude')?.connection).toBe('disconnected')
      expect(vi.mocked(readKeychainPassword).mock.calls.map(call => call[0])).toEqual([claudeKeychainService(dir)])
    } finally {
      if (saved.dirs === undefined) delete process.env.CLAUDE_CONFIG_DIRS
      else process.env.CLAUDE_CONFIG_DIRS = saved.dirs
      Object.defineProperty(process, 'platform', { value: saved.platform, configurable: true })
    }
  })

  it('single-flights simultaneous callers', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const fetchers = noopFetchers()
    fetchers.claude.mockImplementation(async () => { await pending; return { quota: quota('claude') } })
    const service = new QuotaService({
      ...fetchers, grokbotInstalled: () => true,
      readFile: vi.fn(async () => null), writeFile: vi.fn(async () => undefined),
    })
    const first = service.getQuota({ force: true })
    const second = service.getQuota({ force: true })
    release()
    expect(await first).toEqual(await second)
    expect(fetchers.claude).toHaveBeenCalledTimes(1)
  })
})

describe('dedupeQuotaProviders & getMergedQuota', () => {
  it('applies the manual Antigravity fallback only to authorized unidentified devices', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codeburn-agy-quota-'))
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home)
    try {
      const dir = path.join(home, '.config', 'codeburn')
      fs.mkdirSync(dir, { recursive: true })
      const id = 'antigravity-manual-aaaaaaaaaaaa'
      fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ hubs: [{ id: 'hub', url: 'https://example.test' }], antigravityFallbackAccount: { id, deviceIds: ['work', 'home'] } }))
      fs.writeFileSync(path.join(dir, 'hub-auth.json'), JSON.stringify({ tokens: { hub: { url: 'https://example.test', deviceId: 'work' } } }))
      const local = [{ ...quota('antigravity') }]
      const remote = [
        { ...quota('antigravity'), deviceId: 'home', accountId: 'antigravity-bbbbbbbbbbbb' },
        { ...quota('antigravity'), deviceId: 'other', accountId: 'antigravity-unidentified-other' },
      ]
      const rows = await getMergedQuota({ localFetcher: async () => local, remoteSnapshots: remote })
      expect(rows.find(r => r.deviceId === 'work')?.accountId).toBe(id)
      expect(rows.find(r => r.deviceId === 'home')?.accountId).toBe('antigravity-bbbbbbbbbbbb')
      expect(rows.find(r => r.deviceId === 'other')?.accountId).toBe('antigravity-unidentified-other')
    } finally { homedir.mockRestore(); fs.rmSync(home, { recursive: true, force: true }) }
  })
  it('keeps newest connected row per (provider, accountId) and preserves distinct accounts', () => {
    const rows: QuotaProvider[] = [
      { provider: 'codex', connection: 'connected', accountId: 'acc-a', accountLabel: 'Work', deviceId: 'mbp', primary: { label: '5h', percent: 40, resetsAt: null }, details: [], planLabel: 'Plus', footerLines: [], updatedAt: '2026-07-15T10:00:00Z' },
      { provider: 'codex', connection: 'connected', accountId: 'acc-a', accountLabel: 'Work', deviceId: 'home', primary: { label: '5h', percent: 55, resetsAt: null }, details: [], planLabel: 'Plus', footerLines: [], updatedAt: '2026-07-15T11:00:00Z' },
      { provider: 'codex', connection: 'connected', accountId: 'acc-b', accountLabel: 'Personal', deviceId: 'home', primary: { label: '5h', percent: 15, resetsAt: null }, details: [], planLabel: 'Pro', footerLines: [], updatedAt: '2026-07-15T09:00:00Z' },
    ]
    const deduped = dedupeQuotaProviders(rows)
    expect(deduped).toHaveLength(2)
    expect(deduped.find(r => r.accountId === 'acc-a')?.primary?.percent).toBe(55)
    expect(deduped.find(r => r.accountId === 'acc-a')?.deviceId).toBe('home')
    expect(deduped.find(r => r.accountId === 'acc-a')?.deviceIds).toEqual(['home', 'mbp'])
    expect(deduped.find(r => r.accountId === 'acc-b')?.primary?.percent).toBe(15)
  })

  it('retains local and remote participation even when the latest healthy row is remote', async () => {
    const local = [{ ...quota('codex'), accountId: 'shared', updatedAt: '2026-07-15T10:00:00Z' }]
    const remote = [{ ...quota('codex'), accountId: 'shared', deviceId: 'home', deviceIds: ['home', 'other'], updatedAt: '2026-07-15T12:00:00Z' }]
    const merged = await getMergedQuota({ localFetcher: async () => local, remoteSnapshots: remote })
    expect(merged[0]).toMatchObject({ deviceId: 'home', deviceIds: ['home', 'local', 'other'] })
  })

  it('keeps unidentified accounts on different devices separate', () => {
    const rows = dedupeQuotaProviders([
      { ...quota('codex'), updatedAt: '2026-07-15T10:00:00Z' },
      { ...quota('codex'), deviceId: 'home', updatedAt: '2026-07-15T12:00:00Z' },
    ])
    expect(rows).toHaveLength(2)
    expect(rows.map(row => row.deviceIds)).toEqual([['local'], ['home']])
  })

  it('returns local rows unchanged when no remote mirror snapshots exist', async () => {
    const local = [quota('claude'), quota('codex')]
    const merged = await getMergedQuota({ localFetcher: async () => local, remoteSnapshots: [] })
    expect(merged).toEqual(local)
  })

  it('merges remote snapshots and deduplicates against local rows', async () => {
    const local: QuotaProvider[] = [
      { ...quota('codex'), accountId: 'acc-1', deviceId: 'mbp', primary: { label: '5h', percent: 30, resetsAt: null }, updatedAt: '2026-07-15T10:00:00Z' },
    ]
    const remote: QuotaProvider[] = [
      { ...quota('codex'), accountId: 'acc-1', deviceId: 'home', primary: { label: '5h', percent: 60, resetsAt: null }, updatedAt: '2026-07-15T12:00:00Z' },
      { ...quota('zcode'), accountId: 'z-1', deviceId: 'home', primary: { label: 'Weekly', percent: 20, resetsAt: null }, updatedAt: '2026-07-15T12:00:00Z' },
    ]
    const merged = await getMergedQuota({ localFetcher: async () => local, remoteSnapshots: remote })
    expect(merged).toHaveLength(2)
    expect(merged.find(r => r.provider === 'codex')?.primary?.percent).toBe(60)
    expect(merged.find(r => r.provider === 'zcode')?.accountId).toBe('z-1')
  })
})

