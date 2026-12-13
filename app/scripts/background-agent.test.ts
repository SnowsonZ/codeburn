import { lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { atomicPlist, installPrepared, makePlist, waitForStopped } from './background-agent.mjs'

describe.runIf(process.platform === 'darwin')('background LaunchAgent installer', () => {
  it('renders only the app executable and fixed worker argument', () => {
    const plist = makePlist('/Applications/Code & Burn.app/Contents/MacOS/Code Burn')
    expect(plist).toContain('/Applications/Code &amp; Burn.app/Contents/MacOS/Code Burn')
    expect(plist).toContain('--codeburn-background-agent')
    expect(plist).not.toMatch(/token|password|keychain|secret/i)
  })
  it('refuses a symlink and restores and reloads the prior plist after a failed bootstrap', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-agent-plist-'))
    try {
      const file = path.join(root, 'agent.plist')
      const other = path.join(root, 'other')
      writeFileSync(other, 'untouched')
      symlinkSync(other, file)
      expect(() => atomicPlist(file, 'new')).toThrow(/Unsafe/)
      expect(readFileSync(other, 'utf8')).toBe('untouched')
      rmSync(file)
      writeFileSync(file, 'previous')
      let bootstrap = 0
      const run = vi.fn((args: string[]) => { if (args[0] === 'bootstrap' && bootstrap++ === 0) throw new Error('failure') })
      const inspect = vi.fn().mockReturnValueOnce({ loaded: true, pid: 111 }).mockReturnValue({ loaded: false })
      const wait = vi.fn(async () => {})
      await expect(installPrepared({ plist: file, content: 'new', domain: 'gui/1', service: 'gui/1/name', active: true, run, inspect, wait })).rejects.toThrow('failure')
      expect(readFileSync(file, 'utf8')).toBe('previous')
      expect(lstatSync(file).mode & 0o777).toBe(0o600)
      expect(run.mock.calls.map(([args]) => args[0])).toEqual(['bootout', 'bootstrap', 'bootstrap'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('waits for the old PID before bootstrapping and waits again for a partially loaded replacement before rollback', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-agent-drain-'))
    try {
      const file = path.join(root, 'agent.plist')
      writeFileSync(file, 'previous')
      const events: string[] = []
      let bootstraps = 0
      const run = vi.fn((args: string[]) => {
        events.push(args[0]!)
        if (args[0] === 'bootstrap' && bootstraps++ === 0) throw new Error('partial bootstrap')
      })
      const inspect = vi.fn().mockReturnValueOnce({ loaded: true, pid: 111 }).mockReturnValueOnce({ loaded: true, pid: 222 })
      const wait = vi.fn(async (pid?: number) => { events.push(`wait-${pid}`); await new Promise(resolve => setTimeout(resolve, 10)); events.push(`exited-${pid}`) })
      await expect(installPrepared({ plist: file, content: 'new', domain: 'gui/1', service: 'gui/1/name', active: true, run, inspect, wait })).rejects.toThrow('partial bootstrap')
      expect(events).toEqual(['bootout', 'wait-111', 'exited-111', 'bootstrap', 'bootout', 'wait-222', 'exited-222', 'bootstrap'])
      expect(readFileSync(file, 'utf8')).toBe('previous')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('keeps the prior plist and reports a timeout without bootstrapping over a live old PID', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-agent-timeout-'))
    try {
      const file = path.join(root, 'agent.plist')
      writeFileSync(file, 'previous')
      const run = vi.fn()
      const inspect = () => ({ loaded: true, pid: 111 })
      const wait = async () => { throw new Error('Timed out waiting for previous background process to exit') }
      await expect(installPrepared({ plist: file, content: 'new', domain: 'gui/1', service: 'gui/1/name', active: true, run, inspect, wait })).rejects.toThrow(/previous configuration retained.*Timed out/)
      expect(run.mock.calls.map(([args]) => args[0])).toEqual(['bootout'])
      expect(readFileSync(file, 'utf8')).toBe('previous')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('restores the previous service after a delayed old process exits', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-agent-recover-'))
    try {
      const file = path.join(root, 'agent.plist')
      writeFileSync(file, 'previous')
      const run = vi.fn()
      const inspect = vi.fn().mockReturnValueOnce({ loaded: true, pid: 111, start: 'old' }).mockReturnValue({ loaded: false })
      const wait = vi.fn().mockRejectedValueOnce(new Error('Timed out')).mockResolvedValueOnce(undefined)
      await expect(installPrepared({ plist: file, content: 'new', domain: 'gui/1', service: 'gui/1/name', active: true, run, inspect, wait })).rejects.toThrow(/previous service restored/)
      expect(wait).toHaveBeenCalledTimes(2)
      expect(run.mock.calls.map(([args]) => args[0])).toEqual(['bootout', 'bootstrap'])
      expect(readFileSync(file, 'utf8')).toBe('previous')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('preserves the prior plist if a partially loaded replacement cannot be stopped', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'codeburn-agent-rollback-timeout-'))
    try {
      const file = path.join(root, 'agent.plist')
      writeFileSync(file, 'previous')
      let boots = 0
      const run = vi.fn((args: string[]) => { if (args[0] === 'bootstrap' && boots++ === 0) throw new Error('bootstrap failure') })
      const inspect = vi.fn().mockReturnValueOnce({ loaded: true, pid: 111 }).mockReturnValueOnce({ loaded: true, pid: 222 })
      const wait = vi.fn(async (pid?: number) => { if (pid === 222) throw new Error('Timed out waiting for replacement') })
      await expect(installPrepared({ plist: file, content: 'new', domain: 'gui/1', service: 'gui/1/name', active: true, run, inspect, wait })).rejects.toThrow(/previous configuration preserved.*Timed out/)
      expect(readFileSync(file, 'utf8')).toBe('previous')
      expect(run.mock.calls.map(([args]) => args[0])).toEqual(['bootout', 'bootstrap', 'bootout'])
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
  it('waits for a real delayed child exit, and reports a live PID on timeout', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 350)'], { stdio: 'ignore' })
    const exited = once(child, 'exit')
    const unloaded = () => ({ loaded: false })
    await expect(waitForStopped('test', child.pid, undefined, 10, unloaded)).rejects.toThrow(/Timed out.*PID/)
    await waitForStopped('test', child.pid, undefined, 2000, unloaded)
    await exited
    expect(child.exitCode).toBe(0)
  })
})
