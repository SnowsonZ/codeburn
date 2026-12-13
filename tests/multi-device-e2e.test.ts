import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, readdir, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import { HubServer } from '../src/hub/server.js'
import { MirrorStore } from '../src/hub/mirror-store.js'
import { dedupeQuotaSnapshots } from '../src/hub/quota-dedup.js'
import type { QuotaSnapshotRecord, SyncedSessionRecord } from '../src/hub/types.js'
import { parseAllSessions, filterProjectsByName } from '../src/parser.js'
import { buildDurablePeriod } from '../src/usage-aggregator.js'

const tempDirs: string[] = []
const servers: HubServer[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeSyncedSession(opts: {
  sessionId: string
  deviceId: string
  deviceName: string
  provider: string
  project: string
  accountId: string
  accountLabel: string
  costUSD: number
  timestamp: string
}): SyncedSessionRecord {
  const model = opts.provider === 'codex' ? 'gpt-5-codex' : 'claude-sonnet-4-5'
  return {
    sessionId: opts.sessionId,
    project: opts.project,
    projectPath: `/workspace/${opts.project}`,
    provider: opts.provider,
    firstTimestamp: opts.timestamp,
    lastTimestamp: opts.timestamp,
    updatedAt: opts.timestamp,
    turns: [
      {
        turnIndex: 0,
        userTimestamp: opts.timestamp,
        category: 'feature',
        assistantCalls: [
          {
            timestamp: opts.timestamp,
            model,
            provider: opts.provider,
            costUSD: opts.costUSD,
            usage: {
              inputTokens: 1000,
              outputTokens: 200,
              reasoningTokens: 0,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 500,
            },
          },
        ],
        totalCostUSD: opts.costUSD,
        totalInputTokens: 1000,
        totalOutputTokens: 200,
        totalCacheCreationTokens: 0,
        totalCacheReadTokens: 500,
        toolCalls: [],
        mcpServers: [],
        bashCommands: [],
        skillInvocations: [],
        subagentInvocations: [],
      },
    ],
    totalCostUSD: opts.costUSD,
    totalSavingsUSD: 0,
    totalProxiedCostUSD: 0,
    totalInputTokens: 1000,
    totalOutputTokens: 200,
    totalCacheCreationTokens: 0,
    totalCacheReadTokens: 500,
    apiCalls: 1,
    modelBreakdown: {
      [model]: {
        calls: 1,
        costUSD: opts.costUSD,
        savingsUSD: 0,
        tokens: {
          inputTokens: 1000,
          outputTokens: 200,
          reasoningTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 500,
        },
      },
    },
    categoryBreakdown: {
      feature: { turns: 1, costUSD: opts.costUSD, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 },
    },
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    skillBreakdown: {},
    subagentBreakdown: {},
    device: { id: opts.deviceId, name: opts.deviceName },
    account: { id: opts.accountId, provider: opts.provider, label: opts.accountLabel },
  }
}

afterEach(async () => {
  while (servers.length > 0) {
    await servers.pop()!.stop()
  }
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('T2.4 M1+M2 multi-device end-to-end integration', () => {
  it('syncs across two devices via Hub, strips secrets, filters orthogonally, dedupes quota, and degrades offline', async () => {
    const hubDir = await makeTempDir('codeburn-e2e-hub-')
    const mirrorBDir = await makeTempDir('codeburn-e2e-mirror-b-')

    const hub = new HubServer({
      host: '127.0.0.1',
      port: 0,
      dataDir: hubDir,
    })
    servers.push(hub)
    const { url: baseUrl } = await hub.start()
    const pairingKey = hub.getPairingKey()

    // 1. Register both macbook-pro (Device A) and home-mini (Device B)
    const regA = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${pairingKey}`,
      },
      body: JSON.stringify({ id: 'macbook-pro', name: 'MacBook Pro', fingerprint: 'fp-mbp' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)
    const regB = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${pairingKey}`,
      },
      body: JSON.stringify({ id: 'home-mini', name: 'Home Mini', fingerprint: 'fp-home' }),
    }).then(r => r.json() as Promise<{ syncToken: string }>)

    const nowIso = new Date().toISOString()
    const dayStr = nowIso.slice(0, 10)

    // 2. Device A pushes sessions (including forbidden secret fields to verify sanitization) + quota, then goes offline
    const dirtySessionA = {
      ...makeSyncedSession({
        sessionId: 'sess-a1',
        deviceId: 'macbook-pro',
        deviceName: 'MacBook Pro',
        provider: 'claude',
        project: 'alpha-repo',
        accountId: 'acc-work',
        accountLabel: 'Work Claude',
        costUSD: 4.5,
        timestamp: nowIso,
      }),
      prompt: 'TOP_SECRET_PROMPT_SHOULD_BE_STRIPPED',
      diff: 'SECRET_DIFF_CONTENT',
      apiKey: 'sk-ant-plaintext-secret',
    }
    const sessionA2 = makeSyncedSession({
      sessionId: 'sess-a2',
      deviceId: 'macbook-pro',
      deviceName: 'MacBook Pro',
      provider: 'codex',
      project: 'beta-repo',
      accountId: 'acc-personal',
      accountLabel: 'Personal Codex',
      costUSD: 2.0,
      timestamp: nowIso,
    })
    const quotaA: QuotaSnapshotRecord[] = [
      {
        provider: 'codex',
        accountId: 'acc-shared',
        accountLabel: 'Shared Codex',
        deviceId: 'macbook-pro',
        deviceName: 'MacBook Pro',
        connection: 'connected',
        primary: { label: '5h', percent: 0.28, resetsAt: null },
        details: [],
        planLabel: 'Plus',
        updatedAt: '2026-12-10T10:00:00.000Z',
      },
    ]

    const pushA = await fetch(`${baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${regA.syncToken}`,
      },
      body: JSON.stringify({
        device: { id: 'macbook-pro', name: 'MacBook Pro' },
        cursor: nowIso,
        sessions: [dirtySessionA, sessionA2],
        quotaSnapshots: quotaA,
      }),
    })
    expect(pushA.status).toBe(200)

    // Device B pushes its own session + fresher quota snapshot for the SAME shared account
    const sessionB1 = makeSyncedSession({
      sessionId: 'sess-b1',
      deviceId: 'home-mini',
      deviceName: 'Home Mini',
      provider: 'claude',
      project: 'alpha-repo',
      accountId: 'acc-work',
      accountLabel: 'Work Claude',
      costUSD: 3.5,
      timestamp: nowIso,
    })
    const quotaB: QuotaSnapshotRecord[] = [
      {
        provider: 'codex',
        accountId: 'acc-shared',
        accountLabel: 'Shared Codex',
        deviceId: 'home-mini',
        deviceName: 'Home Mini',
        connection: 'connected',
        primary: { label: '5h', percent: 0.32, resetsAt: null },
        details: [],
        planLabel: 'Plus',
        updatedAt: '2026-12-10T10:05:00.000Z',
      },
    ]
    const pushB = await fetch(`${baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${regB.syncToken}`,
      },
      body: JSON.stringify({
        device: { id: 'home-mini', name: 'Home Mini' },
        cursor: nowIso,
        sessions: [sessionB1],
        quotaSnapshots: quotaB,
      }),
    })
    expect(pushB.status).toBe(200)

    // 3. Device B pulls Device A's mirror bundle into its local MirrorStore
    const pullRes = await fetch(`${baseUrl}/api/v1/sync/pull?exclude=home-mini`, {
      headers: { authorization: `Bearer ${regB.syncToken}` },
    })
    expect(pullRes.status).toBe(200)
    const pullBody = await pullRes.json() as { bundles: Array<Parameters<MirrorStore['applyRemoteBundle']>[0]> }
    expect(pullBody.bundles.length).toBe(1)

    const mirrorB = new MirrorStore(mirrorBDir)
    for (const bundle of pullBody.bundles) {
      await mirrorB.applyRemoteBundle(bundle)
    }
    await mirrorB.upsertSessions('home-mini', [sessionB1])
    await mirrorB.writeQuotaSnapshots('home-mini', quotaB)

    // Privacy redline: mirror files on disk must NEVER contain stripped secrets
    const sessionsDirA = join(mirrorBDir, 'macbook-pro', 'sessions')
    const filesA = await readdir(sessionsDirA)
    expect(filesA.length).toBeGreaterThan(0)
    const rawJsonA = await readFile(join(sessionsDirA, filesA[0]!), 'utf-8')
    expect(rawJsonA).not.toContain('TOP_SECRET_PROMPT_SHOULD_BE_STRIPPED')
    expect(rawJsonA).not.toContain('SECRET_DIFF_CONTENT')
    expect(rawJsonA).not.toContain('sk-ant-plaintext-secret')

    // 4. Verify Quota dedup across devices on Hub endpoint & local deduper
    const hubQuotaRes = await fetch(`${baseUrl}/api/v1/quota`, {
      headers: { authorization: `Bearer ${regB.syncToken}` },
    })
    expect(hubQuotaRes.status).toBe(200)
    const hubQuota = await hubQuotaRes.json() as { quotas: QuotaSnapshotRecord[] }
    expect(hubQuota.quotas).toHaveLength(1)
    expect(hubQuota.quotas[0]?.deviceId).toBe('home-mini')
    expect(hubQuota.quotas[0]?.primary?.percent).toBe(0.32)

    const localDeduped = dedupeQuotaSnapshots([...quotaA, ...quotaB])
    expect(localDeduped).toHaveLength(1)
    expect(localDeduped[0]?.deviceId).toBe('home-mini')

    // 5. Shut down Hub completely to prove local + mirror reads degrade offline with zero errors
    await hub.stop()
    servers.pop()

    const range = {
      start: new Date(`${dayStr}T00:00:00.000Z`),
      end: new Date(`${dayStr}T23:59:59.999Z`),
    }

    // All devices (macbook-pro + home-mini)
    const allProjects = await parseAllSessions(range, 'all', {
      devices: ['macbook-pro', 'home-mini'],
      mirrorStore: mirrorB,
    })
    const totalAllCost = allProjects.reduce((s, p) => s + p.totalCostUSD, 0)
    expect(totalAllCost).toBeCloseTo(10.0, 5) // 4.5 + 2.0 + 3.5

    // Single device filter
    const onlyA = await parseAllSessions(range, 'all', {
      devices: ['macbook-pro'],
      mirrorStore: mirrorB,
    })
    expect(onlyA.reduce((s, p) => s + p.totalCostUSD, 0)).toBeCloseTo(6.5, 5)

    // Orthogonal device × account × provider × project filter
    const orthogonal = filterProjectsByName(
      await parseAllSessions(range, 'claude', {
        devices: ['macbook-pro', 'home-mini'],
        accounts: ['acc-work'],
        mirrorStore: mirrorB,
      }),
      ['alpha-repo'],
      [],
    )
    expect(orthogonal.reduce((s, p) => s + p.totalCostUSD, 0)).toBeCloseTo(8.0, 5) // 4.5 + 3.5

    // buildDurablePeriod also works offline with mirrorStore
    const durable = await buildDurablePeriod(
      { range, label: 'Today' },
      { provider: 'all', devices: ['macbook-pro', 'home-mini'], accounts: ['acc-work'], mirrorStore: mirrorB },
    )
    expect(durable.data.cost).toBeCloseTo(8.0, 5)
    expect(durable.data.sessions).toBe(2)
  })
})
