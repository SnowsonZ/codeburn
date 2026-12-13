import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, describe, expect, it } from 'vitest'

import { MirrorStore } from '../src/hub/mirror-store.js'
import { allowed } from '../src/serve.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('T2.3 serve.ts multi-device allowlist & mirror mtime tracking', () => {
  it('allows --device and --account across all served panel commands', () => {
    const cmds = [
      ['status', '--format', 'menubar-json', '--device', 'all', '--account', 'acct-1'],
      ['report', '--format', 'json', '--device', 'home-mini', '--account', 'all'],
      ['overview', '--device', 'local,home-mini', '--account', 'acct-1,acct-2'],
      ['models', '--format', 'json', '--device', 'all', '--account', 'acct-1'],
      ['sessions', '--format', 'json', '--device', 'all', '--account', 'acct-1'],
      ['compare', '--format', 'json', '--device', 'all', '--account', 'acct-1'],
      ['compare-periods', '--format', 'json', '--device', 'all', '--account', 'acct-1'],
      ['yield', '--format', 'json', '--device', 'all', '--account', 'acct-1'],
      ['spend', '--format', 'flow-json', '--device', 'all', '--account', 'acct-1'],
      ['optimize', '--json', '--device', 'all', '--account', 'acct-1'],
      ['audit', '--format', 'json', '--device', 'all', '--account', 'acct-1'],
    ]
    for (const argv of cmds) {
      expect(allowed(argv), `serve should allow: ${argv.join(' ')}`).toBe(true)
    }
  })

  it('advances MirrorStore.latestMtimeMs when mirror metadata updates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'codeburn-serve-mirror-'))
    tempDirs.push(dir)
    const store = new MirrorStore(dir)

    expect(await store.latestMtimeMs()).toBe(0)
    await store.upsertDeviceMeta({
      id: 'home-mini',
      name: 'Home Mini',
      registeredAt: '2026-06-01T00:00:00.000Z',
      lastSyncAt: '2026-06-10T10:00:00.000Z',
    })
    const m1 = await store.latestMtimeMs()
    expect(m1).toBeGreaterThan(0)

    await new Promise(r => setTimeout(r, 20))
    await store.setCursor('home-mini', '2026-06-10T10:05:00.000Z')
    const m2 = await store.latestMtimeMs()
    expect(m2).toBeGreaterThanOrEqual(m1)
  })
})
