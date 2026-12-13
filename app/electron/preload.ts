import { contextBridge, ipcRenderer } from 'electron'

// Handlers resolve with { ok, value } | { ok, error } so the structured error
// `kind` survives the contextBridge boundary. `import type` is erased at build,
// so this shares main.ts's declaration without pulling its runtime in.
import type { Envelope } from './main'

type DateRange = { from: string; to: string }
type DeviceAccountScope = { devices?: string[]; accounts?: string[] }
type PriceRates = { input?: number; output?: number; cacheRead?: number; cacheCreation?: number }

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const res = (await ipcRenderer.invoke(channel, ...args)) as Envelope<T>
  if (res.ok) return res.value
  // Reject with a plain object so `kind` is preserved (Error subclasses lose
  // custom fields when cloned across worlds).
  return Promise.reject(res.error)
}

// Shape matches CodeburnBridge (app/renderer/lib/types.ts); typing is enforced
// renderer-side where `window.codeburn` is declared as CodeburnBridge.
const bridge = {
  // The Electron app's own UI language tag (app.getLocale()), for the renderer's
  // 'system' locale choice. Seeded into the environment by main before the
  // window loads, so it is sync-safe at preload time.
  hasConfiguredHubs: process.env.__CODEBURN_HAS_HUBS__ === '1',
  appLocale: process.env.__CODEBURN_APP_LOCALE__ ?? '',
  getLanguage: () => invoke('codeburn:getLanguage'),
  setLanguage: (language: string | null) => invoke('codeburn:setLanguage', language),
  getCursorSync: () => invoke('codeburn:getCursorSync'),
  setCursorSync: (enabled: boolean) => invoke('codeburn:setCursorSync', enabled),
  getQuota: (force?: boolean, disabled?: string[]) => invoke('codeburn:getQuota', force, disabled),
  getMergedQuota: (force?: boolean, disabled?: string[]) => invoke('codeburn:getMergedQuota', force, disabled),
  hubStatus: () => invoke('codeburn:hubStatus'),
  hubSyncNow: (force?: boolean) => invoke('codeburn:hubSyncNow', force),
  hubRegister: (url: string, name?: string, pairingKey?: string) => invoke('codeburn:hubRegister', url, name, pairingKey),
  getAccountConfig: () => invoke('codeburn:getAccountConfig'),
  saveAccountConfig: (patch: Record<string, unknown>) => invoke('codeburn:saveAccountConfig', patch),
  setBigModelApiKey: (value: string | null) => invoke('codeburn:setBigModelApiKey', value),
  getOverview: (period: string, provider: string, range?: DateRange, configSource?: string | null, background?: boolean, scope?: string, deviceAccountScope?: DeviceAccountScope, purpose?: 'pr-probe') => invoke('codeburn:getOverview', period, provider, range, configSource, background, scope, deviceAccountScope, purpose),
  getTimeline: (period: string, provider: string, range?: DateRange, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getTimeline', period, provider, range, deviceAccountScope),
  getPlans: (period: string, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getPlans', period, background, deviceAccountScope),
  getActReport: () => invoke('codeburn:getActReport'),
  getModels: (period: string, provider: string, byTask: boolean, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getModels', period, provider, byTask, range, background, deviceAccountScope),
  getSessionsWithStatus: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getSessionsWithStatus', period, provider, range, background, deviceAccountScope),
  getSessions: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getSessions', period, provider, range, background, deviceAccountScope),
  getSessionsContributions: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getSessionsContributions', period, provider, range, background, deviceAccountScope),
  getSessionWhy: (id: string, deviceId?: string) => invoke('codeburn:getSessionWhy', id, deviceId),
  getCompareModels: (period: string, provider: string, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getCompareModels', period, provider, background, deviceAccountScope),
  getCompare: (period: string, provider: string, modelA: string, modelB: string, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getCompare', period, provider, modelA, modelB, deviceAccountScope),
  getPeriodCompare: (rangeA: DateRange, rangeB: DateRange, provider: string, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getPeriodCompare', rangeA, rangeB, provider, background, deviceAccountScope),
  getPeriodCompareSessions: (rangeA: DateRange, rangeB: DateRange, provider: string, dimension: string, key: string, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getPeriodCompareSessions', rangeA, rangeB, provider, dimension, key, deviceAccountScope),
  getCompareCohortModels: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getCompareCohortModels', period, provider, range, background, deviceAccountScope),
  getCompareCohort: (period: string, provider: string, modelA: string, modelB: string, range?: DateRange, projects?: string[], category?: string, background?: boolean, deviceAccountScope?: DeviceAccountScope) =>
    invoke('codeburn:getCompareCohort', period, provider, modelA, modelB, range, projects, category, background, deviceAccountScope),
  getYield: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getYield', period, provider, range, background, deviceAccountScope),
  getSpendFlow: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getSpendFlow', period, provider, range, background, deviceAccountScope),
  getBranchSpend: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getBranchSpend', period, provider, range, background, deviceAccountScope),
  getOptimizeReport: (period: string, provider: string, range?: DateRange, background?: boolean, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getOptimizeReport', period, provider, range, background, deviceAccountScope),
  // The once-a-day optimize scan, cached on disk per query scope. `maxAgeMs` 0
  // forces a recompute (Optimize page, manual refresh).
  getOptimizeSnapshot: (period: string, provider: string, range?: DateRange, configSource?: string | null, scope?: string, maxAgeMs?: number, deviceAccountScope?: DeviceAccountScope) =>
    invoke('codeburn:getOptimizeSnapshot', period, provider, range, configSource, scope, maxAgeMs, deviceAccountScope),
  // Power source for the battery-aware live cadence: one read plus a push.
  powerStatus: () => invoke('codeburn:powerStatus'),
  onPowerStatus: (cb: (onBattery: boolean) => void) => {
    const listener = (_e: unknown, onBattery: boolean) => cb(onBattery)
    ipcRenderer.on('codeburn:power', listener)
    return () => { ipcRenderer.removeListener('codeburn:power', listener) }
  },
  getDevices: (period: string) => invoke('codeburn:getDevices', period),
  getDevicesScan: () => invoke('codeburn:getDevicesScan'),
  getShareStatus: () => invoke('codeburn:getShareStatus'),
  getIdentity: () => invoke('codeburn:getIdentity'),
  getAliases: () => invoke('codeburn:getAliases'),
  getProxyPaths: () => invoke('codeburn:getProxyPaths'),
  getAudit: (period: string, provider: string, range?: DateRange, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:getAudit', period, provider, range, deviceAccountScope),
  getPriceOverrides: () => invoke('codeburn:getPriceOverrides'),
  getProjectFilter: () => invoke('codeburn:getProjectFilter'),
  setProjectFilter: (filter: { project: string[]; exclude: string[] }) => invoke('codeburn:setProjectFilter', filter),
  getUnfilteredProjects: () => invoke('codeburn:getUnfilteredProjects'),
  setTransientProject: (projectPath: string | null) => invoke('codeburn:setTransientProject', projectPath),
  setPriceOverride: (model: string, rates: PriceRates) => invoke('codeburn:setPriceOverride', model, rates),
  removePriceOverride: (model: string) => invoke('codeburn:removePriceOverride', model),
  setCurrency: (code: string) => invoke('codeburn:setCurrency', code),
  resetCurrency: () => invoke('codeburn:resetCurrency'),
  addAlias: (from: string, to: string) => invoke('codeburn:addAlias', from, to),
  removeAlias: (from: string) => invoke('codeburn:removeAlias', from),
  removeDevice: (name: string) => invoke('codeburn:removeDevice', name),
  setPlan: (id: string, provider: string) => invoke('codeburn:setPlan', id, provider),
  resetPlan: (provider: string) => invoke('codeburn:resetPlan', provider),
  exportData: (format: string, provider: string, outPath: string, deviceAccountScope?: DeviceAccountScope) => invoke('codeburn:exportData', format, provider, outPath, deviceAccountScope),
  chooseDirectory: () => invoke('codeburn:chooseDirectory'),
  cliStatus: () => invoke('codeburn:cliStatus'),
  telemetryStatus: () => invoke('codeburn:telemetryStatus'),
  setTelemetryEnabled: (enabled: boolean) => invoke('codeburn:telemetrySetEnabled', enabled),
  completeOnboarding: (enabled: boolean) => invoke('codeburn:telemetryOnboarded', enabled),
  telemetryTrack: (name: string, props?: Record<string, unknown>) => invoke('codeburn:telemetryTrack', name, props),
  openExternal: (url: string) => ipcRenderer.invoke('open-external', url),
  // Cold-start scan progress (main → renderer). Returns an unsubscribe fn.
  setActivePage: (page: string) => { void invoke('codeburn:setActivePage', page).catch(() => {}) },
  onDataChanged: (cb: (event: { source: 'local' | 'mirror' }) => void) => {
    const listener = (_e: unknown, event: { source: 'local' | 'mirror' }) => cb(event)
    ipcRenderer.on('codeburn:dataChanged', listener)
    return () => { ipcRenderer.removeListener('codeburn:dataChanged', listener) }
  },
  onProgress: (cb: (event: unknown) => void) => {
    const listener = (_e: unknown, event: unknown) => cb(event)
    ipcRenderer.on('codeburn:progress', listener)
    return () => { ipcRenderer.removeListener('codeburn:progress', listener) }
  },
  // Update availability: a one-shot read plus a push for the launch + 24h checks.
  getUpdateStatus: () => invoke('codeburn:getUpdateStatus'),
  onUpdateStatus: (cb: (status: unknown) => void) => {
    const listener = (_e: unknown, status: unknown) => cb(status)
    ipcRenderer.on('codeburn:update', listener)
    return () => { ipcRenderer.removeListener('codeburn:update', listener) }
  },
  downloadUpdate: () => invoke('codeburn:downloadUpdate'),
  installUpdate: () => invoke('codeburn:installUpdate'),
  // The menubar app and global CLI following the desktop's version: a read, a push, and a run.
  getCompanionUpdate: () => invoke('codeburn:companionUpdateStatus'),
  onCompanionUpdate: (cb: (status: unknown) => void) => {
    const listener = (_e: unknown, status: unknown) => cb(status)
    ipcRenderer.on('codeburn:companionUpdate', listener)
    return () => { ipcRenderer.removeListener('codeburn:companionUpdate', listener) }
  },
  updateCompanions: () => invoke('codeburn:updateCompanions'),
  // The bundled tray app and its Capacity Dock (Windows). Every setter answers with the
  // whole status, so the sidebar renders what took rather than what it asked for.
  companionStatus: () => invoke('codeburn:companionStatus'),
  // The Plugins card's discrete actions, mirroring the macOS card.
  companionInstall: () => invoke('codeburn:companionInstall'),
  companionOpen: () => invoke('codeburn:companionOpen'),
  companionQuit: () => invoke('codeburn:companionQuit'),
  companionUninstall: () => invoke('codeburn:companionUninstall'),
  companionSetDock: (enabled: boolean) => invoke('codeburn:companionSetDock', enabled),
  // The tray app's own settings, in the two files it reads them from.
  trayPrefs: () => invoke('codeburn:trayPrefs'),
  setTrayAppPref: (patch: Record<string, unknown>) => invoke('codeburn:setTrayAppPref', patch),
  setTrayDockPref: (patch: Record<string, unknown>) => invoke('codeburn:setTrayDockPref', patch),
  setLaunchAtLogin: (enabled: boolean) => invoke('codeburn:setLaunchAtLogin', enabled),
  // The macOS menubar app's card on the Plugins page.
  macMenubarStatus: () => invoke('codeburn:macMenubarStatus'),
  macMenubarInstall: () => invoke('codeburn:macMenubarInstall'),
  macMenubarOpen: () => invoke('codeburn:macMenubarOpen'),
  macMenubarSetDock: (enabled: boolean) => invoke('codeburn:macMenubarSetDock', enabled),
  macMenubarSettings: () => invoke('codeburn:macMenubarSettings'),
  macMenubarQuit: () => invoke('codeburn:macMenubarQuit'),
  macMenubarUninstall: () => invoke('codeburn:macMenubarUninstall'),
  onMacMenubarProgress: (cb: (phase: string) => void) => {
    const listener = (_e: unknown, phase: string) => cb(phase)
    ipcRenderer.on('codeburn:macMenubarProgress', listener)
    return () => { ipcRenderer.removeListener('codeburn:macMenubarProgress', listener) }
  },
  // Plugin management
  pluginList: () => invoke('codeburn:pluginList'),
  pluginInfo: (name: string) => invoke('codeburn:pluginInfo', name),
  pluginAdd: (source: string) => invoke('codeburn:pluginAdd', source),
  pluginRemove: (name: string) => invoke('codeburn:pluginRemove', name),
  pluginVerify: (name: string) => invoke('codeburn:pluginVerify', name),
  // Sync auto
  syncAutoStatus: () => invoke('codeburn:syncAutoStatus'),
  syncAutoEnable: (cadence: string, attribution: boolean, accept: boolean) => invoke('codeburn:syncAutoEnable', cadence, attribution, accept),
  syncAutoDisable: () => invoke('codeburn:syncAutoDisable'),
  platform: process.platform,
  arch: process.arch,
}

contextBridge.exposeInMainWorld('codeburn', bridge)
