import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'

import { runWhyWorker } from '../src/hub/client.js'
import { MirrorStore } from '../src/hub/mirror-store.js'
import type { SyncedSessionRecord } from '../src/hub/types.js'
import type { SessionWhy } from '../src/session-why.js'
import { HubServer } from '../src/hub/server.js'
import { buildOptimizeJsonReport, mergeMirroredOptimizeResult, type OptimizeResult } from '../src/optimize.js'
import { resolveSessionWhy } from '../src/session-why.js'
import { buildYieldJsonReport, computeYield } from '../src/yield.js'

const tempDirs: string[] = []
const activeHubs: HubServer[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeHubs.length > 0) {
    await activeHubs.pop()!.stop()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('T2.2 multi-device Yield / Optimize / session-why', () => {
  it('merges pre-computed remote yieldRecords filtered by range, provider, project, and account', async () => {
    const mirrorDir = makeTempDir('codeburn-t22-yield-')
    const store = new MirrorStore(mirrorDir)

    await store.upsertDeviceMeta({
      id: 'home-mini',
      name: 'Home Mini',
      registeredAt: '2026-06-01T00:00:00.000Z',
      lastSyncAt: '2026-06-10T12:00:00.000Z',
    })
    await store.upsertYieldRecords('home-mini', [
      {
        sessionId: 'y-prod-1',
        deviceId: 'home-mini',
        provider: 'claude',
        accountId: 'acct-work',
        project: 'repo-alpha',
        date: '2026-06-10',
        costUSD: 3.5,
        commits: 2,
        reverted: false,
        abandoned: false,
        updatedAt: '2026-06-10T11:00:00.000Z',
      },
      {
        sessionId: 'y-rev-2',
        deviceId: 'home-mini',
        provider: 'claude',
        accountId: 'acct-personal',
        project: 'repo-beta',
        date: '2026-06-10',
        costUSD: 1.25,
        commits: 1,
        reverted: true,
        abandoned: false,
        updatedAt: '2026-06-10T11:30:00.000Z',
      },
      {
        sessionId: 'y-old-3',
        deviceId: 'home-mini',
        provider: 'claude',
        accountId: 'acct-work',
        project: 'repo-alpha',
        date: '2026-05-01',
        costUSD: 9.0,
        commits: 0,
        reverted: false,
        abandoned: true,
        updatedAt: '2026-05-01T11:30:00.000Z',
      },
    ])

    const range = {
      start: new Date('2026-06-10T00:00:00.000Z'),
      end: new Date('2026-06-10T23:59:59.999Z'),
    }

    const summary = await computeYield(range, process.cwd(), 'claude', undefined, undefined, {
      devices: ['home-mini'],
      mirrorStore: store,
      localDevice: { id: 'local-mbp', name: 'Local MBP' },
    })
    expect(summary.total.sessions).toBe(2)
    expect(summary.productive.cost).toBeCloseTo(3.5, 6)
    expect(summary.reverted.cost).toBeCloseTo(1.25, 6)
    expect(summary.details.every(d => d.device?.id === 'home-mini')).toBe(true)

    const filtered = await computeYield(range, process.cwd(), 'claude', ['repo-alpha'], undefined, {
      devices: ['home-mini'],
      accounts: ['acct-work'],
      mirrorStore: store,
      localDevice: { id: 'local-mbp', name: 'Local MBP' },
    })
    expect(filtered.total.sessions).toBe(1)
    expect(filtered.productive.cost).toBeCloseTo(3.5, 6)

    const json = buildYieldJsonReport(filtered, 'Today', range)
    expect(json.details[0]?.device?.id).toBe('home-mini')
    expect(json.details[0]?.account?.id).toBe('acct-work')
  })

  it('merges mirrored optimize findings with local=true/false provenance and device tags', async () => {
    const mirrorDir = makeTempDir('codeburn-t22-opt-')
    const store = new MirrorStore(mirrorDir)

    await store.upsertDeviceMeta({
      id: 'home-mini',
      name: 'Home Mini',
      registeredAt: '2026-06-01T00:00:00.000Z',
      lastSyncAt: '2026-06-10T12:00:00.000Z',
    })
    await store.writeOptimizeFindings('home-mini', [
      {
        id: 'duplicate-reads',
        kind: 'waste',
        title: 'Repeated file reads on Home Mini',
        summary: 'Read the same file 5 times',
        savingsUSD: 0.45,
        accountId: 'acct-work',
        device: { id: 'home-mini', name: 'Home Mini' },
        computedAt: '2026-06-10T12:00:00.000Z',
      },
    ])

    const localResult: OptimizeResult = {
      costRate: 0.00001,
      healthScore: 95,
      healthGrade: 'A',
      findings: [
        {
          id: 'junk-reads',
          title: 'Local junk reads',
          explanation: 'Read lockfile',
          impact: 'low',
          tokensSaved: 5000,
          savingsUSD: 0.15,
          fix: { type: 'command', label: 'Ignore lockfile', text: 'echo ignore' },
        },
      ],
    }

    const merged = await mergeMirroredOptimizeResult(localResult, {
      devices: ['all'],
      mirrorStore: store,
      localDevice: { id: 'local-mbp', name: 'Local MBP' },
    })
    expect(merged.findings).toHaveLength(2)
    const localFinding = merged.findings.find(f => f.id === 'junk-reads')
    const remoteFinding = merged.findings.find(f => f.id === 'duplicate-reads')
    expect(localFinding?.local).toBe(true)
    expect(localFinding?.device?.id).toBe('local-mbp')
    expect(remoteFinding?.local).toBe(false)
    expect(remoteFinding?.device?.id).toBe('home-mini')

    const report = buildOptimizeJsonReport([], 'Today', merged)
    expect(report.findings.find(f => f.id === 'duplicate-reads')?.local).toBe(false)
    expect(report.findings.find(f => f.id === 'junk-reads')?.local).toBe(true)
  })

  it('proxies remote session-why when online and degrades structurally when offline', async () => {
    const dataDir = makeTempDir('codeburn-t22-hub-')
    const mirrorDir = makeTempDir('codeburn-t22-mirror-')
    const store = new MirrorStore(mirrorDir)

    const hub = new HubServer({ port: 0, dataDir })
    activeHubs.push(hub)
    const info = await hub.start()
    const pairingKey = hub.getPairingKey()

    // Register local client device
    const regRes = await fetch(`${info.url}/api/v1/devices/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${pairingKey}`,
      },
      body: JSON.stringify({ id: 'local-mbp', name: 'Local MBP', fingerprint: 'fp-mbp' }),
    })
    const regJson = (await regRes.json()) as { syncToken: string }

    // Case 1: Remote device offline -> structured degradation { available: false, reason: 'device_offline' }
    await store.upsertDeviceMeta({
      id: 'home-mini',
      name: 'Home Mini',
      registeredAt: '2026-06-01T00:00:00.000Z',
      lastSyncAt: '2026-06-10T12:00:00.000Z',
    })

    const offlineRes = await resolveSessionWhy('home-mini\u0000claude\u0000remote-sess-99', {
      mirrorStore: store,
      config: { hubs: [{ id: 'hub-1', name: 'Home Hub', url: info.url }] },
      authStore: { version: 1, tokens: { 'hub-1': { url: info.url, syncToken: regJson.syncToken, deviceId: 'local-mbp' } } },
    })
    expect(offlineRes).toEqual({
      available: false,
      reason: 'device_offline',
      deviceId: 'home-mini',
      deviceName: 'Home Mini',
      sessionId: 'remote-sess-99',
    })

    // Case 2: the registered source answers through authenticated Hub polling.
    const fakeWhyPayload = { sessionId: 'remote-sess-99', cost: 2.34, title: 'Private session title', turns: [{ prompt: 'Private prompt' }] } as unknown as SessionWhy
    const remote = await fetch(`${info.url}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'home-mini', name: 'Home Mini', fingerprint: 'fp-home' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)
    await hub.store.upsertSessions('home-mini', [{
      sessionId: 'remote-sess-99', project: 'repo', firstTimestamp: '2026-06-10T12:00:00.000Z',
      lastTimestamp: '2026-06-10T12:00:00.000Z', updatedAt: '2026-06-10T12:00:00.000Z', turns: [],
    } as SyncedSessionRecord])
    const controller = new AbortController()
    const worker = runWhyWorker(controller.signal, {
      config: { hubs: [{ id: 'hub-1', name: 'Home Hub', url: info.url }] },
      authStore: { version: 1, tokens: { 'hub-1': { hubId: 'hub-1', url: info.url, syncToken: remote.syncToken, deviceId: 'home-mini', updatedAt: '2026-06-10T12:00:00.000Z' } } },
      resolveWhy: async () => fakeWhyPayload,
    })
    try {
      const onlineRes = await resolveSessionWhy('home-mini\u0000claude\u0000remote-sess-99', {
        mirrorStore: store,
        config: { hubs: [{ id: 'hub-1', name: 'Home Hub', url: info.url }] },
        authStore: { version: 1, tokens: { 'hub-1': { url: info.url, syncToken: regJson.syncToken, deviceId: 'local-mbp' } } },
      })
      expect(onlineRes?.available).toBe(true)
      if (onlineRes?.available) {
        expect(onlineRes.why.sessionId).toBe('remote-sess-99')
        expect(onlineRes.why.cost).toBe(2.34)
        expect(onlineRes.why.title).toBe('')
        expect(onlineRes.why.turns).toEqual([])
      }
    } finally {
      controller.abort()
      await worker
    }

    const stoppedRes = await resolveSessionWhy('home-mini\u0000claude\u0000remote-sess-99', {
      mirrorStore: store,
      config: { hubs: [{ id: 'hub-1', name: 'Home Hub', url: info.url }] },
      authStore: { version: 1, tokens: { 'hub-1': { url: info.url, syncToken: regJson.syncToken, deviceId: 'local-mbp' } } },
    })
    expect(stoppedRes).toMatchObject({ available: false, reason: 'device_offline', deviceId: 'home-mini', sessionId: 'remote-sess-99' })
  }, 10_000)
})
