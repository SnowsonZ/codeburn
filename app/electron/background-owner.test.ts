import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { startBackgroundOwnership } from './background-owner'
import { processStartIdentity } from './tray-settings'

describe.runIf(process.platform === 'darwin')('macOS background ownership', () => {

it('transfers one owner to the background and back after it exits', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'codeburn-owner-'))
  let active = 0
  let max = 0
  const start = vi.fn(() => {
    max = Math.max(max, ++active)
    return { stop: () => { active-- }, flush: async () => {} }
  })
  const gui = startBackgroundOwnership({ home, background: false, start, pollMs: 10, drainMs: 10, agentIdentity: () => true })
  const bg = startBackgroundOwnership({ home, background: true, start, pollMs: 10, drainMs: 10 })
  try {
    await vi.waitFor(() => { expect(start).toHaveBeenCalledTimes(2); expect(active).toBe(1) }, { timeout: 2000, interval: 10 })
    expect(max).toBe(1)
    await bg.stop()
    await vi.waitFor(() => { expect(start).toHaveBeenCalledTimes(3); expect(active).toBe(1) }, { timeout: 2000, interval: 10 })
    expect(max).toBe(1)
  } finally {
    await bg.stop()
    await gui.stop()
    rmSync(home, { recursive: true, force: true })
  }
})

it('does not mistake an unrelated live process and a reused PID for the agent or owner', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'codeburn-owner-reused-'))
  const dir = path.join(home, '.codeburn', 'background-agent')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const child = spawn(process.execPath, ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] })
  try {
    await once(child.stdout, 'data')
    const pid = child.pid!
    const start = processStartIdentity(pid)!
    writeFileSync(path.join(dir, 'agent.pid'), JSON.stringify({ pid, start, at: Date.now() }))
    writeFileSync(path.join(dir, '.owner.lock'), JSON.stringify({ pid, start: 'an earlier process', at: Date.now() }))
    const run = vi.fn(() => ({ stop() {}, flush: async () => {} }))
    const gui = startBackgroundOwnership({ home, background: false, start: run, pollMs: 10, drainMs: 0 })
    try { expect(run).toHaveBeenCalledOnce() } finally { await gui.stop() }
  } finally {
    child.kill()
    await once(child, 'close')
    rmSync(home, { recursive: true, force: true })
  }
})

it('lets the GUI recover after a live agent repeatedly fails to initialize', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'codeburn-owner-failed-'))
  const start = vi.fn(() => ({ stop() {}, flush: async () => {} }))
  const failed = vi.fn()
  const gui = startBackgroundOwnership({ home, background: false, start, pollMs: 10, drainMs: 10, leaseMs: 100, agentIdentity: () => true })
  const bg = startBackgroundOwnership({ home, background: true, start: () => { throw new Error('failed') },
    onFailure: failed, pollMs: 10, drainMs: 10, leaseMs: 100 })
  try {
    await vi.waitFor(() => { expect(failed).toHaveBeenCalledOnce(); expect(start).toHaveBeenCalledTimes(2) }, { timeout: 2000, interval: 10 })
  } finally { await bg.stop(); await gui.stop(); rmSync(home, { recursive: true, force: true }) }
})

it('reclaims dead PID locks and ignores stale background PID markers', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'codeburn-owner-dead-'))
  const dir = path.join(home, '.codeburn', 'background-agent')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(dir, 'agent.pid'), '2147483646\n')
  writeFileSync(path.join(dir, '.owner.lock'), JSON.stringify({ pid: 2147483646, at: Date.now() }))
  const start = vi.fn(() => ({ stop() {}, flush: async () => {} }))
  const gui = startBackgroundOwnership({ home, background: false, start, pollMs: 10, drainMs: 0 })
  try { expect(start).toHaveBeenCalledOnce() } finally { await gui.stop(); rmSync(home, { recursive: true, force: true }) }
})

it('preserves normal GUI operation when its ownership directory is unusable', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'codeburn-owner-fallback-'))
  mkdirSync(path.join(home, '.codeburn'))
  writeFileSync(path.join(home, '.codeburn', 'background-agent'), 'unusable')
  const start = vi.fn(() => ({ stop() {}, flush: async () => {} }))
  const gui = startBackgroundOwnership({ home, background: false, start, drainMs: 0 })
  try { expect(start).toHaveBeenCalledOnce() } finally { await gui.stop(); rmSync(home, { recursive: true, force: true }) }
})
})
