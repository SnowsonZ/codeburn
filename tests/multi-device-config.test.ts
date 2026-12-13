import { mkdtemp, mkdir, readFile, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe('multi-device config and daily-cache schema', () => {
  let fakeHome: string
  let prevHome: string | undefined
  let prevCacheDir: string | undefined

  beforeEach(async () => {
    fakeHome = await mkdtemp(join(tmpdir(), 'codeburn-md-cfg-'))
    prevHome = process.env.HOME
    prevCacheDir = process.env.CODEBURN_CACHE_DIR
    process.env.HOME = fakeHome
    process.env.CODEBURN_CACHE_DIR = join(fakeHome, '.cache', 'codeburn')
    vi.resetModules()
  })

  afterEach(async () => {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    if (prevCacheDir === undefined) delete process.env.CODEBURN_CACHE_DIR
    else process.env.CODEBURN_CACHE_DIR = prevCacheDir
    await rm(fakeHome, { recursive: true, force: true })
  })

  it('round-trips multi-device hubs, deviceName, accountRules, accountAliases, and deviceDefaultAccounts', async () => {
    const { readConfig, saveConfig, getConfigFilePath } = await import('../src/config.js')

    await saveConfig({
      deviceName: 'MacBook Pro',
      hubs: [
        { id: 'home', name: 'Home Intel Mac', url: 'https://home.tailnet.ts.net', fingerprint: 'abcdef123456' },
      ],
      accountRules: [
        {
          id: 'opencode-work',
          label: 'Work OpenCode',
          provider: 'opencode',
          deviceId: 'dev-mbp',
          modelPrefix: 'claude-',
          plan: 'Max',
        },
      ],
      accountAliases: {
        'a1b2c3d4e5f6': 'Personal Codex',
      },
      deviceDefaultAccounts: {
        'dev-mbp': {
          zcode: 'zcode-main',
        },
      },
    })

    const loaded = await readConfig()
    expect(loaded.deviceName).toBe('MacBook Pro')
    expect(loaded.hubs).toEqual([
      { id: 'home', name: 'Home Intel Mac', url: 'https://home.tailnet.ts.net', fingerprint: 'abcdef123456' },
    ])
    expect(loaded.accountRules?.[0]?.modelPrefix).toBe('claude-')
    expect(loaded.accountAliases?.['a1b2c3d4e5f6']).toBe('Personal Codex')
    expect(loaded.deviceDefaultAccounts?.['dev-mbp']?.zcode).toBe('zcode-main')

    const raw = JSON.parse(await readFile(getConfigFilePath(), 'utf-8')) as Record<string, unknown>
    expect(raw.deviceName).toBe('MacBook Pro')
  })

  it('preserves legacy config.json fields and unknown fields without loss', async () => {
    const { readConfig, saveConfig, getConfigDir, getConfigFilePath } = await import('../src/config.js')
    await mkdir(getConfigDir(), { recursive: true })
    const legacy = {
      currency: { code: 'USD', symbol: '$' },
      budget: { daily: 25 },
      futureCustomField: { keep: true },
    }
    await writeFile(getConfigFilePath(), JSON.stringify(legacy, null, 2) + '\n', 'utf-8')

    const loaded = await readConfig()
    expect(loaded.currency?.code).toBe('USD')
    expect(loaded.budget?.daily).toBe(25)
    expect((loaded as Record<string, unknown>).futureCustomField).toEqual({ keep: true })
    expect(loaded.hubs).toBeUndefined()
    expect(loaded.accountRules).toBeUndefined()

    loaded.deviceName = 'Studio'
    await saveConfig(loaded)

    const reRead = await readConfig()
    expect(reRead.currency?.code).toBe('USD')
    expect((reRead as Record<string, unknown>).futureCustomField).toEqual({ keep: true })
    expect(reRead.deviceName).toBe('Studio')
  })

  it('loads legacy daily cache without byAccount and preserves byAccount when present', async () => {
    const { DAILY_CACHE_VERSION, dailyCachePath, loadDailyCache } = await import('../src/daily-cache.js')
    const cacheDir = join(fakeHome, '.cache', 'codeburn')
    await mkdir(cacheDir, { recursive: true })

    const sampleCache = {
      version: DAILY_CACHE_VERSION,
      savingsConfigHash: '',
      lastComputedDate: '2026-12-08',
      complete: true,
      watermarkTrusted: true,
      days: [
        {
          date: '2026-12-07',
          cost: 4.5,
          savingsUSD: 0,
          calls: 10,
          sessions: 2,
          inputTokens: 1000,
          outputTokens: 500,
          cacheReadTokens: 200,
          cacheWriteTokens: 100,
          editTurns: 1,
          oneShotTurns: 1,
          models: { 'gpt-5': { calls: 10, cost: 4.5, savingsUSD: 0, inputTokens: 1000, outputTokens: 500, cacheReadTokens: 200, cacheWriteTokens: 100 } },
          categories: { coding: { turns: 2, cost: 4.5, savingsUSD: 0, editTurns: 1, oneShotTurns: 1 } },
          providers: {
            codex: {
              calls: 10,
              cost: 4.5,
              savingsUSD: 0,
              sessions: 2,
              inputTokens: 1000,
              outputTokens: 500,
              cacheReadTokens: 200,
              cacheWriteTokens: 100,
            },
          },
        },
        {
          date: '2026-12-08',
          cost: 2.0,
          savingsUSD: 0,
          calls: 4,
          sessions: 1,
          inputTokens: 400,
          outputTokens: 200,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          editTurns: 0,
          oneShotTurns: 1,
          models: { 'gpt-5': { calls: 4, cost: 2.0, savingsUSD: 0, inputTokens: 400, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 } },
          categories: { coding: { turns: 1, cost: 2.0, savingsUSD: 0, editTurns: 0, oneShotTurns: 1 } },
          providers: {
            codex: { calls: 4, cost: 2.0, savingsUSD: 0, sessions: 1, inputTokens: 400, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 },
          },
          byAccount: {
            'codex:abc123def456': { calls: 4, cost: 2.0, savingsUSD: 0, sessions: 1, inputTokens: 400, outputTokens: 200 },
          },
        },
      ],
    }

    await writeFile(dailyCachePath(), JSON.stringify(sampleCache), 'utf-8')
    const loaded = await loadDailyCache()
    expect(loaded.days).toHaveLength(2)
    expect(loaded.days[0]?.byAccount).toBeUndefined()
    expect(loaded.days[1]?.byAccount?.['codex:abc123def456']?.cost).toBe(2.0)
    expect(loaded.days[1]?.byAccount?.['codex:abc123def456']?.calls).toBe(4)
  })
})
