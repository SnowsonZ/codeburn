import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { afterAll, afterEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CACHE_SCHEMA_VERSION, getModelCosts, loadPricing, snapshotPricingState, restorePricingState } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'

const original = snapshotPricingState()
const home = await vi.hoisted(async () => {
  const { mkdtemp } = await import('node:fs/promises')
  const dir = await mkdtemp(process.env.HOME + '/new-pricing-')
  process.env.CODEX_HOME = dir + '/.codex'
  return dir
})
afterAll(async () => { await rm(home, { recursive: true, force: true }) })
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  restorePricingState(original)
  clearSessionCache()
})

const model = 'newly-priced-fixture'
const rates = { input_cost_per_token: 8e-6, output_cost_per_token: 40e-6, cache_read_input_token_cost: 4e-7, provider_specific_entry: { fast: 2 } }
const range = { start: new Date('2026-12-12T00:00:00Z'), end: new Date('2026-12-12T23:59:59Z') }
async function fixture(cacheWrites = 0) {
  const codex = join(home, '.codex'), cache = await mkdtemp(join(home, 'cache-'))
  const dir = join(codex, 'sessions', '2026', '12', '12')
  vi.stubEnv('CODEX_HOME', codex)
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '')
  await mkdir(dir, { recursive: true })
  const priceFile = join(cache, 'litellm-pricing.json')
  await writeFile(priceFile, JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { existing: getModelCosts('gpt-5.6-sol') } }))
  const id = '019a0000-1111-7000-8000-000000000001'
  const timestamp = '2026-12-12T06:00:00Z'
  const usage = { input_tokens: 1100, cached_input_tokens: 1000, cache_write_input_tokens: cacheWrites, output_tokens: 10, total_tokens: 1110 }
  const transcript = join(dir, `rollout-2026-12-12T06-00-00-${id}.jsonl`)
  await writeFile(transcript, [
    { type: 'session_meta', timestamp, payload: { id, cwd: '/fixture', model } },
    { type: 'event_msg', timestamp, payload: { type: 'thread_settings_applied', thread_settings: { service_tier: 'priority' } } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { model, last_token_usage: usage, total_token_usage: usage } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  await utimes(transcript, new Date(timestamp), new Date(timestamp))
  return priceFile
}

it('refreshes a still-fresh catalog for a missing model and prices the same read, including priority cache hits', async () => {
  await fixture()
  const fetch = vi.fn(async (_url: string | URL | Request) => new Response(JSON.stringify({ [model]: rates })))
  vi.stubGlobal('fetch', fetch)
  await loadPricing()
  expect(fetch).not.toHaveBeenCalled()
  const [project] = await parseAllSessions(range, 'codex')
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0]?.[0]).not.toContain(model)
  expect(getModelCosts('existing')).not.toBeNull()
  expect(project!.totalCostUSD).toBeCloseTo(0.0032, 9)
  expect(project!.sessions[0]!.turns[0]!.assistantCalls[0]!.costBasis).toBe('calculated')
  expect((await parseAllSessions(range, 'codex'))[0]!.totalCostUSD).toBeCloseTo(0.0032, 9)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it.each([
  { writeRate: 0.000010, input: 60, writes: 40, cost: 0.00336 },
  { writeRate: undefined, input: 100, writes: 0, cost: 0.0032 },
])('prices the original cache writes on a new model with write rate $writeRate, including a warm reload', async ({ writeRate, input, writes, cost }) => {
  await fixture(40)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    [model]: { ...rates, cache_creation_input_token_cost: writeRate },
  }))))
  await loadPricing()
  for (let pass = 0; pass < 2; pass++) {
    const [project] = await parseAllSessions(range, 'codex')
    const session = project!.sessions[0]!
    expect(session.totalCostUSD).toBeCloseTo(cost, 10)
    expect([session.totalInputTokens, session.totalCacheReadTokens, session.totalCacheWriteTokens]).toEqual([input, 1000, writes])
    clearSessionCache()
  }
})

it('keeps known prices offline, coalesces misses and respects a subsequent catalog published by a different process', async () => {
  const file = await fixture()
  const fetch = vi.fn().mockRejectedValue(new Error('offline'))
  vi.stubGlobal('fetch', fetch)
  await loadPricing({ allowNetwork: false })
  const query = () => parseAllSessions(range, 'codex')
  expect((await query())[0]!.totalCostUSD).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
  await loadPricing()
  expect((await query())[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!.costBasis).toBe('unpriced')
  await loadPricing()
  await query()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(getModelCosts('existing')).not.toBeNull()
  const cache = JSON.parse(await readFile(file, 'utf8'))
  cache.timestamp += 1
  cache.data[model] = cache.data.existing
  await writeFile(file, JSON.stringify(cache))
  await loadPricing()
  expect((await query())[0]!.totalCostUSD).toBeCloseTo(0.002, 9)
  expect(fetch).toHaveBeenCalledTimes(1)
})

it('invalidates the resident report when only the local price catalog changes', async () => {
  const file = await fixture()
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], {
    env: { ...process.env, HOME: home, USERPROFILE: home, TZ: 'UTC', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_SERVE_PROGRESSIVE: '1' },
    stdio: ['pipe', 'pipe', 'ignore'],
  })
  const done = once(child, 'close')
  const reader = createInterface({ input: child.stdout })
  const lines = reader[Symbol.asyncIterator]()
  let id = 0
  async function request() {
    const args = ['sessions', '--format', 'json', '--provider', 'codex', '--from', '2026-12-12', '--to', '2026-12-12']
    child.stdin.write(JSON.stringify({ id: ++id, args }) + '\n')
    while (true) {
      const next = await lines.next()
      if (next.done) throw new Error('serve stopped before answering')
      const result = JSON.parse(next.value)
      if (result.id !== id || result.ok === undefined) continue
      expect(result.ok).toBe(true)
      return { row: JSON.parse(result.output)[0], generation: result.generation.n }
    }
  }
  try {
    let before = await request()
    let hit = false
    for (let i = 0; i < 12; i++) {
      const next = await request()
      if (next.generation === before.generation) { hit = true; break }
      before = next
    }
    expect(hit).toBe(true)
    expect(before.row.speedBreakdown.fast.unpricedCalls).toBe(1)
    const cache = JSON.parse(await readFile(file, 'utf8'))
    cache.timestamp += 1
    cache.data[model] = cache.data.existing
    let changed = false
    reader.on('line', line => { if (JSON.parse(line).event === 'sources-changed') changed = true })
    await writeFile(file, JSON.stringify(cache))
    await vi.waitFor(() => expect(changed).toBe(true), { timeout: 3000 })
    const after = await request()
    expect(after.generation).not.toBe(before.generation)
    expect(after.row.cost).toBeCloseTo(0.002, 9)
    expect(after.row.speedBreakdown.fast.premiumUSD).toBeCloseTo(0.001, 9)
    expect(after.row.speedBreakdown.fast.unpricedCalls).toBeUndefined()
  } finally {
    child.stdin.end()
    await done
  }
}, 30_000)
