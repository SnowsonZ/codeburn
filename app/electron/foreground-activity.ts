import { lstatSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const LEASE_MS = 1500
const HEARTBEAT_MS = 500
const MAX_WAIT_MS = 5000
const POLL_MS = 250
const marker = (stateDir: string) => path.join(stateDir, 'foreground-query.lease')

/** A short, non-sensitive lease visible to the independent background owner. */
export function createForegroundActivity(stateDir: string): { begin(): () => void; stop(): void } {
  let active = 0
  let timer: ReturnType<typeof setInterval> | undefined
  let sequence = 0
  const pulse = () => {
    const target = marker(stateDir)
    const temporary = `${target}.${process.pid}.${sequence++}.tmp`
    try {
      writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 })
      renameSync(temporary, target)
    } catch { try { unlinkSync(temporary) } catch { /* nothing staged */ } }
  }
  const stop = () => { if (timer) clearInterval(timer); timer = undefined; active = 0 }
  return {
    begin: () => {
      if (active++ === 0) { pulse(); timer = setInterval(pulse, HEARTBEAT_MS); timer.unref?.() }
      let done = false
      return () => { if (done) return; done = true; if (active > 0 && --active === 0 && timer) { clearInterval(timer); timer = undefined } }
    },
    stop,
  }
}

export function isForegroundActive(stateDir: string, now = Date.now()): boolean {
  try {
    const info = lstatSync(marker(stateDir))
    const age = now - info.mtimeMs
    return info.isFile() && !info.isSymbolicLink() && age >= -1000 && age < LEASE_MS
  } catch { return false }
}

/** Delay a background start, bounded even under continuous foreground traffic. */
export async function waitForForeground(stateDir: string, signal: AbortSignal, maxWaitMs = MAX_WAIT_MS): Promise<void> {
  const deadline = Date.now() + maxWaitMs
  while (isForegroundActive(stateDir) && Date.now() < deadline) {
    signal.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, Math.min(POLL_MS, Math.max(0, deadline - Date.now())))
      const abort = () => { clearTimeout(timer); reject(signal.reason) }
      signal.addEventListener('abort', abort, { once: true })
    })
  }
  signal.throwIfAborted()
}
