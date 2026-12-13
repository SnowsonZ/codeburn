import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { buildHubLaunchAgentPlist, HUB_LAUNCH_AGENT_LABEL } from '../src/hub/deploy-templates.js'
import { HubServer } from '../src/hub/server.js'
import type { SyncedSessionRecord } from '../src/hub/types.js'

function sampleSession(deviceId: string, deviceName: string, accountId: string, tokens = 1500): SyncedSessionRecord {
  const now = new Date()
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  return {
    sessionId: `sess-${deviceId}`,
    project: 'codeburn',
    device: { id: deviceId, name: deviceName },
    account: { id: accountId, provider: 'codex', label: accountId },
    firstTimestamp: `${today}T08:00:00.000Z`,
    lastTimestamp: `${today}T08:10:00.000Z`,
    updatedAt: `${today}T08:11:00.000Z`,
    totalCostUSD: 1.2,
    totalSavingsUSD: 0,
    totalInputTokens: tokens,
    totalOutputTokens: 300,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 200,
    totalCacheWriteTokens: 0,
    apiCalls: 2,
    turns: [],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {
      coding: { turns: 1, costUSD: 1.2, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 },
      debugging: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      feature: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      refactoring: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      testing: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      exploration: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      planning: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      delegation: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      git: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      'build/deploy': { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      conversation: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      brainstorming: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      general: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
    },
    skillBreakdown: {},
    subagentBreakdown: {},
  }
}

describe('HubServer & LaunchAgent deployment', () => {
  let tmpRoot: string
  let hub: HubServer
  let baseUrl: string
  let pairingKey: string

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'codeburn-hub-srv-'))
    hub = new HubServer({ port: 0, dataDir: join(tmpRoot, 'hub') })
    const addr = await hub.start()
    baseUrl = addr.url
    pairingKey = hub.getPairingKey()
  })

  afterEach(async () => {
    await hub.stop()
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('enforces 401 on unauthenticated registration, device routes, widget routes, and credential boundaries', async () => {
    const unauthReg = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'dev-rogue', name: 'Rogue', fingerprint: 'fp-rogue' }),
    })
    expect(unauthReg.status).toBe(401)

    const devRes = await fetch(`${baseUrl}/api/v1/devices`)
    expect(devRes.status).toBe(401)

    const widgetRes = await fetch(`${baseUrl}/codeburn-snapshot`)
    expect(widgetRes.status).toBe(401)

    // Widget key cannot access device APIs
    const widgetOnDevice = await fetch(`${baseUrl}/api/v1/devices`, {
      headers: { Authorization: `Bearer ${hub.getWidgetAccessKey()}` },
    })
    expect(widgetOnDevice.status).toBe(401)

    // Pairing key cannot access widget or sync routes directly
    const pairingOnWidget = await fetch(`${baseUrl}/codeburn-snapshot`, {
      headers: { Authorization: `Bearer ${pairingKey}` },
    })
    expect(pairingOnWidget.status).toBe(401)
  })

  it('binds re-registration to existing device identity, blocks takeover, and enforces partition isolation', async () => {
    const oneTime = hub.createPairingCode()
    const regA = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oneTime.code}` },
      body: JSON.stringify({ id: 'dev-mbp', name: 'MacBook Pro', fingerprint: 'fp-a' }),
    }).then(r => r.json()) as { syncToken: string }
    expect(regA.syncToken).toMatch(/^[a-f0-9]{64}$/)

    // One-time code cannot be reused
    const reuseRes = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${oneTime.code}` },
      body: JSON.stringify({ id: 'dev-second', name: 'Second', fingerprint: 'fp-2' }),
    })
    expect(reuseRes.status).toBe(401)

    // Takeover attempt with mismatched fingerprint is rejected AND does not revoke original token
    const takeoverUnauth = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-mbp', name: 'Attacker', fingerprint: 'fp-attacker' }),
    })
    expect(takeoverUnauth.status).toBe(403)

    // Legitimate device token still works after rejected takeover
    const stillValid = await fetch(`${baseUrl}/api/v1/devices`, {
      headers: { Authorization: `Bearer ${regA.syncToken}` },
    })
    expect(stillValid.status).toBe(200)

    // Legitimate re-registration with own syncToken & matching fingerprint preserves token
    const reReg = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regA.syncToken}` },
      body: JSON.stringify({ id: 'dev-mbp', name: 'MacBook Pro Renamed', fingerprint: 'fp-a' }),
    }).then(r => r.json()) as { syncToken: string }
    expect(reReg.syncToken).toBe(regA.syncToken)

    // Partition isolation: dev-mbp cannot push to dev-home
    const crossPush = await fetch(`${baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${regA.syncToken}` },
      body: JSON.stringify({
        device: { id: 'dev-home', name: 'Home' },
        sessions: [sampleSession('dev-home', 'Home', 'codex-home')],
      }),
    })
    expect(crossPush.status).toBe(403)

    // Device token cannot access widget snapshot
    const devOnWidget = await fetch(`${baseUrl}/codeburn-snapshot`, {
      headers: { Authorization: `Bearer ${regA.syncToken}` },
    })
    expect(devOnWidget.status).toBe(401)
  })

  it('strips prompt-as-project, userMessage, diffs, bash args, and secrets via runtime allowlist on receive', async () => {
    const reg = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-clean', name: 'Clean Mac', fingerprint: 'fp-clean' }),
    }).then(r => r.json()) as { syncToken: string }

    const secretPrompt = 'Please fix auth using sk-live-secret1234567890 and Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig1234567890'
    const dirtySession = {
      ...sampleSession('dev-clean', 'Clean Mac', 'codex-1'),
      project: secretPrompt,
      title: secretPrompt,
      workingDirectory: undefined,
      prompt: 'TOP_SECRET_PROMPT_BODY',
      diff: 'diff --git a/secret.ts b/secret.ts\n+const apiKey = "sk-ant-99999999999"',
      apiKey: 'sk-proj-leak999999999999',
      turns: [
        {
          userMessage: secretPrompt,
          timestamp: '2026-12-10T08:00:00.000Z',
          sessionId: 'sess-dev-clean',
          category: 'coding',
          retries: 0,
          hasEdits: true,
          assistantCalls: [
            {
              provider: 'devin',
              model: 'gpt-5',
              usage: {
                inputTokens: 100,
                outputTokens: 50,
                cacheCreationInputTokens: 0,
                cacheReadInputTokens: 0,
                cachedInputTokens: 0,
                reasoningTokens: 0,
                webSearchRequests: 0,
              },
              costUSD: 0.1,
              tools: ['Bash'],
              mcpTools: [],
              skills: [],
              subagentTypes: [],
              hasAgentSpawn: false,
              hasPlanMode: false,
              speed: 'standard',
              timestamp: '2026-12-10T08:00:01.000Z',
              bashCommands: ['curl -H "Authorization: Bearer secret_tok" https://api.example.com'],
              deduplicationKey: 'devin:1',
              toolSequence: [[{ tool: 'Bash', command: 'export API_KEY=sk-secret12345678' }]],
            },
          ],
        },
      ],
      bashBreakdown: {
        'curl -H "Authorization: Bearer secret_tok"': { calls: 1 },
        'API_KEY=sk-secret12345678': { calls: 1 },
      },
    }

    const pushRes = await fetch(`${baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.syncToken}` },
      body: JSON.stringify({
        device: { id: 'dev-clean', name: 'Clean Mac' },
        cursor: '2026-12-10T08:30:00.000Z',
        sessions: [dirtySession],
        optimizeFindings: [
          {
            id: 'opt-1',
            kind: 'waste',
            title: 'Leak test Bearer tok_secret_123456',
            summary: 'Found sk-live-secret1234567890 in prompt',
            project: secretPrompt,
            device: { id: 'dev-spoof', name: 'Spoof' },
            computedAt: '2026-12-10T08:30:00.000Z',
            extraSecret: 'SHOULD_NOT_SURVIVE',
          },
        ],
      }),
    })
    expect(pushRes.status).toBe(200)

    const persistedSessions = await readFile(join(tmpRoot, 'hub', 'mirrors', 'dev-clean', 'sessions', '2026-12.json'), 'utf-8')
    const persistedOpt = await readFile(join(tmpRoot, 'hub', 'mirrors', 'dev-clean', 'optimize.json'), 'utf-8')
    for (const rawText of [persistedSessions, persistedOpt]) {
      expect(rawText).not.toContain('TOP_SECRET_PROMPT_BODY')
      expect(rawText).not.toContain('sk-live-secret1234567890')
      expect(rawText).not.toContain('sk-ant-99999999999')
      expect(rawText).not.toContain('sk-proj-leak999999999999')
      expect(rawText).not.toContain('sk-secret12345678')
      expect(rawText).not.toContain('secret_tok')
      expect(rawText).not.toContain('diff --git')
      expect(rawText).not.toContain('SHOULD_NOT_SURVIVE')
      expect(rawText).not.toContain('Please fix auth')
    }
    expect(persistedOpt).toContain('"id": "dev-clean"')
    expect(persistedOpt).not.toContain('dev-spoof')
  })

  it('registers devices, handles idempotent push/pull, dedupes quota, returns 503 for offline session-why, and filters widget snapshot', async () => {
    const regA = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-mbp', name: 'MacBook Pro', fingerprint: 'fp-a' }),
    }).then(r => r.json()) as { syncToken: string }

    const regB = await fetch(`${baseUrl}/api/v1/devices/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pairingKey}` },
      body: JSON.stringify({ id: 'dev-home', name: 'Home Intel Mac', fingerprint: 'fp-b' }),
    }).then(r => r.json()) as { syncToken: string }

    expect(regA.syncToken).toMatch(/^[a-f0-9]{64}$/)
    expect(regB.syncToken).toMatch(/^[a-f0-9]{64}$/)

    // Push from device A
    const pushA = await fetch(`${baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regA.syncToken}`,
      },
      body: JSON.stringify({
        device: { id: 'dev-mbp', name: 'MacBook Pro' },
        cursor: '2026-12-10T08:30:00.000Z',
        sessions: [sampleSession('dev-mbp', 'MacBook Pro', 'codex-work', 2000)],
        quotaSnapshots: [
          {
            provider: 'codex',
            accountId: 'codex-shared',
            accountLabel: 'Shared Codex',
            deviceId: 'dev-mbp',
            deviceName: 'MacBook Pro',
            connection: 'connected',
            primary: { label: '5h', percent: 0.45, resetsAt: null },
            details: [],
            planLabel: 'Plus',
            updatedAt: '2026-12-10T08:30:00.000Z',
          },
        ],
      }),
    })
    expect(pushA.status).toBe(200)

    // Push from device B with older quota for same account + distinct session
    const pushB = await fetch(`${baseUrl}/api/v1/sync/push`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${regB.syncToken}`,
      },
      body: JSON.stringify({
        device: { id: 'dev-home', name: 'Home Intel Mac' },
        cursor: '2026-12-10T08:20:00.000Z',
        sessions: [sampleSession('dev-home', 'Home Intel Mac', 'codex-home', 1000)],
        quotaSnapshots: [
          {
            provider: 'codex',
            accountId: 'codex-shared',
            accountLabel: 'Shared Codex',
            deviceId: 'dev-home',
            deviceName: 'Home Intel Mac',
            connection: 'connected',
            primary: { label: '5h', percent: 0.25, resetsAt: null },
            details: [],
            planLabel: 'Plus',
            updatedAt: '2026-12-10T08:00:00.000Z',
          },
        ],
      }),
    })
    expect(pushB.status).toBe(200)

    // Pull from device B excluding self
    const pullRes = await fetch(`${baseUrl}/api/v1/sync/pull?exclude=dev-home`, {
      headers: { Authorization: `Bearer ${regB.syncToken}` },
    }).then(r => r.json()) as { bundles: Array<{ device: { id: string } }>; cursors: Record<string, string> }
    expect(pullRes.bundles).toHaveLength(1)
    expect(pullRes.bundles[0]!.device.id).toBe('dev-mbp')

    // Second pull with updated cursor returns 0 bundles (idempotent incremental pull)
    const pullAgain = await fetch(
      `${baseUrl}/api/v1/sync/pull?exclude=dev-home&cursors=${encodeURIComponent(JSON.stringify(pullRes.cursors))}`,
      { headers: { Authorization: `Bearer ${regB.syncToken}` } },
    ).then(r => r.json()) as { bundles: unknown[] }
    expect(pullAgain.bundles).toHaveLength(0)

    // Quota dedup across devices
    const quotaRes = await fetch(`${baseUrl}/api/v1/quota`, {
      headers: { Authorization: `Bearer ${regB.syncToken}` },
    }).then(r => r.json()) as { quotas: Array<{ deviceId: string; primary: { percent: number } }> }
    expect(quotaRes.quotas).toHaveLength(1)
    expect(quotaRes.quotas[0]!.deviceId).toBe('dev-mbp')
    expect(quotaRes.quotas[0]!.primary.percent).toBe(0.45)

    // Offline session-why proxy returns structured 503
    const whyRes = await fetch(`${baseUrl}/api/v1/devices/dev-mbp/session-why?sessionId=sess-dev-mbp`, {
      headers: { Authorization: `Bearer ${regB.syncToken}` },
    })
    expect(whyRes.status).toBe(503)
    const whyBody = await whyRes.json() as { error: string; deviceId: string }
    expect(whyBody.error).toBe('device_offline')
    expect(whyBody.deviceId).toBe('dev-mbp')

    // Widget snapshot with device filter
    const widgetKey = hub.getWidgetAccessKey()
    const snapAll = await fetch(`${baseUrl}/codeburn-snapshot`, {
      headers: { Authorization: `Bearer ${widgetKey}` },
    }).then(r => r.json()) as { version: number; usage: { records: unknown[] } }
    expect(snapAll.version).toBe(2)
    expect(snapAll.usage.records).toHaveLength(2)

    const snapMbp = await fetch(`${baseUrl}/codeburn-snapshot?device=dev-mbp`, {
      headers: { Authorization: `Bearer ${widgetKey}` },
    }).then(r => r.json()) as { usage: { records: Array<{ deviceId: string }> } }
    expect(snapMbp.usage.records).toHaveLength(1)
    expect(snapMbp.usage.records[0]!.deviceId).toBe('dev-mbp')
  })

  it('builds Intel-compatible LaunchAgent plist without hardcoding /opt/homebrew/bin', () => {
    const plist = buildHubLaunchAgentPlist({
      nodePath: '/usr/local/bin/node',
      cliEntryPath: '/Users/home/codeburn/dist/cli.js',
      port: 37461,
    })
    expect(plist).toContain(`<string>${HUB_LAUNCH_AGENT_LABEL}</string>`)
    expect(plist).toContain('<string>/usr/local/bin/node</string>')
    expect(plist).not.toContain('/opt/homebrew/bin')
    expect(plist).toContain('<key>RunAtLoad</key>')
    expect(plist).toContain('<key>KeepAlive</key>')
  })
})
