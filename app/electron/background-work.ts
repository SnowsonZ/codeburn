import { readBigModelApiKey } from './bigmodel-key'
import { waitForForeground } from './foreground-activity'
import { hasConfiguredHubs } from './bridge-handlers'
import { spawnCli, spawnCliAction, startHubWhyWorker } from './cli'
import { createHubQuotaSampler, quotaSamplesForSync, startHubSyncer, type HubSyncerHandle, type HubSyncerPowerMonitor } from './hub-syncer'
import { fetchAntigravityCliQuota } from './quota/antigravity-cli'
import { createWidgetQuotaReader } from './quota/widget-refresh'
import { fetchZcodeQuota } from './quota/zcode'
import { reportWidgetDiagnostic, startWidgetSnapshots, type WidgetDiagnostic } from './widget-snapshot'

/** One owner runs the same collectors in the UI or the independent agent. */
export function startBackgroundWork(options: {
  home: string
  widgetAvailable: boolean
  diagnostic?: WidgetDiagnostic
  powerMonitor?: HubSyncerPowerMonitor
  syncIntervalMs?: number
  widgetCadenceMs?: number
  immediateSync?: boolean
  stateDir?: string
}): { stop(): void; flush(): Promise<void> } {
  const { diagnostic } = options
  let why: ReturnType<typeof startHubWhyWorker> = null
  const reconcileWhy = () => {
    if (!hasConfiguredHubs()) { why?.stop(); why = null; return }
    if (!why?.running()) why = startHubWhyWorker()
  }
  reconcileWhy()
  const whyTimer = setInterval(reconcileWhy, 5000)
  whyTimer.unref()
  const antigravity = createHubQuotaSampler(async signal => {
    const row = await fetchAntigravityCliQuota(signal, true)
    return row.connection === 'connected' && row.details.length
      ? { windows: row.details.map(w => ({ label: w.label, percent: w.percent, resetsAt: w.resetsAt })), updatedAt: new Date().toISOString() } : null
  }, hasConfiguredHubs)
  const zcode = createHubQuotaSampler(async signal => {
    const { quota, accountId } = await fetchZcodeQuota({ signal, readBigModelApiKey: process.platform === 'darwin' ? readBigModelApiKey : undefined })
    if (quota.connection !== 'connected' || quota.rateLimited) return null
    const windows = quota.details.filter(w => (w.label === '5-hour' || w.label === 'Weekly') &&
      Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 1 &&
      (w.resetsAt === null || (typeof w.resetsAt === 'string' && Number.isFinite(Date.parse(w.resetsAt)))))
      .map(w => ({ label: w.label, percent: w.percent, resetsAt: w.resetsAt === null ? null : new Date(w.resetsAt).toISOString() }))
    return windows.length > 0 && windows.length <= 2 ? { windows, updatedAt: new Date().toISOString(), ...(accountId ? { accountId } : {}) } : null
  }, hasConfiguredHubs)
  antigravity.refresh()
  zcode.refresh()
  let stopWidget: (() => void) | undefined
  if (options.widgetAvailable) {
    stopWidget = startWidgetSnapshots(options.home, async (args, opts) => {
      if (options.stateDir && opts?.signal) await waitForForeground(options.stateDir, opts.signal)
      return spawnCli(args, opts)
    },
      createWidgetQuotaReader({ diagnostic, antigravitySample: antigravity.latest,
        pollAntigravity: signal => fetchAntigravityCliQuota(signal, true) }), { diagnostic, cadenceMs: options.widgetCadenceMs })
  } else {
    reportWidgetDiagnostic(diagnostic, { stage: 'startup', result: 'unsupported' })
  }
  const syncer: HubSyncerHandle = startHubSyncer({
    powerMonitor: options.powerMonitor,
    intervalMs: options.syncIntervalMs,
    runSync: async ({ timeoutMs, signal, reason }) => {
      const urgent = reason === 'suspend' || reason === 'will-quit'
      const [sample, zcodeSample] = quotaSamplesForSync(reason, [antigravity, zcode])
      if (!urgent && options.stateDir) await waitForForeground(options.stateDir, signal)
      await spawnCliAction(['hub', 'sync', ...(urgent ? ['--urgent'] : []), '--format', 'json'], {
        timeoutMs, signal,
        extraEnv: { ...(sample ? { CODEBURN_HUB_ANTIGRAVITY: JSON.stringify(sample) } : {}), ...(zcodeSample ? { CODEBURN_HUB_ZCODE: JSON.stringify(zcodeSample) } : {}) },
      }).catch(() => undefined)
    },
  })
  if (options.immediateSync) void syncer.triggerNow()
  return {
    stop: () => { clearInterval(whyTimer); why?.stop(); stopWidget?.(); antigravity.stop(); zcode.stop(); syncer.stop() },
    flush: () => syncer.flushBeforeSleepOrQuit('will-quit'),
  }
}
