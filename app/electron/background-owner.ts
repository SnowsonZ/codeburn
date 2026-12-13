import { lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { atomicWriteSecureFileSync } from './quota/security'
import { acquireTrayFileLock, processStartIdentity, releaseTrayFileLock } from './tray-settings'

type Work = { stop(): void; flush(): Promise<void> }
type Options = { home: string; background: boolean; start: () => Work; pollMs?: number; drainMs?: number;
  leaseMs?: number; onFailure?: () => void; agentIdentity?: (pid: number, start: string) => boolean }

function isBackgroundProcess(pid: number, start: string): boolean {
  if (processStartIdentity(pid) !== start) return false
  try {
    const command = execFileSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim()
    return command.startsWith(`${process.execPath} `) && /(?:^|\s)--codeburn-background-agent(?:\s|$)/.test(command)
  } catch { return false }
}

/** The live PID is never displaced by age; a dead owner is reclaimed under the existing takeover lock. */
export function startBackgroundOwnership(options: Options): { stop(): Promise<void>; flush(): Promise<void> } {
  const dir = path.join(options.home, '.codeburn', 'background-agent')
  const target = path.join(dir, 'owner.json')
  const demand = path.join(dir, 'agent.pid')
  const identity = options.background ? processStartIdentity(process.pid) : undefined
  if (options.background && !identity) throw new Error('Cannot identify background agent')
  const startedAt = Date.now()
  const leaseMs = options.leaseMs ?? 30_000
  const writeDemand = () => atomicWriteSecureFileSync(demand, JSON.stringify({ pid: process.pid, start: identity, at: Date.now() }))
  let usable = true
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const info = lstatSync(dir)
    if (!info.isDirectory() || info.isSymbolicLink() || (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())) throw new Error('Unsafe background agent directory')
    if (options.background) writeDemand()
  } catch (error) {
    if (options.background) throw error
    usable = false
  }
  const pollMs = options.pollMs ?? 5000
  const drainMs = options.drainMs ?? 6000
  let fd: number | undefined
  let work: Work | undefined
  let stopped = false
  let draining: Promise<void> | undefined
  const agentPresent = () => {
    try {
      const marker = JSON.parse(readFileSync(demand, 'utf8')) as { pid?: number; start?: string; at?: number }
      if (!Number.isSafeInteger(marker.pid) || !marker.pid || marker.pid <= 0 || !marker.start ||
          typeof marker.at !== 'number' || Date.now() - marker.at > leaseMs || marker.at > Date.now() + 1000) return false
      return (options.agentIdentity ?? isBackgroundProcess)(marker.pid, marker.start)
    } catch { return false }
  }
  const relinquish = (): Promise<void> => {
    if (draining) return draining
    if (!work && fd === undefined) return Promise.resolve()
    work?.stop()
    work = undefined
    const held = fd
    draining = new Promise(resolve => setTimeout(resolve, drainMs)).then(() => {
      if (held !== undefined) releaseTrayFileLock(target, held)
      if (fd === held) fd = undefined
    }).finally(() => { draining = undefined })
    return draining
  }
  const tick = () => {
    if (stopped) return
    if (options.background && !work && Date.now() - startedAt > leaseMs) {
      stopped = true
      try { unlinkSync(demand) } catch { /* already absent */ }
      options.onFailure?.()
      return
    }
    if (options.background && work) {
      try { writeDemand() } catch { void relinquish(); stopped = true; options.onFailure?.(); return }
    }
    if (!options.background && agentPresent()) { void relinquish(); return }
    if (work || draining) return
    if (usable) {
      try { fd = acquireTrayFileLock(target, { waitMs: 0, staleMs: 30_000, protectLive: true }) }
      catch (error) {
        if (options.background || (error instanceof Error && error.message.startsWith('could not lock'))) return
        // An ordinary GUI must keep its existing behaviour if lock setup fails.
        usable = false
      }
    }
    try { work = options.start() } catch {
      if (fd !== undefined) releaseTrayFileLock(target, fd)
      fd = undefined
    }
  }
  tick()
  const timer = setInterval(tick, pollMs)
  if (!options.background) timer.unref()
  return {
    flush: async () => { await work?.flush() },
    stop: async () => {
      stopped = true
      clearInterval(timer)
      await relinquish()
      if (options.background) {
        try { if (JSON.parse(readFileSync(demand, 'utf8')).pid === process.pid) unlinkSync(demand) } catch { /* already absent */ }
      }
    },
  }
}
