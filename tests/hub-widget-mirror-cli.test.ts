import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)

it('reads old and duplicate mirror shards once, retaining device and call account', async () => {
  const home = await mkdtemp(join(tmpdir(), 'widget-mirror-cli-'))
  try {
    const dir = join(home, 'cache', 'mirrors', 'remote', 'sessions')
    await mkdir(dir, { recursive: true })
    const now = new Date()
    const call = { provider: 'codex', model: 'gpt-5', timestamp: now.toISOString(), deduplicationKey: 'one',
      account: { id: 'call-account', label: 'Call', provider: 'codex' },
      usage: { inputTokens: 10, outputTokens: 2, reasoningTokens: 0, cacheReadInputTokens: 5, cacheCreationInputTokens: 1 } }
    const session = { sessionId: 'across-months', device: { id: 'remote', name: 'Remote' }, account: { id: 'session-account', provider: 'codex', label: 'Session' },
      firstTimestamp: '2020-01-01T00:00:00Z', lastTimestamp: now.toISOString(), updatedAt: now.toISOString(), apiCalls: 1,
      totalInputTokens: 10, totalOutputTokens: 2, turns: [{ timestamp: now.toISOString(), assistantCalls: [call] }] }
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
    const midnight = new Date(`${today}T00:00:00+08:00`)
    const aggregate = { sessionId: 'same-day', device: { id: 'remote', name: 'Remote' }, account: { id: 'aggregate', provider: 'zcode', label: 'Aggregate' },
      firstTimestamp: midnight.toISOString(), lastTimestamp: now.toISOString(), apiCalls: 1, turns: [],
      totalInputTokens: 10, totalOutputTokens: 2, totalCacheReadTokens: 5, totalCacheWriteTokens: 1 }
    const spanning = { ...aggregate, sessionId: 'spanning', firstTimestamp: new Date(midnight.getTime() - 1).toISOString(), totalInputTokens: 1000 }
    await writeFile(join(dir, '2020-01.json'), JSON.stringify([session, aggregate, spanning]))
    await writeFile(join(dir, '2021-01.json'), JSON.stringify([session]))
    const result = await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', '_widget-mirror-today', '--timezone', 'Asia/Taipei'], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache') }, timeout: 20000,
    })
    const parsed = JSON.parse(result.stdout)
    expect(parsed.records).toEqual([
      { day: parsed.day, deviceId: 'remote', accountId: 'aggregate', agent: 'zcode', tokens: 18, input: 16, cached: 5 },
      { day: parsed.day, deviceId: 'remote', accountId: 'call-account', agent: 'codex', tokens: 18, input: 16, cached: 5 },
    ])
    await writeFile(join(dir, '2021-01.json'), '{')
    await expect(run(process.execPath, ['--import', 'tsx', 'src/cli.ts', '_widget-mirror-today'], {
      cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache') }, timeout: 20000,
    })).rejects.toThrow()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 30000)

it('projects the canonical single account for eligible mirror devices only', async () => {
  const home = await mkdtemp(join(tmpdir(), 'widget-mirror-policy-'))
  try {
    const configDir = join(home, '.config', 'codeburn')
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'config.json'), JSON.stringify({ singleAccountProviders: { codex: { id: 'codex-aaaaaaaaaaaa', excludeDevices: ['old'] } } }))
    const now = new Date().toISOString()
    for (const id of ['home', 'old']) {
      const dir = join(home, 'cache', 'mirrors', id, 'sessions')
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, '2026-01.json'), JSON.stringify([{ sessionId: id, device: { id, name: id }, account: { id: 'unattributed', provider: 'codex', label: 'unattributed' }, firstTimestamp: now, lastTimestamp: now, apiCalls: 1, turns: [{ timestamp: now, assistantCalls: [{ provider: 'codex', model: 'gpt-5', timestamp: now, usage: { inputTokens: 10, outputTokens: 2 } }] }] }]))
    }
    const result = await run(process.execPath, ['--import', 'tsx', 'src/cli.ts', '_widget-mirror-today', '--timezone', 'Asia/Taipei'], { cwd: process.cwd(), env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache') }, timeout: 20000 })
    const records = JSON.parse(result.stdout).records
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ deviceId: 'home', accountId: 'codex-aaaaaaaaaaaa', tokens: 12 }),
      expect.objectContaining({ deviceId: 'old', accountId: 'unattributed', tokens: 12 }),
    ]))
  } finally { await rm(home, { recursive: true, force: true }) }
}, 30000)
