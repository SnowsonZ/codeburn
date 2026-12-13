import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { afterEach, expect, it, vi } from 'vitest'
import { registerHubCommands } from '../src/hub/cli.js'
import { HubServer } from '../src/hub/server.js'
import { CACHE_SCHEMA_VERSION, loadPricing } from '../src/models.js'

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

it('uses bundled pricing without network when the urgent cache is absent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-hub-pricing-empty-'))
  vi.stubEnv('CODEBURN_CACHE_DIR', dir)
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '')
  const fetch = vi.spyOn(globalThis, 'fetch')
  try {
    await loadPricing({ allowNetwork: false })
    expect(fetch).not.toHaveBeenCalled()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('prices urgent Hub sync from the fresh disk cache without a pricing network request', async () => {
  const home = await mkdtemp(join(tmpdir(), 'codeburn-hub-pricing-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('CODEX_HOME', join(home, '.codex'))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  vi.stubEnv('CODEBURN_PARSE_WORKERS', '0')
  const server = new HubServer({ port: 0, host: '127.0.0.1', dataDir: join(home, 'hub') })
  try {
    const { url } = await server.start()
    const response = await fetch(`${url}/api/v1/devices/register`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${server.getPairingKey()}` }, body: JSON.stringify({ id: 'fixture', name: 'fixture', fingerprint: 'fixture' }) })
    const registered = await response.json() as { syncToken: string }
    const conf = join(home, '.config', 'codeburn'), cache = join(home, 'cache'), source = join(home, '.codex', 'sessions', '2026', '12', '11')
    await Promise.all([mkdir(conf, { recursive: true }), mkdir(cache, { recursive: true }), mkdir(source, { recursive: true })])
    const model = 'gpt-test-cache-only-price', now = new Date().toISOString(), id = '019a0000-1111-7000-8000-000000000001'
    await writeFile(join(conf, 'config.json'), JSON.stringify({ hubs: [{ id: 'hub', name: 'Hub', url }] }))
    await writeFile(join(conf, 'hub-auth.json'), JSON.stringify({ version: 1, tokens: { hub: { hubId: 'hub', url, deviceId: 'fixture', syncToken: registered.syncToken, updatedAt: now } } }))
    await writeFile(join(cache, 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: { [model]: { inputCostPerToken: 0.01, outputCostPerToken: 0.02, cacheReadCostPerToken: 0, cacheWriteCostPerToken: 0, webSearchCostPerRequest: 0, fastMultiplier: 1 } } }))
    const usage = { input_tokens: 100, output_tokens: 10, total_tokens: 110 }
    await writeFile(join(source, `rollout-2026-12-11T00-00-00-${id}.jsonl`), [
      { type: 'session_meta', timestamp: now, payload: { id, cwd: '/tmp/fixture-project', model } },
      { type: 'response_item', timestamp: now, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fixture' }] } },
      { type: 'event_msg', timestamp: now, payload: { type: 'token_count', info: { model, last_token_usage: usage, total_token_usage: usage } } },
    ].map(JSON.stringify).join('\n') + '\n')
    const requests: string[] = [], realFetch = globalThis.fetch
    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => { requests.push(String(input)); return realFetch(input, init) })
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const program = new Command().exitOverride()
    registerHubCommands(program)
    await program.parseAsync(['node', 'codeburn', 'hub', 'sync', '--urgent', '--force', '--format', 'json'])
    const sessions = await server.store.readSessions(['fixture'])
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.totalCostUSD).toBeCloseTo(1.2, 6)
    expect(sessions[0]!.turns[0]!.assistantCalls[0]!.costBasis).not.toBe('unpriced')
    expect(requests.every(request => request.startsWith(url))).toBe(true)
  } finally { await server.stop(); await rm(home, { recursive: true, force: true }) }
})
