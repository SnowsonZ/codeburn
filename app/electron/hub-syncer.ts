export type HubSyncerPowerMonitor = {
  on(event: 'suspend', listener: () => void): unknown
  on(event: 'resume', listener: () => void): unknown
  removeListener?(event: 'suspend', listener: () => void): unknown
  removeListener?(event: 'resume', listener: () => void): unknown
  getSystemIdleTime?(): number
}

export type HubSyncerApp = {
  on(event: 'will-quit', listener: () => void): unknown
  removeListener?(event: 'will-quit', listener: () => void): unknown
}

export type HubSyncerReason = 'interval' | 'suspend' | 'resume' | 'will-quit' | 'manual'

export type HubSyncerDeps = {
  runSync: (opts: { timeoutMs: number; reason: HubSyncerReason; signal: AbortSignal }) => Promise<unknown>
  powerMonitor?: HubSyncerPowerMonitor
  app?: HubSyncerApp
  intervalMs?: number
  flushTimeoutMs?: number
  resumeDelayMs?: number
}

export type HubSyncerHandle = {
  triggerNow: () => Promise<void>
  flushBeforeSleepOrQuit: (reason: 'suspend' | 'will-quit') => Promise<void>
  stop: () => void
}

const DEFAULT_INTERVAL_MS = 2 * 60 * 1000
const DEFAULT_SYNC_TIMEOUT_MS = 45_000
const DEFAULT_FLUSH_TIMEOUT_MS = 3000
const DEFAULT_RESUME_DELAY_MS = 1000

async function runWithAbortableTimeout(
  task: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number,
  controller: AbortController,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new Error(`hub_sync_timeout_${timeoutMs}ms`))
        }
        resolve()
      }, timeoutMs)
    })
    await Promise.race([
      task(controller.signal).catch(() => undefined),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Background multi-device Hub syncer for Electron main process:
 * - Periodic incremental push + pull every 2 minutes
 * - `powerMonitor.on('suspend')`: fast flush bounded by 3s AbortController deadline
 * - `powerMonitor.on('resume')`: 1s delayed pull + push cursor catch-up
 * - `flushBeforeSleepOrQuit('will-quit')`: invoked from `before-quit` before CLI shutdown, bounded by 3s deadline
 */
export function startHubSyncer(deps: HubSyncerDeps): HubSyncerHandle {
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
  const flushTimeoutMs = deps.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS
  const resumeDelayMs = deps.resumeDelayMs ?? DEFAULT_RESUME_DELAY_MS

  let inFlight: Promise<void> | null = null
  let inFlightController: AbortController | null = null
  let stopped = false
  let resumeTimer: ReturnType<typeof setTimeout> | undefined

  const execute = (reason: HubSyncerReason, timeoutMs: number): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inFlight) {
      if (reason !== 'suspend' && reason !== 'will-quit') return inFlight
      // Cancel a slow collection immediately so the urgent path can skip auxiliary collectors.
      inFlightController?.abort(new Error(`hub_sync_${reason}_preempted`))
      inFlight = null
    }
    const controller = new AbortController()
    inFlightController = controller
    const run = runWithAbortableTimeout(
      signal => deps.runSync({ timeoutMs, reason, signal }),
      timeoutMs,
      controller,
    ).finally(() => {
      if (inFlightController === controller) inFlightController = null
      if (inFlight === run) inFlight = null
    })
    inFlight = run
    return run
  }

  // Check activity in the owner process, including the independent agent. Polling
  // activity every 25 seconds lets an idle machine become active promptly.
  let lastIntervalAt = Date.now()
  const tickMs = deps.intervalMs ?? 25_000
  const interval = setInterval(() => {
    let cadence = intervalMs
    if (deps.intervalMs === undefined && deps.powerMonitor?.getSystemIdleTime) {
      try { cadence = deps.powerMonitor.getSystemIdleTime() < 120 ? 25_000 : DEFAULT_INTERVAL_MS } catch { /* retain idle cadence */ }
    }
    if (Date.now() - lastIntervalAt < cadence) return
    lastIntervalAt = Date.now()
    void execute('interval', Math.max(flushTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS))
  }, tickMs)
  interval.unref?.()

  const onSuspend = () => {
    void execute('suspend', flushTimeoutMs)
  }

  const onResume = () => {
    if (resumeTimer !== undefined) clearTimeout(resumeTimer)
    resumeTimer = setTimeout(() => {
      resumeTimer = undefined
      void execute('resume', Math.max(flushTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS))
    }, resumeDelayMs)
    resumeTimer.unref?.()
  }

  const onWillQuit = () => {
    void execute('will-quit', flushTimeoutMs)
  }

  deps.powerMonitor?.on('suspend', onSuspend)
  deps.powerMonitor?.on('resume', onResume)
  deps.app?.on('will-quit', onWillQuit)

  return {
    triggerNow: () => execute('manual', Math.max(flushTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS)),
    flushBeforeSleepOrQuit: (reason) => execute(reason, flushTimeoutMs),
    stop: () => {
      stopped = true
      if (inFlightController && !inFlightController.signal.aborted) {
        inFlightController.abort(new Error('hub_syncer_stopped'))
      }
      clearInterval(interval)
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer)
        resumeTimer = undefined
      }
      deps.powerMonitor?.removeListener?.('suspend', onSuspend)
      deps.powerMonitor?.removeListener?.('resume', onResume)
      deps.app?.removeListener?.('will-quit', onWillQuit)
    },
  }
}

/** Refresh separately from the bounded Hub sync; retain only the latest healthy sample. */
export function createHubQuotaSampler<T>(read: (signal: AbortSignal) => Promise<T | null>, enabled: () => boolean = () => true): {
  refresh: () => void; latest: () => T | undefined; stop: () => void
} {
  let sample: T | undefined
  let current: AbortController | undefined
  let stopped = false
  return {
    refresh: () => {
      if (stopped || current || !enabled()) return
      const controller = new AbortController()
      current = controller
      void read(controller.signal).then(value => {
        if (!controller.signal.aborted && value !== null) sample = value
      }).catch(() => {}).finally(() => { if (current === controller) current = undefined })
    },
    latest: () => sample,
    stop: () => { stopped = true; current?.abort() },
  }
}

/** Urgent flushes must never start or consume background quota sampling. */
export function quotaSamplesForSync<T>(reason: HubSyncerReason, samplers: { refresh: () => void; latest: () => T | undefined }[]): (T | undefined)[] {
  if (reason === 'suspend' || reason === 'will-quit') return samplers.map(() => undefined)
  for (const sampler of samplers) sampler.refresh()
  return samplers.map(sampler => sampler.latest())
}
