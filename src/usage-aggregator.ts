import { groupModelDay } from './model-family.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { homedir, hostname } from 'node:os'
import { CATEGORY_LABELS, type AccountRef, type DeviceRef, type ParsedApiCall, type ProjectSummary, type SessionSummary, type TaskCategory, type DateRange } from './types.js'
import { MirrorStore, dedupeCrossDeviceSessions } from './hub/mirror-store.js'
import { accountCatalog, accountUsageByTool, billingId, reportBillingLinks, linkBillingDays, type BillingLinks, type AccountChoice, type AccountUsage } from './billing-links.js'
import { ACCOUNT_UNATTRIBUTED, antigravityFallbackId, applyAccounts, hasHermesBillingMappings, readAccountLog } from './account-resolver.js'
import { loadSingleAccountPolicy, SingleAccountPolicy } from './single-account-policy.js'
import { gatewayIncludedInTotals, readConfig, type CodeburnConfig } from './config.js'
import { readHubAuth } from './hub/auth-store.js'
import { certFingerprint } from './sharing/pairing.js'
import { X509Certificate } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getSharingDir } from './sharing/store.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { type PeriodData, type ProviderCost, type BreakdownArrays, type MenubarPayload, type ClaudeConfigSelector, type HydrationState, buildMenubarPayload } from './menubar-json.js'
import { type SessionCountBasis } from './session-count-label.js'
import { parseAllSessions, filterProjectsByAccount, resolveParserLocalDevice, filterProjectsByName, mergeProjectSplits, filterProjectsByDays, filterProjectsByClaudeConfigSource, filterProjectsByIdentity, filterProjectsByDateRange, isSessionHydrationComplete, makeProjectFilter, type ProjectFilterTarget, sessionHydrationSnapshot } from './parser.js'
import { hasReferencePrice, findUnpricedModels, getFlatRateModelsConfigHash, getLocalModelSavingsConfigHash, getModelAliasesConfigHash, getPriceOverridesConfigHash, getShortModelName, isExpectedFreeModel, billableOutputTokens, modelRowKey, ownValue } from './models.js'
import { getAllProviders, safeDiscoverSessions } from './providers/index.js'
import { loadPlugins, pluginPayloadSections } from './plugins/loader.js'
import { collectLiveSessions } from './live-sessions.js'
import { claude, getClaudeConfigDirs, getDesktopSessionsDirs } from './providers/claude.js'
import { stat } from 'node:fs/promises'
import { aggregateProjectsIntoDays, priceSplit, buildPeriodDataFromDays, dateKeyInTz } from './day-aggregator.js'
import { aggregateModelEfficiency, buildRetryTax } from './model-efficiency.js'
import { combinedSpeedUsage, isPendingPrice } from './speed-usage.js'
import { aggregateModels, renderJson as renderModelsJson } from './models-report.js'
import { aggregateSpendFlow } from './spend-flow.js'
import type { SessionRow } from './sessions-report.js'
import { aggregateModelTaskTurns, sessionDurationMinutes } from './telemetry-snapshot.js'
import { scanUserCorrections, medianTimeToFirstEditMs, aggregateFileChurn, computePricingCoverage } from './workflow-insights.js'
import { buildPrAttribution, aggregateByBranch, foldedSessionRows } from './sessions-report.js'
import { scanAndDetect } from './optimize.js'
import { callBillableOutputTokens, costBasisShares, sessionBillableOutput, sessionBillableOutputTokens, inferSessionProvider } from './session-output.js'
import { getDateRange } from './cli-date.js'
import { activityStreak } from './streak.js'
import { assignAntigravityFallbackDay, assignUnattributedDayProvider, applyDailyAccountRules, applyDailyAccountRulesByDate, reconcileProviderAccountDays, getDaysInRange, ensureCacheHydrated, loadDailyCache, currentTzKey, cachedProjectIdentities, projectDayIdentity, emptyCache, mergeDayEntries, replaceDayProvider, BACKFILL_DAYS, toDateString, type CategoryDayStats, type DailyCache, type DailyEntry, type DayStatsSlice, type ModelDayStats, type ProjectDayStats, type ProviderDaySlice } from './daily-cache.js'
import { buildGranularHistory } from './granular-history.js'
import { applyClaudeIdentities, identitySplit } from './claude-identity.js'
import { spendProjectIdentity } from './spend-flow.js'
import { folderNameOriginKey, isTemporaryProjectPath, linkedOriginKey, originRepoName, projectOriginKey, TEMPORARY_PROJECTS } from './git-origin.js'
import { AGGREGATE_ONLY_PROVIDER, excludeAggregateOnlyProjects, excludesAggregateOnlyProviders } from './parser.js'
import { projectHermesAccountDays } from './hermes-account-days.js'
import { harnessAccount, projectHarnessDays } from './harness-accounts.js'

type ProjectFilter = (entry: ProjectFilterTarget) => boolean

function scopeIncludesLocal(devices: string[] | undefined, local: DeviceRef | undefined): boolean {
  const selected = devices?.map(d => d.trim()).filter(Boolean) ?? []
  return !selected.length || selected.some(d => d.toLowerCase() === 'all' || d === 'local' || d === local?.id || d === local?.name)
}

// Row caps for the by-PR / by-branch payload aggregations, ranked by cost.
const TOP_BRANCHES = 15
type SubagentRow = NonNullable<BreakdownArrays['subagents']>[number]

export type ProviderSliceTotal = {
  cost: number
  calls: number
  hasUsage: boolean
  inputTokens?: number
  outputTokens?: number
  sessions?: number
  sessionCountBasis?: SessionCountBasis
  cacheReadTokens?: number
  /// True when at least one active day slice in this fold carried no
  /// per-provider cache accounting (a day finalized before the field existed).
  /// The caller uses it to keep the period total UNKNOWN rather than a partial
  /// known sum: an incomplete total must not masquerade as a complete one.
  cacheReadIncomplete?: boolean
}

/// Folds one day's provider slice into the period total. Tokens and sessions are
/// optional on the slice (a day finalized before they were cached carries
/// neither), and stay absent in the total until some day actually reports them,
/// so a consumer can tell "no breakdown" from "zero".
export function addProviderSlice(totals: Record<string, ProviderSliceTotal>, name: string, slice: ProviderDaySlice): void {
  const total = totals[name] ?? { cost: 0, calls: 0, hasUsage: false }
  total.cost += slice.cost
  total.calls += slice.calls
  total.hasUsage ||= providerSliceHasUsage(slice)
  if (slice.inputTokens !== undefined) total.inputTokens = (total.inputTokens ?? 0) + slice.inputTokens
  if (slice.outputTokens !== undefined) total.outputTokens = (total.outputTokens ?? 0) + slice.outputTokens
  // Per-day session ticks are not distinct identities. Keep the max day as a
  // lower bound; never sum occupancy across dates.
  if (slice.sessions !== undefined) total.sessions = Math.max(total.sessions ?? 0, slice.sessions)
  // Cache reads ARE per-call token counts, so they do sum across dates; only
  // the session occupancy above is a non-additive identity signal.
  if (slice.cacheReadTokens !== undefined) {
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + slice.cacheReadTokens
  } else if (providerSliceHasUsage(slice)) {
    // An active day recorded before per-provider cache accounting has no
    // cache read to contribute; an idle day (no usage) is a genuine zero and
    // leaves the total alone. Marking incomplete here lets the consumer drop
    // the partial sum rather than label it complete.
    total.cacheReadIncomplete = true
  }
  totals[name] = total
}

export function providerSliceHasUsage(slice: ProviderDaySlice): boolean {
  return slice.cost > 0
    || slice.savingsUSD > 0
    || slice.calls > 0
    || (slice.sessions ?? 0) > 0
    || (slice.inputTokens ?? 0) > 0
    || (slice.outputTokens ?? 0) > 0
    || (slice.cacheReadTokens ?? 0) > 0
    || (slice.cacheWriteTokens ?? 0) > 0
}

/// Preserve the optional cache-read contract when a provider-scoped durable
/// query projects a day down to one provider. `sliceDayToProvider` keeps the
/// original provider slice under `day.providers`, while the day-level numeric
/// fields use zero-compatible legacy defaults for the older aggregates. The
/// provider detail must inspect that slice directly or an active legacy row
/// with no cache field would become a fabricated known zero.
function cacheReadForProviderDays(days: DailyEntry[], provider: string): Pick<ProviderSliceTotal, 'cacheReadTokens' | 'cacheReadIncomplete'> {
  let cacheReadTokens = 0
  let hasCacheReadValue = false
  let cacheReadIncomplete = false
  for (const day of days) {
    const slice = day.providers[provider]
    if (!slice) continue
    // An explicit zero is a real known value even when the rest of the slice
    // is idle (for example, a configured provider with a finalized zero row).
    // Check field presence before the activity predicate so scoped queries do
    // not turn that contract value into unknown.
    if (slice.cacheReadTokens !== undefined) {
      cacheReadTokens += slice.cacheReadTokens
      hasCacheReadValue = true
      continue
    }
    if (!providerSliceHasUsage(slice)) continue
    cacheReadIncomplete = true
  }
  return {
    ...(hasCacheReadValue ? { cacheReadTokens } : {}),
    ...(cacheReadIncomplete ? { cacheReadIncomplete: true } : {}),
  }
}


export function buildPeriodData(label: string, projects: ProjectSummary[]): PeriodData {
  const sessions = projects.flatMap(p => p.sessions)
  const catTotals: Record<string, { turns: number; cost: number; savingsUSD: number; editTurns: number; oneShotTurns: number }> = {}
  const modelTotals: Record<string, {
    calls: number
    cost: number
    savingsUSD: number
    estimatedCostUSD: number
    tokens: number
    inputTokens: number
    outputTokens: number
    cacheReadTokens: number
    cacheWriteTokens: number
  }> = Object.create(null)
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0

  // Use line items when available. A nonzero invoice for a model can coexist
  // with missing prices on other calls of that very same model.
  const pricedEvidence = new Map<string, number>()
  const pending = new Map<string, { model: string; calls: number; tokens: number }>()
  const observePricing = (model: string, call: ParsedApiCall, output: number) => {
    if (!call.costBasis) return
    const calls = behavioralCallWeight(call)
    pricedEvidence.set(model, (pricedEvidence.get(model) ?? 0) + calls)
    if (!isPendingPrice(call)) return
    const row = pending.get(model) ?? { model, calls: 0, tokens: 0 }
    const u = call.usage
    row.calls += calls
    row.tokens += u.inputTokens + output + Math.max(u.cacheReadInputTokens ?? 0, u.cachedInputTokens ?? 0) + u.cacheCreationInputTokens
    pending.set(model, row)
  }
  for (const sess of sessions) {
    inputTokens += sess.totalInputTokens
    // Per-model output uses the same billable-output rule as the headline:
    // reasoning tokens are added only where the provider reports them
    // separately from output (never twice where output already includes
    // them, #1075). modelBreakdown's raw token counters cannot be summed
    // for display without it. A bucket no surviving call maps to falls
    // back to its own counters under the session's provider.
    //
    // One walk yields both: the headline total and the per-model split come
    // out of the same pass over this session's assistant calls.
    const { total: sessionOut, byModel: sessionModelOut } = sessionBillableOutput(sess, observePricing)
    outputTokens += sessionOut
    cacheReadTokens += sess.totalCacheReadTokens
    cacheWriteTokens += sess.totalCacheWriteTokens
    for (const [cat, d] of Object.entries(sess.categoryBreakdown)) {
      if (!catTotals[cat]) catTotals[cat] = { turns: 0, cost: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
      catTotals[cat].turns += d.turns
      catTotals[cat].cost += d.costUSD
      catTotals[cat].savingsUSD += d.savingsUSD
      catTotals[cat].editTurns += d.editTurns
      catTotals[cat].oneShotTurns += d.oneShotTurns
    }
    for (const [model, d] of Object.entries(sess.modelBreakdown)) {
      if (!Object.hasOwn(modelTotals, model)) modelTotals[model] = { calls: 0, cost: 0, savingsUSD: 0, estimatedCostUSD: 0, tokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
      const acc = modelTotals[model]
      acc.calls += d.calls
      acc.cost += d.costUSD
      acc.savingsUSD += d.savingsUSD
      acc.estimatedCostUSD += d.estimatedCostUSD ?? 0
      acc.tokens += d.tokens.inputTokens + d.tokens.outputTokens + d.tokens.cacheReadInputTokens + d.tokens.cacheCreationInputTokens
      acc.inputTokens += d.tokens.inputTokens
      acc.outputTokens += ownValue(sessionModelOut, model) ?? billableOutputTokens(inferSessionProvider(sess), d.tokens.outputTokens, d.tokens.reasoningTokens)
      acc.cacheReadTokens += d.tokens.cacheReadInputTokens
      acc.cacheWriteTokens += d.tokens.cacheCreationInputTokens
    }
  }

  const legacy = findUnpricedModels(Object.entries(modelTotals)
    .filter(([model, d]) => !pending.has(model) && pricedEvidence.get(model) !== d.calls)
    .map(([model, d]) => ({ model, calls: d.calls, cost: d.cost, tokens: d.tokens })))
  const unpricedModels = [...pending.values(), ...legacy].filter(row => row.calls || row.tokens)
    .sort((a, b) => b.tokens - a.tokens || b.calls - a.calls || a.model.localeCompare(b.model))
  const costBearingCalls = Object.entries(modelTotals)
    .reduce((s, [model, d]) => s + (model === '<synthetic>' || isExpectedFreeModel(model) ? 0 : d.calls), 0)
  const unpricedCalls = unpricedModels.reduce((s, m) => s + m.calls, 0)
  const corrections = scanUserCorrections(projects)

  return {
    label,
    cost: projects.reduce((s, p) => s + p.totalCostUSD, 0),
    savingsUSD: projects.reduce((s, p) => s + p.totalSavingsUSD, 0),
    estimatedCostUSD: projects.reduce((s, p) => s + (p.totalEstimatedCostUSD ?? 0), 0),
    costBasis: costBasisShares(sessions.flatMap(sess => sess.turns.flatMap(turn => turn.assistantCalls))),
    calls: projects.reduce((s, p) => s + p.totalApiCalls, 0),
    sessions: uniqueCanonicalSessionCountFromProjects(projects),
    sessionCountBasis: 'identity',
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    categories: Object.entries(catTotals)
      .sort(([, a], [, b]) => b.cost - a.cost)
      .map(([cat, d]) => ({ name: CATEGORY_LABELS[cat as TaskCategory] ?? cat, rawCategory: cat, ...d })),
    models: Object.entries(modelTotals)
      .sort(([, a], [, b]) => b.cost - a.cost)
      .map(([name, d]) => ({
        name,
        calls: d.calls,
        cost: d.cost,
        savingsUSD: d.savingsUSD,
        estimatedCostUSD: d.estimatedCostUSD,
        inputTokens: d.inputTokens,
        outputTokens: d.outputTokens,
        cacheReadTokens: d.cacheReadTokens,
        cacheWriteTokens: d.cacheWriteTokens,
      })),
    unpricedModels,
    workflow: {
      corrections: corrections.corrections,
      correctionRate: corrections.correctionRate,
      medianTimeToFirstEditMs: medianTimeToFirstEditMs(projects),
    },
    topReworkedFiles: aggregateFileChurn(projects),
    pricingCoverage: computePricingCoverage(costBearingCalls, unpricedCalls),
  }
}

export function getDailyCacheConfigHash(): string {
  const savingsHash = getLocalModelSavingsConfigHash()
  const overridesHash = getPriceOverridesConfigHash()
  const flatRateHash = getFlatRateModelsConfigHash()
  return `localModelSavings=${savingsHash}\u0002priceOverrides=${overridesHash}\u0002flatRateModels=${flatRateHash}\u0002modelAliases=${getModelAliasesConfigHash()}`
}

async function localAttributionContext(): Promise<{ config: CodeburnConfig; deviceId: string }> {
  const config: CodeburnConfig = await readConfig().catch(() => ({}))
  const auth = await readHubAuth()
  const paired = (config.hubs ?? []).map(h => auth.tokens[h.id]).find(t => t && (config.hubs ?? []).some(h => h.id === t.hubId && h.url.replace(/\/+$/, '') === t.url.replace(/\/+$/, '')))
  const cert = await readFile(join(getSharingDir(), 'device-cert.pem'), 'utf8').catch(() => null)
  let fingerprint: string | undefined
  try { if (cert) fingerprint = certFingerprint(new X509Certificate(cert).raw).slice(0, 12) } catch { /* no usable identity */ }
  return { config, deviceId: paired?.deviceId ?? fingerprint ?? 'local' }
}

async function attributeLocalProjects(projects: ProjectSummary[]): Promise<ProjectSummary[]> {
  const { config, deviceId } = await localAttributionContext()
  // The daily cache is a durable raw baseline. Opt-in assumptions are applied
  // when reading/syncing it, so disabling them never leaves synthetic labels
  // sealed into historical usage.
  const { hermesBillingAccounts: _hermes, antigravityFallbackAccount: _antigravity, ...durableConfig } = config
  if (durableConfig.accountBackfillRules) durableConfig.accountBackfillRules = durableConfig.accountBackfillRules.filter(rule => !rule.dailyDate)
  return applyAccounts(projects, { deviceId, deviceName: config.deviceName?.trim() || hostname(), config: durableConfig })
}

async function hydrateCache(): Promise<DailyCache> {
  try {
    return await ensureCacheHydrated(
      // The cache writer seals whole days, gateway slice included: a past
      // day's aggregate row can never be fetched again, so the opt-in has to
      // work retroactively off what was stored.
      (range) => parseAllSessions(range, 'all', { includeAggregateOnly: true }).then(attributeLocalProjects),
      aggregateProjectsIntoDays,
      getDailyCacheConfigHash(),
      // Never finalize the daily history off a partial (interrupted) session
      // hydration — that is what froze empty older days into the chart.
      isSessionHydrationComplete,
      // On a tz-change re-derive the same parse is re-aggregated under the old
      // tzKey so carried slices can be reduced by the turns that re-bucketed
      // across local midnight (issue #770).
      (projects, tz) => aggregateProjectsIntoDays(projects, (iso) => dateKeyInTz(iso, tz)),
    )
  } catch (err) {
    // Previously swallowed silently, which turned any backfill failure into an
    // empty trend/history with no signal (issue #441). Per-file parse errors no
    // longer reach here (they're isolated in parseProviderSources), so anything
    // that does is exceptional and worth surfacing.
    process.stderr.write(
      `codeburn: daily history backfill failed; the trend chart may be incomplete. ` +
      `${err instanceof Error ? err.message : String(err)}\n`
    )
    return emptyCache()
  }
}

/**
 * Finish the existing durable day cache from an already-normalized lifetime
 * session index. The parser callback is only a range projection of `projects`:
 * no source discovery, transcript read, or session-cache parse is repeated.
 */
export async function hydrateDailyCacheFromNormalizedProjects(projects: ProjectSummary[], complete = true): Promise<DailyCache> {
  const attributed = await attributeLocalProjects(projects)
  return ensureCacheHydrated(
    (range) => Promise.resolve(filterProjectsByDateRange(attributed, range)),
    aggregateProjectsIntoDays,
    getDailyCacheConfigHash(),
    () => complete,
    (rangeProjects, tz) => aggregateProjectsIntoDays(rangeProjects, (iso) => dateKeyInTz(iso, tz)),
  )
}

/// The `hydration` block is emitted ONLY inside the resident serve child, which
/// sets this marker on itself at startup. That is the whole one-shot safety
/// rule in one place: a one-shot CLI process never sets it, so `--format
/// menubar-json` from a spawn (including the desktop app's spawn fallback, the
/// Swift menubar, and `codeburn web`) is byte-identical to before and can never
/// carry a partial-data label — it has no second poll to converge with.
export const SERVE_HYDRATION_ENV = 'CODEBURN_SERVE_HYDRATION'

function hydrationStateFor(hydration: ReturnType<typeof sessionHydrationSnapshot> | undefined): HydrationState | undefined {
  if (process.env[SERVE_HYDRATION_ENV] !== '1' || !hydration) return undefined
  // Emitted only while incomplete: absence means complete (the rule one-shot
  // consumers already live by), and a warm serve payload stays byte-identical
  // to the spawned one-shot — the upgrade-path gate asserts exactly that.
  if (hydration.complete) return undefined
  return {
    complete: hydration.complete,
    indexedFiles: hydration.indexedFiles,
    totalFiles: hydration.indexedFiles + hydration.pendingFiles,
  }
}

export type PeriodInfo = { range: DateRange; label: string }
export type AggregateOpts = {
  /** Only the opted-in desktop serve status request may request these fields. */
  desktopReports?: boolean
  provider?: string
  project?: string[]
  exclude?: string[]
  daysSelection?: { range: DateRange; label: string; days: Set<string> } | null
  optimize?: boolean
  claudeConfigSourceId?: string | null
  /// Resolved Claude account hash. Scopes every figure to that account's
  /// surviving sessions, since the day cache carries no identity.
  identity?: string
  /// Build the granular per-bucket timeline (`history.timeline`). Defaults to
  /// true. The desktop app never renders it, so it passes `--no-timeline` to
  /// skip the buildGranularHistory pass on every menubar poll.
  timeline?: boolean
  /// Multi-device scope (`['all']`, `['local']`, or specific device IDs/names).
  devices?: string[]
  /// Account filter (`['all']` or specific account IDs/labels).
  accounts?: string[]
  /// Optional MirrorStore override (primarily for tests).
  mirrorStore?: MirrorStore
  /// Optional local device ref override (primarily for tests).
  localDevice?: DeviceRef
}

type ConfigOption = { id: string; label: string; path: string }

function buildSelector(byId: Map<string, ConfigOption>, selectedId?: string | null): ClaudeConfigSelector | undefined {
  const options = [...byId.values()].sort((a, b) => a.label.localeCompare(b.label))
  if (options.length <= 1) return undefined
  const validSelectedId = selectedId && options.some(option => option.id === selectedId) ? selectedId : null
  return { selectedId: validSelectedId, options }
}

// Complete option list including configs with NO data in the period (so the
// user can still switch to one to confirm it is $0). Only worth the extra
// Claude discovery walk when the user actually has multiple config dirs; a
// single-config user can never have a >1 selector, so skip it and let the
// project-derived path (which also surfaces a Claude Desktop bucket with data)
// stand.
async function claudeConfigSelector(projects: ProjectSummary[], selectedId?: string | null): Promise<ClaudeConfigSelector | undefined> {
  const byId = new Map<string, ConfigOption>()
  for (const session of projects.flatMap(project => project.sessions)) {
    const source = session.source
    if (source?.kind !== 'claude-config' && source?.kind !== 'claude-desktop') continue
    if (!byId.has(source.id)) byId.set(source.id, { id: source.id, label: source.label, path: source.path })
  }
  // The discovery walk lists sources that have no data in the period (so an
  // idle config or Claude Desktop is still selectable). Only worth it when a
  // second source is possible: more than one config dir, or a Claude Desktop
  // sessions dir exists. A plain single-config user skips it entirely.
  const desktopExists = (
    await Promise.all(
      getDesktopSessionsDirs().map(dir => stat(dir).then(s => s.isDirectory()).catch(() => false)),
    )
  ).some(Boolean)
  if ((await getClaudeConfigDirs()).length > 1 || desktopExists) {
    for (const source of await claude.discoverSessions()) {
      if (
        (source.sourceKind !== 'claude-config' &&
          source.sourceKind !== 'claude-desktop' &&
          source.sourceKind !== 'claude-desktop-ledger') ||
        !source.sourceId ||
        !source.sourceLabel ||
        !source.sourcePath
      ) continue
      if (!byId.has(source.sourceId)) byId.set(source.sourceId, { id: source.sourceId, label: source.sourceLabel, path: source.sourcePath })
    }
  }
  return buildSelector(byId, selectedId)
}

/// `d.models` keys by the raw provider id (day-aggregator), same as
/// PeriodData.models — buildTopModels (menubar-json.ts) already merges those
/// into display names for `current.topModels`. Merge here too, so
/// `history.daily[].topModels` (the Spend/Trend charts) cannot disagree with
/// it or with `codeburn models` about what counts as one model (#1239). Raw
/// ids that collapse into one row are kept as `rawModels` so a cached vs
/// uncached route stays visible.
export function mergeDayModelsByDisplayName(models: DailyEntry['models']): Array<{
  name: string
  cost: number
  savingsUSD: number
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  rawModels: string[]
}> {
  const merged = new Map<string, { cost: number; savingsUSD: number; calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; rawModels: string[] }>()
  for (const [raw, m] of Object.entries(models)) {
    if (raw === '<synthetic>') continue
    const name = modelRowKey(raw)
    const acc = merged.get(name) ?? { cost: 0, savingsUSD: 0, calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, rawModels: [] }
    acc.cost += m.cost
    acc.savingsUSD += m.savingsUSD ?? 0
    acc.calls += m.calls
    acc.inputTokens += m.inputTokens
    acc.outputTokens += m.outputTokens
    acc.cacheReadTokens += m.cacheReadTokens ?? 0
    acc.cacheWriteTokens += m.cacheWriteTokens ?? 0
    if (!acc.rawModels.includes(raw)) acc.rawModels.push(raw)
    merged.set(name, acc)
  }
  return [...merged.entries()].map(([name, d]) => ({ name, ...d }))
}

function dailyEntriesToHistory(days: ReturnType<typeof aggregateProjectsIntoDays>): MenubarPayload['history']['daily'] {
  return days.map(d => {
    const topModels = mergeDayModelsByDisplayName(d.models)
      .sort((a, b) => b.cost - a.cost)
      .slice(0, 5)
      .map(m => ({
        name: m.name,
        cost: m.cost,
        savingsUSD: m.savingsUSD,
        calls: m.calls,
        inputTokens: m.inputTokens,
        outputTokens: m.outputTokens,
        cacheReadTokens: m.cacheReadTokens,
        cacheWriteTokens: m.cacheWriteTokens,
        ...(m.rawModels.length > 1 ? { rawModels: m.rawModels } : {}),
      }))
    return {
      date: d.date,
      cost: d.cost,
      savingsUSD: d.savingsUSD,
      calls: d.calls,
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      cacheReadTokens: d.cacheReadTokens,
      cacheWriteTokens: d.cacheWriteTokens,
      topModels,
    }
  })
}

/// Collapse a day to a single provider's slice, promoting the slice's totals to
/// the day-level fields buildPeriodDataFromDays reads. A day with no slice for
/// the provider becomes a zero day (so the date is still present but contributes
/// nothing). The `carried` flag is inherited so a per-provider total can still
/// account for expired-source days.
function sliceDayToProvider(day: DailyEntry, provider: string): DailyEntry {
  const s = Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
  if (!s) {
    return {
      date: day.date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0,
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
      editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
      ...(day.carried ? { carried: true as const } : {}),
    }
  }
  return {
    date: day.date,
    cost: s.cost,
    savingsUSD: s.savingsUSD ?? 0,
    calls: s.calls,
    sessions: s.sessions ?? 0,
    inputTokens: s.inputTokens ?? 0,
    outputTokens: s.outputTokens ?? 0,
    cacheReadTokens: s.cacheReadTokens ?? 0,
    cacheWriteTokens: s.cacheWriteTokens ?? 0,
    editTurns: s.editTurns ?? 0,
    oneShotTurns: s.oneShotTurns ?? 0,
    models: s.models ?? {},
    categories: s.categories ?? {},
    providers: { [provider]: s },
    ...(s.projects ? { projects: s.projects } : {}),
    ...(day.carried ? { carried: true as const } : {}),
  }
}

/// Same rule as the parse-level corpus filter (see AGGREGATE_ONLY_PROVIDER in
/// parser.ts), applied to day entries. The parse filter cannot be used on the
/// paths below: they derive the day entries the daily cache seals, which must
/// keep the gateway slice — it can never be re-fetched for a past day — so the
/// provider is held out of the day's TOTALS here while its slice survives.
export const excludesGatewayFromTotals = excludesAggregateOnlyProviders

/// The complement of `sliceDayToProvider`: the day with one provider's slice
/// subtracted out of every day-level rollup buildPeriodDataFromDays reads,
/// while the slice itself stays under `day.providers` so the provider still
/// reports its own (clearly labelled) total.
///
/// Read-side only. The daily cache seals the whole day including the gateway
/// slice, so flipping `includeGatewayInTotals` re-includes sealed days with no
/// re-fetch — which matters because a gateway row cannot be re-derived from
/// anything on disk.
export function excludeProviderFromDay(day: DailyEntry, provider: string): DailyEntry {
  const s = Object.hasOwn(day.providers, provider) ? day.providers[provider] : undefined
  if (!s) return day
  // Clamped: a slice adopted from a cache generation that recorded more than
  // the day-level field can account for must leave a zero, never a negative
  // headline.
  const sub = (total: number, part: number | undefined): number => Math.max(0, total - (part ?? 0))

  const models: DailyEntry['models'] = {}
  for (const [key, m] of Object.entries(day.models)) {
    const mine = s.models?.[key]
    const left = {
      calls: sub(m.calls, mine?.calls),
      cost: sub(m.cost, mine?.cost),
      savingsUSD: sub(m.savingsUSD ?? 0, mine?.savingsUSD),
      inputTokens: sub(m.inputTokens, mine?.inputTokens),
      outputTokens: sub(m.outputTokens, mine?.outputTokens),
      cacheReadTokens: sub(m.cacheReadTokens, mine?.cacheReadTokens),
      cacheWriteTokens: sub(m.cacheWriteTokens, mine?.cacheWriteTokens),
    }
    // A model id the gateway shares with a locally-parsed provider keeps its
    // remainder; one only the gateway saw drops out of the row list entirely.
    if (Object.values(left).some(v => v > 0)) models[key] = left
  }

  // The provider's own synthetic project ("Vercel AI Gateway") must leave the
  // day's project split too, or `buildPayloadProjects` and the JSON
  // `projects[]` would list spend the headline beside them does not count.
  const projects: DailyEntry['projects'] = day.projects ? {} : undefined
  if (day.projects && projects) {
    for (const [key, p] of Object.entries(day.projects)) {
      const mine = s.projects?.[key]
      const left = {
        cost: sub(p.cost, mine?.cost),
        calls: sub(p.calls, mine?.calls),
        savingsUSD: sub(p.savingsUSD ?? 0, mine?.savingsUSD),
        sessions: sub(p.sessions ?? 0, mine?.sessions),
      }
      if (Object.values(left).some(v => v > 0)) {
        Object.defineProperty(projects, key, {
          value: { ...left, ...(p.path ? { path: p.path } : {}), ...(p.originKey ? { originKey: p.originKey } : {}) },
          enumerable: true, writable: true, configurable: true,
        })
      }
    }
  }

  const categories: DailyEntry['categories'] = {}
  for (const [key, c] of Object.entries(day.categories)) {
    const mine = s.categories?.[key]
    const left = {
      turns: sub(c.turns, mine?.turns),
      cost: sub(c.cost, mine?.cost),
      savingsUSD: sub(c.savingsUSD ?? 0, mine?.savingsUSD),
      editTurns: sub(c.editTurns, mine?.editTurns),
      oneShotTurns: sub(c.oneShotTurns, mine?.oneShotTurns),
    }
    if (Object.values(left).some(v => v > 0)) categories[key] = left
  }

  return {
    ...day,
    cost: sub(day.cost, s.cost),
    savingsUSD: sub(day.savingsUSD, s.savingsUSD),
    calls: sub(day.calls, s.calls),
    sessions: sub(day.sessions, s.sessions),
    inputTokens: sub(day.inputTokens, s.inputTokens),
    outputTokens: sub(day.outputTokens, s.outputTokens),
    cacheReadTokens: sub(day.cacheReadTokens, s.cacheReadTokens),
    cacheWriteTokens: sub(day.cacheWriteTokens, s.cacheWriteTokens),
    editTurns: sub(day.editTurns, s.editTurns),
    oneShotTurns: sub(day.oneShotTurns, s.oneShotTurns),
    models,
    categories,
    ...(projects ? { projects } : {}),
  }
}

/// `days` read for totals, with the aggregate-only provider held out when the
/// scope and the opt-in say so. The provider slices survive untouched, so the
/// provider list built from the same day set still reports the full amount.
export function excludeGatewayFromDays(days: DailyEntry[], providerFilter: string): DailyEntry[] {
  if (!excludesGatewayFromTotals(providerFilter)) return days
  return days.map(day => excludeProviderFromDay(day, AGGREGATE_ONLY_PROVIDER))
}

/// What the caller's day set is NOT counting, so every surface can show the
/// gateway once, clearly labelled. All zero whenever nothing is excluded.
export type ExcludedGatewayTotals = { costUSD: number; calls: number; tokens: number }

export function excludedGatewayTotals(days: DailyEntry[], providerFilter: string): ExcludedGatewayTotals {
  const totals: ExcludedGatewayTotals = { costUSD: 0, calls: 0, tokens: 0 }
  if (!excludesGatewayFromTotals(providerFilter)) return totals
  for (const day of days) {
    const s = Object.hasOwn(day.providers, AGGREGATE_ONLY_PROVIDER) ? day.providers[AGGREGATE_ONLY_PROVIDER] : undefined
    if (!s) continue
    totals.costUSD += s.cost
    totals.calls += s.calls
    totals.tokens += (s.inputTokens ?? 0) + (s.outputTokens ?? 0) + (s.cacheReadTokens ?? 0) + (s.cacheWriteTokens ?? 0)
  }
  return totals
}

/// Overlay surviving provider-scoped source data onto the durable all-provider
/// cache without touching unrelated providers. The result is provider-sliced so
/// headline and history consumers cannot accidentally count unrelated providers.
///
/// A settled day's sources age off disk continuously, so a fresh
/// provider-scoped parse of a historical date is a LOWER BOUND, not a
/// correction. Setting it unconditionally (what this did) replaced finalized
/// cache days with whatever the shrunken parse could still see, so the scoped
/// view reported a fraction of the day the all-provider view served off the
/// same cache.
///
/// The rule is therefore: fresh may FILL a (date, provider) the cache lacks,
/// and wins on any day still inside the settle window, but it may never SHRINK
/// a settled day the cache already holds. That is exactly mergeDayEntries with
/// guardPartialSurvival, whose argument order matters: `fresh` is primary and
/// the cache baseline is secondary, so the guard reads the shrink in the
/// direction it expects. Filling still has to work, because on a cold cache
/// the scoped parse is the only source a historical day has.
export function overlayProviderDaySlices(
  baseline: DailyEntry[],
  fresh: DailyEntry[],
  provider: string,
): DailyEntry[] {
  const freshSliced = fresh
    .filter(day => Object.hasOwn(day.providers, provider))
    .map(day => sliceDayToProvider(day, provider))
  const sliced = baseline.map(day => sliceDayToProvider(day, provider))
  return mergeDayEntries(freshSliced, sliced, false, undefined, true)
}

/// `path` is absent on entries whose sessions were gone before it could be
/// recorded; the name is then all there is to match on, as it is for the
/// display layers.
function sumMatchingProjects(
  projects: Record<string, ProjectDayStats>,
  matches: ProjectFilter,
): { cost: number; calls: number; savingsUSD: number; sessions: number; projects: Record<string, ProjectDayStats>; matched: number } {
  const out = { cost: 0, calls: 0, savingsUSD: 0, sessions: 0, projects: {} as Record<string, ProjectDayStats>, matched: 0 }
  for (const [name, p] of Object.entries(projects)) {
    if (!matches(projectDayIdentity(name, p))) continue
    out.cost += p.cost
    out.calls += p.calls
    out.savingsUSD += p.savingsUSD ?? 0
    out.sessions += p.sessions ?? 0
    out.matched += 1
    Object.defineProperty(out.projects, name, { value: p, enumerable: true, writable: true, configurable: true })
  }
  return out
}

/// Collapse a day to the slice matching the active --project/--exclude filters,
/// the project-level counterpart of sliceDayToProvider. Without this a
/// project-filtered headline counted every historical day WHOLE — excluded
/// projects included — while every detail panel (By Project / By Activity / By
/// Model, all built from the name-filtered live parse) left them out, so the two
/// could not be reconciled.
///
/// `DailyEntry.projects` (cache v15+) carries cost/calls/savingsUSD/sessions per
/// project, so those four are recomputed EXACTLY. The day's tokens, models and
/// categories have no per-project split to slice, so they are dropped here
/// rather than reported as if they belonged to the surviving projects;
/// buildDurablePeriod refills them from the project-filtered live parse, which
/// is exact for every session that still exists.
///
/// A day recorded before v15 has no `projects` at all and nothing can
/// reconstruct one once the sources are gone. Such a day cannot be attributed to
/// any project, so it contributes nothing to a project-filtered total and its
/// cost is surfaced as `unattributedCostUSD` instead of being silently folded in
/// (understating with a stated figure beats overstating with excluded spend).
function sliceDayToProject(day: DailyEntry, matches: ProjectFilter): DailyEntry {
  const zeroDay = (): DailyEntry => ({
    date: day.date, cost: 0, savingsUSD: 0, calls: 0, sessions: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
    ...(day.carried ? { carried: true as const } : {}),
  })
  if (!day.projects) return zeroDay()
  const totals = sumMatchingProjects(day.projects, matches)
  if (totals.matched === 0) return zeroDay()

  // Provider slices carry their own per-project split, so `--provider X` on top
  // of a project filter stays consistent with the day-level slice. A slice
  // adopted from a pre-v15 cache has no split and is dropped for the same
  // reason the day-level one is.
  const providers: Record<string, ProviderDaySlice> = {}
  for (const [name, slice] of Object.entries(day.providers)) {
    if (!slice.projects) continue
    const sliced = sumMatchingProjects(slice.projects, matches)
    if (sliced.matched === 0) continue
    Object.defineProperty(providers, name, {
      value: { cost: sliced.cost, calls: sliced.calls, savingsUSD: sliced.savingsUSD, sessions: sliced.sessions, projects: sliced.projects },
      enumerable: true, writable: true, configurable: true,
    })
  }

  return {
    date: day.date,
    cost: totals.cost,
    savingsUSD: totals.savingsUSD,
    calls: totals.calls,
    sessions: totals.sessions,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {},
    providers,
    projects: totals.projects,
    ...(day.carried ? { carried: true as const } : {}),
  }
}

/// The durable day set behind a period's headline: historical days from the
/// carry-forward cache (up to yesterday, INCLUDING days whose session files have
/// expired) unioned with today parsed live, then narrowed to the requested range
/// and (when given) the heatmap day selection. Identical construction to the
/// menubar's all-provider headline — this IS that construction, extracted.
///
/// `sliceHistorical` narrows the cache-sourced days only. Today's days come from
/// a parse the caller already name-filtered, so re-slicing them would be a no-op
/// at best and could only lose data the filter meant to keep.
/** Replace a historical provider only when the full live and duplicate evidence explains it. */
export function reconcileDuplicateDaySlices(cacheDays: DailyEntry[], liveDays: DailyEntry[], duplicateDays: DailyEntry[]): DailyEntry[] {
  const liveByDate = new Map(liveDays.map(day => [day.date, day]))
  const duplicateByDate = new Map(duplicateDays.map(day => [day.date, day]))
  const fields = ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
  return cacheDays.map(day => {
    const live = liveByDate.get(day.date), duplicate = duplicateByDate.get(day.date)
    if (!live || !duplicate) return day
    let result = day
    for (const [provider, repeated] of Object.entries(duplicate.providers)) {
      const saved = result.providers[provider], fresh = live.providers[provider]
      if (!saved || !fresh || !day.byAccount || !live.byAccount || !duplicate.byAccount) continue
      // Opaque accounts can stay untouched only when explicit provider slices
      // fully explain the provider total in each of the three source days.
      if (![day, live, duplicate].every(d => fields.every(field => {
        const total = d.providers[provider]?.[field]
        const parts = Object.values(d.byAccount!).flatMap(account => account.providers?.[provider] ? [account.providers[provider]![field]] : [])
        return typeof total === 'number' && Number.isFinite(total) && parts.every(part => typeof part === 'number' && Number.isFinite(part))
          && Math.abs(total - parts.reduce<number>((sum, part) => sum + (part as number), 0)) <= (field === 'cost' ? 1e-8 : 0)
      }))) continue
      if (!fields.every(field => {
        const a = saved[field], b = fresh[field], c = repeated[field]
        return typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b) && typeof c === 'number' && Number.isFinite(c)
          && Math.abs(a - b - c) <= (field === 'cost' ? 1e-8 : 0)
      })) continue
      // Every account must independently reconcile; otherwise a duplicate with a
      // different attribution could silently move usage between account filters.
      const ids = new Set([...Object.keys(day.byAccount), ...Object.keys(live.byAccount), ...Object.keys(duplicate.byAccount)])
      if (![...ids].every(id => fields.every(field => {
        const value = (entry: DailyEntry) => {
          const slice = entry.byAccount?.[id]?.providers?.[provider]
          return slice ? slice[field] : 0
        }
        const a = value(day), b = value(live), c = value(duplicate)
        return typeof a === 'number' && Number.isFinite(a) && typeof b === 'number' && Number.isFinite(b) && typeof c === 'number' && Number.isFinite(c) && Math.abs(a - b - c) <= (field === 'cost' ? 1e-8 : 0)
      }))) continue
      result = replaceDayProvider(result, live, provider)
    }
    return result
  })
}

// A sealed day may predate the price of a new model. Only replace a
// provider when the same calls and token counts match down to the model.
// Codex writes with no distinct rate return to plain input. That transfer
// must conserve every prompt token. No existing charge is re-rated.
function reconcileMissingPrices(days: DailyEntry[], liveDays: DailyEntry[]): DailyEntry[] {
  const fresh = new Map(liveDays.map(day => [day.date, day]))
  const sameUsage = (a: ProviderDaySlice, b: ProviderDaySlice, provider: string) => {
    if (!(['calls', 'outputTokens', 'cacheReadTokens'] as const).every(k => Number.isFinite(a[k]) && a[k] === b[k])) return false
    if (a.inputTokens == null || b.inputTokens == null || a.cacheWriteTokens == null || b.cacheWriteTokens == null) return false
    if (a.inputTokens === b.inputTokens && a.cacheWriteTokens === b.cacheWriteTokens) return true
    return provider === 'codex' && b.cost > a.cost && a.cacheWriteTokens > b.cacheWriteTokens
      && b.inputTokens - a.inputTokens === a.cacheWriteTokens - b.cacheWriteTokens
  }
  return days.map(day => {
    const live = fresh.get(day.date)
    if (!live) return day
    let next = day
    for (const [provider, incoming] of Object.entries(live.providers)) {
      const saved = day.providers[provider]
      if (!saved?.models || !incoming.models) continue
      if (!sameUsage(saved, incoming, provider)) {
        // Recover only fully evidenced zero-cost models on an incomplete day.
        // Never replace the surviving ledger with a smaller session export.
        if (provider !== 'antigravity' || saved.calls <= incoming.calls) continue
        for (const [key, model] of Object.entries(incoming.models)) {
          const old = ownValue(saved.models, key)
          const split = priceSplit(model)
          if (!old || old.cost !== 0 || !(model.cost > 0) || !sameUsage(old, model, provider) || !split || !ownValue(day.models, key)) continue
          if (next === day) next = structuredClone(day)
          const targets: DayStatsSlice[] = [next, next.providers[provider]!]
          for (const account of Object.values(next.byAccount ?? {})) {
            const tool = account.providers?.[provider]
            const part = tool?.models && ownValue(tool.models, key)
            if (tool && part && !part.cost && sameUsage(old, part, provider)) targets.push(account, tool)
          }
          for (const target of targets) {
            target.cost += model.cost
            const bucket = target.models && ownValue(target.models, key)
            if (bucket) bucket.cost += model.cost
            for (const [name, cost] of split.projects) {
              const project = target.projects && ownValue(target.projects, name)
              if (project) project.cost += cost
            }
            for (const [name, cost] of split.categories) {
              const category = target.categories && ownValue(target.categories, name)
              if (category) category.cost += cost
            }
          }
        }
        continue
      }
      if (Math.abs(incoming.cost - saved.cost) <= 1e-10) continue
      const models = Object.entries(incoming.models)
      if (models.length !== Object.keys(saved.models).length) continue
      let delta = 0
      const explained = models.every(([key, model]) => {
        const old = ownValue(saved.models!, key)
        if (!old || !sameUsage(old, model, provider)) return false
        const diff = model.cost - old.cost
        if (Math.abs(diff) <= 1e-10) return true
        if (diff < 0) {
          if (provider !== 'opencode' || !model.freeEstimateUSD || Math.abs(diff + model.freeEstimateUSD) > 1e-8) return false
        } else if (old.cost !== 0 && Math.abs(diff - (model.recoveredCostUSD ?? 0)) > 1e-8) return false
        delta += diff
        return true
      })
      if (explained && Math.abs(delta) > 1e-10 && Math.abs(incoming.cost - saved.cost - delta) <= 1e-8) {
        next = replaceDayProvider(next, live, provider)
      }
    }
    return next
  })
}

function unionDaysForPeriod(
  cache: DailyCache,
  todayAllDays: DailyEntry[],
  periodInfo: PeriodInfo,
  daysSelection: Set<string> | null,
  sliceHistorical?: (day: DailyEntry) => DailyEntry,
  /// Historical days from the parse this period already ran. They are evidence
  /// about the same dates the cache is answering for, so where one explains
  /// more of a day than the other, that one is used (#1217).
  liveHistoricalDays: DailyEntry[] = [],
): DailyEntry[] {
  const now = new Date()
  const yesterdayStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  const historicalRangeEndStr = rangeEndStr < yesterdayStr ? rangeEndStr : yesterdayStr
  const cacheDays = rangeStartStr <= historicalRangeEndStr
    ? getDaysInRange(cache, rangeStartStr, historicalRangeEndStr)
    : []
  // Apply the day selection BEFORE slicing so a day the heatmap filtered out
  // never reaches the slicer (which tallies what it could not attribute).
  const selectedCacheDays = daysSelection ? cacheDays.filter(d => daysSelection.has(d.date)) : cacheDays
  const historicalDays = sliceHistorical ? selectedCacheDays.map(d => sliceHistorical(d)) : selectedCacheDays
  // A cached day is derived once and then frozen behind the watermark, so a
  // derivation that missed sources stays the answer forever — the Overview
  // headline reading below the live panels beneath it (#1217). This run already
  // parsed these dates. Reconcile the two per (date, provider), keeping
  // whichever explains MORE calls: a cached day whose transcripts have expired
  // still wins (nothing live can outbid it), and an under-read cached row stops
  // suppressing evidence that is sitting on disk. Only dates the cache already
  // holds are reconciled, and a past date the cache has no row for at all is
  // filled from the live day, as the provider-scoped overlay does: otherwise
  // one provider could total more than all providers. The cache day's own
  // `carried` flag is the only provenance there is: re-flagging here would mark
  // every date the live parse agrees on (the common case) as preserved from
  // expired logs.
  // Only days a live slice could actually win are handed to the merge. On a
  // healthy cache that is none, so the lifetime period skips cloning every day
  // it holds — and a date the cache already explains is passed through as the
  // cache wrote it rather than rebuilt from a live day it would have to
  // reconstruct back to the same numbers.
  const cachedByDate = new Map(historicalDays.map(d => [d.date, d]))
  const liveForCachedDates = liveHistoricalDays.filter(d => {
    if (daysSelection && !daysSelection.has(d.date)) return false
    if (d.date < rangeStartStr || d.date > historicalRangeEndStr) return false
    const cached = cachedByDate.get(d.date)
    if (cached == null) return true
    return Object.entries(d.providers).some(
      ([provider, slice]) => slice.calls > (Object.hasOwn(cached.providers, provider) ? cached.providers[provider].calls : 0),
    )
  })
  const reconciledDays = liveForCachedDates.length > 0
    ? mergeDayEntries(liveForCachedDates, historicalDays, false, undefined, 'prefer-richer')
    : historicalDays
  const todayInRange = todayAllDays.filter(d => d.date >= rangeStartStr && d.date <= rangeEndStr)
  const unfiltered = [...reconciledDays, ...todayInRange].sort((a, b) => a.date.localeCompare(b.date))
  return daysSelection ? unfiltered.filter(d => daysSelection.has(d.date)) : unfiltered
}

export type IndexedDurableOverview = {
  cost: number
  savingsUSD: number
  calls: number
  sessions: number
  sessionCountBasis?: SessionCountBasis
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  carriedCostUSD: number
  excludedGateway: ExcludedGatewayTotals
}

/**
 * Project a dashboard headline from one normalized lifetime index. Existing
 * durable cache days remain authoritative (so expired transcripts do not
 * disappear); normalized days fill only dates the durable cache does not yet
 * contain, which is the cold first-index case. A provider-scoped index
 * overlays its days the way buildDurablePeriod does. Today always comes from
 * the live normalized index. No parser is called here.
 */
export function buildDurableOverviewFromNormalizedIndex(
  periodInfo: PeriodInfo,
  normalizedProjects: ProjectSummary[],
  cache: DailyCache,
  opts: AggregateOpts = {},
): IndexedDurableOverview {
  const pf = opts.provider ?? 'all'
  const hasProjectFilter = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
  const matchesFilter = makeProjectFilter(opts.project, opts.exclude)
  const filteredProjects = filterProjectsByName(normalizedProjects, opts.project ?? [], opts.exclude ?? [])
  // Detail/enrichment population only: same exclusion as the headline below,
  // while `normalizedDays` keeps the whole corpus so the day entries (and the
  // durable cache they fill) still carry the gateway slice.
  const scanProjects = excludeAggregateOnlyProjects(filterProjectsByDateRange(filteredProjects, periodInfo.range), pf)
  const now = new Date()
  const todayStr = toDateString(now)
  const normalizedDays = aggregateProjectsIntoDays(filteredProjects)
  const todayDays = normalizedDays
    .filter(day => day.date === todayStr)
  const historicalSlice = hasProjectFilter
    ? (day: DailyEntry): DailyEntry => sliceDayToProject(day, matchesFilter)
    : undefined
  // The union fills a historical date the durable cache has no row for from
  // this same normalized index; existing rows stay authoritative so expired
  // history is preserved.
  const allDays = unionDaysForPeriod(
    cache,
    todayDays,
    periodInfo,
    null,
    historicalSlice,
    normalizedDays.filter(day => day.date !== todayStr),
  )
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  // The shared cache can be complete yet predate this provider's sources, so a
  // provider-scoped index applies the same overlay as buildDurablePeriod: the
  // headline then matches report and the first paint after every refresh.
  const days = excludeGatewayFromDays(pf === 'all'
    ? allDays
    : overlayProviderDaySlices(allDays, normalizedDays.filter(day => day.date >= rangeStartStr && day.date <= rangeEndStr), pf), pf)
  const data = buildPeriodDataFromDays(days, periodInfo.label)

  // Fields whose durable day rows cannot project under a project filter come
  // from the same normalized period slice that feeds the visible detail panels.
  const scan = buildPeriodData(periodInfo.label, scanProjects)
  // Today is always sourced from the normalized index, with session IDs.
  const sessionCount = uniquePeriodSessionCount(scanProjects, days.filter(day => day.date !== todayStr))
  data.sessions = sessionCount.sessions
  data.sessionCountBasis = sessionCount.basis
  if (hasProjectFilter) {
    data.inputTokens = scan.inputTokens
    data.outputTokens = scan.outputTokens
    data.cacheReadTokens = scan.cacheReadTokens
    data.cacheWriteTokens = scan.cacheWriteTokens
  }

  return {
    cost: data.cost,
    savingsUSD: data.savingsUSD,
    calls: data.calls,
    sessions: data.sessions,
    sessionCountBasis: data.sessionCountBasis,
    inputTokens: data.inputTokens,
    outputTokens: data.outputTokens,
    cacheReadTokens: data.cacheReadTokens,
    cacheWriteTokens: data.cacheWriteTokens,
    carriedCostUSD: days.reduce((sum, day) => sum + (day.carried ? day.cost : 0), 0),
    excludedGateway: excludedGatewayTotals(days, pf),
  }
}

/// The single durable-totals builder every CLI/TUI surface and the menubar share.
/// Headline totals (cost/calls/sessions/tokens/models/categories/savings) come
/// from the carry-forward daily cache unioned with today's live parse and sliced
/// to the requested provider, so a period that includes days whose session files
/// have expired still counts them — the invariant the menubar already relies on.
/// Detail-only fields that day entries can't carry (estimatedCost, unpriced
/// models, workflow intelligence, per-session drill-down) are enriched from a
/// fresh parse of the surviving sessions.
export type DurablePeriod = {
  accountUsage?: AccountUsage[]
  accountChoices?: AccountChoice[]
  /// Durable headline totals for the period.
  data: PeriodData
  /// The exact provider-sliced, day-filtered day set behind `data`. Daily rows
  /// rendered by report/overview come from here so they reconcile to `data`.
  days: DailyEntry[]
  /// Every project identity this period could have matched, filter not applied:
  /// the live parse plus the carried days, whose sources are long gone. The
  /// command layer resolves --project/--exclude against it, once, after the last
  /// period it builds. Reporting from here instead judged `status` on its narrow
  /// `today` pass and contradicted its own monthly total.
  knownProjects: ProjectFilterTarget[]
  /// Sum of `cost` on `carried` days included in the period (footnote source).
  carriedCostUSD: number
  /// Cost the active --project/--exclude filter had to set aside: cached days
  /// recorded before per-project day stats existed (v15) carry no project split,
  /// so they cannot be attributed to the filtered projects. Always 0 when no
  /// project filter is active. Reported so a filtered total that is short of the
  /// unfiltered one says so instead of just looking wrong.
  unattributedCostUSD: number
  /// What `data` deliberately does NOT count (see `excludeProviderFromDay`).
  /// All zero under `--provider vercel-gateway` or with
  /// `includeGatewayInTotals` on, so a surface renders the labelled row
  /// whenever `costUSD` is non-zero.
  excludedGateway: ExcludedGatewayTotals
  /// Days whose accounting may contain sessions without live identities.
  /// Today is entirely live; historical reconciliations remain conservative.
  sessionCountCacheDays: DailyEntry[]
  /// Fresh per-period parse (provider + name filtered) for detail views that
  /// still need surviving session files.
  liveProjects: ProjectSummary[]
  /** False when unresolved local Claude days were removed from the live scan. */
  scanMatchesUnfiltered: boolean
  /// Shared durable cache. All-provider requests hydrate it; provider-scoped
  /// requests load it without triggering unrelated provider scans.
  cache: DailyCache
  /// Today-only, name-filtered slice for the active provider scope.
  todayAllDays: DailyEntry[]
  /// The scan range the live parse covered (today-only when the period is today).
  scanRange: DateRange
  /// Cost and calls for every headline window this call's live scan covered,
  /// from its own cache and today set. Switching period in a client must not mix
  /// two aggregations taken minutes apart, so the windows it can show come from
  /// one generation. Present only on the unscoped all-provider path with no
  /// project filter or day selection; a scoped path must not scan what it does
  /// not display.
  periodTotals?: PeriodTotals
}

export const HEADLINE_PERIODS = ['today', 'week', '30days', 'month', 'all', 'lifetime'] as const
export type HeadlinePeriod = typeof HEADLINE_PERIODS[number]
export type PeriodTotals = Partial<Record<HeadlinePeriod, { cost: number; calls: number; inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }>>

function mergeModelMaps(
  a: Record<string, ModelDayStats> | undefined,
  b: Record<string, ModelDayStats> | undefined,
): Record<string, ModelDayStats> {
  const out: Record<string, ModelDayStats> = {}
  for (const src of [a, b]) {
    if (!src) continue
    for (const [m, stats] of Object.entries(src)) {
      const prev = Object.hasOwn(out, m) ? out[m] : undefined
      out[m] = prev
        ? {
            cost: prev.cost + stats.cost,
            calls: prev.calls + stats.calls,
            inputTokens: prev.inputTokens + stats.inputTokens,
            outputTokens: prev.outputTokens + stats.outputTokens,
            cacheReadTokens: prev.cacheReadTokens + stats.cacheReadTokens,
            cacheWriteTokens: prev.cacheWriteTokens + stats.cacheWriteTokens,
            savingsUSD: (prev.savingsUSD ?? 0) + (stats.savingsUSD ?? 0),
          }
        : { ...stats }
    }
  }
  return out
}

function mergeCategoryMaps(
  a: Record<string, CategoryDayStats> | undefined,
  b: Record<string, CategoryDayStats> | undefined,
): Record<string, CategoryDayStats> {
  const out: Record<string, CategoryDayStats> = {}
  for (const src of [a, b]) {
    if (!src) continue
    for (const [c, stats] of Object.entries(src)) {
      const prev = Object.hasOwn(out, c) ? out[c] : undefined
      out[c] = prev
        ? {
            cost: prev.cost + stats.cost,
            turns: prev.turns + stats.turns,
            editTurns: prev.editTurns + stats.editTurns,
            oneShotTurns: prev.oneShotTurns + stats.oneShotTurns,
            savingsUSD: (prev.savingsUSD ?? 0) + (stats.savingsUSD ?? 0),
          }
        : { ...stats }
    }
  }
  return out
}

function mergeProjectMaps(
  a: Record<string, ProjectDayStats> | undefined,
  b: Record<string, ProjectDayStats> | undefined,
): Record<string, ProjectDayStats> | undefined {
  if (!a && !b) return undefined
  const out: Record<string, ProjectDayStats> = {}
  for (const src of [a, b]) {
    if (!src) continue
    for (const [key, stats] of Object.entries(src)) {
      const prev = Object.hasOwn(out, key) ? out[key] : undefined
      const next: ProjectDayStats = prev
        ? {
            cost: prev.cost + stats.cost,
            calls: prev.calls + stats.calls,
            savingsUSD: (prev.savingsUSD ?? 0) + (stats.savingsUSD ?? 0),
            sessions: (prev.sessions ?? 0) + (stats.sessions ?? 0),
            ...(prev.path || stats.path ? { path: prev.path ?? stats.path } : {}),
            ...(prev.originKey || stats.originKey ? { originKey: prev.originKey ?? stats.originKey } : {}),
          }
        : { ...stats }
      Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true })
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function mergeDayStatsSlice(a: DayStatsSlice | undefined, b: DayStatsSlice, includeProviders = false): DayStatsSlice {
  if (!a) {
    const clone: DayStatsSlice = {
      ...b,
      ...(b.models ? { models: mergeModelMaps(undefined, b.models) } : {}),
      ...(b.categories ? { categories: mergeCategoryMaps(undefined, b.categories) } : {}),
      ...(b.projects ? { projects: mergeProjectMaps(undefined, b.projects) } : {}),
      ...(includeProviders && b.providers ? { providers: mergeSliceRecord(undefined, b.providers, false) } : {}),
    }
    return clone
  }
  const models = a.models || b.models ? mergeModelMaps(a.models, b.models) : undefined
  const categories = a.categories || b.categories ? mergeCategoryMaps(a.categories, b.categories) : undefined
  const projects = mergeProjectMaps(a.projects, b.projects)
  const providers = includeProviders && (a.providers || b.providers)
    ? mergeSliceRecord(a.providers, b.providers, false)
    : undefined
  return {
    cost: a.cost + b.cost,
    calls: a.calls + b.calls,
    savingsUSD: (a.savingsUSD ?? 0) + (b.savingsUSD ?? 0),
    ...(a.sessions !== undefined || b.sessions !== undefined ? { sessions: (a.sessions ?? 0) + (b.sessions ?? 0) } : {}),
    ...(a.inputTokens !== undefined || b.inputTokens !== undefined ? { inputTokens: (a.inputTokens ?? 0) + (b.inputTokens ?? 0) } : {}),
    ...(a.outputTokens !== undefined || b.outputTokens !== undefined ? { outputTokens: (a.outputTokens ?? 0) + (b.outputTokens ?? 0) } : {}),
    ...(a.cacheReadTokens !== undefined || b.cacheReadTokens !== undefined ? { cacheReadTokens: (a.cacheReadTokens ?? 0) + (b.cacheReadTokens ?? 0) } : {}),
    ...(a.cacheWriteTokens !== undefined || b.cacheWriteTokens !== undefined ? { cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0) } : {}),
    ...(a.editTurns !== undefined || b.editTurns !== undefined ? { editTurns: (a.editTurns ?? 0) + (b.editTurns ?? 0) } : {}),
    ...(a.oneShotTurns !== undefined || b.oneShotTurns !== undefined ? { oneShotTurns: (a.oneShotTurns ?? 0) + (b.oneShotTurns ?? 0) } : {}),
    ...(models && Object.keys(models).length > 0 ? { models } : {}),
    ...(categories && Object.keys(categories).length > 0 ? { categories } : {}),
    ...(projects ? { projects } : {}),
    ...(providers && Object.keys(providers).length > 0 ? { providers } : {}),
  }
}

function mergeSliceRecord(
  a: Record<string, DayStatsSlice> | undefined,
  b: Record<string, DayStatsSlice> | undefined,
  includeProviders = false,
): Record<string, DayStatsSlice> {
  const out: Record<string, DayStatsSlice> = {}
  for (const src of [a, b]) {
    if (!src) continue
    for (const [key, slice] of Object.entries(src)) {
      const prev = Object.hasOwn(out, key) ? out[key] : undefined
      const merged = mergeDayStatsSlice(prev, slice, includeProviders)
      Object.defineProperty(out, key, { value: merged, enumerable: true, writable: true, configurable: true })
    }
  }
  return out
}

function sumDailyEntries(a: DailyEntry, b: DailyEntry): DailyEntry {
  const providers = mergeSliceRecord(a.providers, b.providers, false)
  const models = mergeModelMaps(a.models, b.models)
  const categories = mergeCategoryMaps(a.categories, b.categories)
  const projects = mergeProjectMaps(a.projects, b.projects)
  const byAccount = a.byAccount || b.byAccount ? mergeSliceRecord(a.byAccount, b.byAccount, true) : undefined
  return {
    date: a.date,
    cost: a.cost + b.cost,
    savingsUSD: (a.savingsUSD ?? 0) + (b.savingsUSD ?? 0),
    calls: a.calls + b.calls,
    sessions: a.sessions + b.sessions,
    editTurns: (a.editTurns ?? 0) + (b.editTurns ?? 0),
    oneShotTurns: (a.oneShotTurns ?? 0) + (b.oneShotTurns ?? 0),
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    providers,
    models,
    categories,
    ...(projects ? { projects } : {}),
    ...(byAccount ? { byAccount } : {}),
  }
}

// A complete provider/day reconstruction may improve unknown attribution, but
// never erase a named account already established by the durable day.
function reconcileKnownAccountEvidence(days: DailyEntry[], fresh: DailyEntry[], provider: string): DailyEntry[] {
  const incoming = new Map(fresh.map(day => [day.date, day]))
  const projected = reconcileProviderAccountDays(days, fresh, provider)
  return projected.map((day, index) => {
    const baseline = days[index]!
    const current = incoming.get(day.date)
    if (day === baseline) {
      const oldSlice = baseline.providers[provider], newSlice = current?.providers[provider]
      const oldAccounts = baseline.byAccount, newAccounts = current?.byAccount
      if (!oldSlice || !newSlice || !oldAccounts || !newAccounts || !oldAccounts.unattributed?.providers?.[provider]) return baseline
      if (Object.values(oldAccounts).some(slice => !slice.providers) || Object.values(newAccounts).some(slice => !slice.providers)) return baseline
      const named = Object.entries(newAccounts).filter(([id, slice]) => id !== 'unattributed' && (slice.providers?.[provider]?.calls ?? 0) > 0)
      if (named.length !== 1 || (newAccounts.unattributed?.providers?.[provider]?.calls ?? 0) > 0) return baseline
      const id = named[0]![0]
      if (Object.entries(oldAccounts).some(([key, slice]) => key !== 'unattributed' && key !== id && (slice.providers?.[provider]?.calls ?? 0) > 0)) return baseline
      for (const field of ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const) {
        const old = oldSlice[field], next = newSlice[field]
        if (typeof old !== 'number' || !Number.isFinite(old) || typeof next !== 'number' || !Number.isFinite(next)) return baseline
        const tolerance = field === 'cost' ? 1e-8 : 0
        const parts = [...Object.values(oldAccounts), ...Object.values(newAccounts)].map(slice => slice.providers?.[provider]).filter(slice => slice != null)
        if (parts.some(slice => typeof slice[field] !== 'number' || !Number.isFinite(slice[field]))) return baseline
        const oldSum = Object.values(oldAccounts).reduce((sum, slice) => sum + (slice.providers?.[provider]?.[field] ?? 0), 0)
        const newSum = Object.values(newAccounts).reduce((sum, slice) => sum + (slice.providers?.[provider]?.[field] ?? 0), 0)
        if (Math.abs(old - next) > tolerance || Math.abs(old - oldSum) > tolerance || Math.abs(next - newSum) > tolerance) return baseline
      }
      return assignUnattributedDayProvider(baseline, provider, id)
    }
    const preservesKnown = Object.entries(baseline.byAccount ?? {}).every(([id, slice]) => {
      if (id === 'unattributed' || !slice.providers?.[provider]) return true
      const old = slice.providers[provider]!, next = current?.byAccount?.[id]?.providers?.[provider]
      return !!next && (['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const)
        .every(field => (next[field] ?? 0) + (field === 'cost' ? 1e-8 : 0) >= (old[field] ?? 0))
    })
    return preservesKnown ? day : baseline
  })
}

function accountDaySelector(resolvedAccountIds: Set<string>, wantedLower: Set<string>, groupTools = false) {
  return (day: DailyEntry): DailyEntry[] => {
    // A legacy whole-day row has no evidence from which to infer a named
    // account. Preserve it only under the explicit unattributed selection.
    if (!day.byAccount) return wantedLower.has(ACCOUNT_UNATTRIBUTED.toLowerCase()) ? [day] : []
    let combined: DayStatsSlice | undefined
    const matchedByAccount: Record<string, DayStatsSlice> = {}
    for (const [accId, slice] of Object.entries(day.byAccount)) {
      if (!resolvedAccountIds.has(accId) && !wantedLower.has(accId.toLowerCase()) &&
          !(groupTools && resolvedAccountIds.has(billingId(accId)))) continue
      combined = mergeDayStatsSlice(combined, slice, true)
      Object.defineProperty(matchedByAccount, accId, { value: slice, enumerable: true, writable: true, configurable: true })
    }
    if (!combined) return []
    return [{
      ...day,
      cost: combined.cost,
      calls: combined.calls,
      sessions: combined.sessions ?? 0,
      inputTokens: combined.inputTokens ?? 0,
      outputTokens: combined.outputTokens ?? 0,
      cacheReadTokens: combined.cacheReadTokens ?? 0,
      cacheWriteTokens: combined.cacheWriteTokens ?? 0,
      savingsUSD: combined.savingsUSD ?? 0,
      editTurns: combined.editTurns ?? 0,
      oneShotTurns: combined.oneShotTurns ?? 0,
      models: combined.models ?? {},
      categories: combined.categories ?? {},
      providers: combined.providers ?? {},
      ...(combined.projects ? { projects: combined.projects } : { projects: undefined }),
      byAccount: matchedByAccount,
    }]
  }
}

async function mergeMirroredDailyCache(
  localCache: DailyCache,
  opts: AggregateOpts,
  rangeStartStr: string,
  rangeEndStr: string,
  singlePolicy?: SingleAccountPolicy,
  unresolvedHermesDays?: Set<string>,
  unresolvedAccounts?: Set<string>,
  unresolvedAccountSlices?: DailyEntry[],
  coveredSessions?: Array<{ device: string; date: string; provider: string; account: string; session: SessionSummary }>,
): Promise<DailyCache & { harnessAccounts?: AccountRef[] }> {
  const normalizedDevices = opts.devices?.map(d => d.trim()).filter(Boolean)
  const normalizedAccounts = opts.accounts?.map(a => a.trim()).filter(Boolean)
  const hasDeviceFilter = Boolean(normalizedDevices && normalizedDevices.length > 0 && !(normalizedDevices.length === 1 && normalizedDevices[0] === 'local'))
  const hasAccountFilter = Boolean(normalizedAccounts && normalizedAccounts.length > 0 && !normalizedAccounts.some(a => a.toLowerCase() === 'all'))
  const accountConfig = await readConfig().catch(() => ({} as CodeburnConfig))
  const links = reportBillingLinks(accountConfig)
  const reconcileHermes = hasHermesBillingMappings(accountConfig) && (hasAccountFilter || opts.provider === 'hermes' || accountConfig.harnessAccountFallback === true)
  const catalog = (days: DailyEntry[]): AccountRef[] => {
    const accounts = new Map<string, AccountRef>()
    if (accountConfig.harnessAccountFallback === true) for (const day of days) for (const id of Object.keys(day.byAccount ?? {})) {
      const account = id.startsWith('harness:') ? harnessAccount(id.slice('harness:'.length)) : undefined
      if (account) accounts.set(account.id, account)
    }
    return [...accounts.values()]
  }
  if (!hasDeviceFilter && !hasAccountFilter && !opts.mirrorStore) {
    return { ...localCache, harnessAccounts: catalog(localCache.days) }
  }

  const devices = normalizedDevices && normalizedDevices.length > 0 ? normalizedDevices : ['local']
  const wantsAll = devices.some(d => d.toLowerCase() === 'all')
  const localId = opts.localDevice?.id
  const localName = opts.localDevice?.name
  const wantsLocal = wantsAll || devices.includes('local') || (localId ? devices.includes(localId) : false) || (localName ? devices.includes(localName) : false)
  const wantsRemote = wantsAll || devices.some(d => d !== 'local' && d !== localId && d !== localName)

  const byDate = new Map<string, DailyEntry>()
  const store = (wantsRemote || hasAccountFilter) ? (opts.mirrorStore ?? new MirrorStore()) : null
  const meta = store ? await store.readDevicesMeta().catch(() => ({ version: 1 as const, updatedAt: '', devices: {} as Record<string, { name?: string; accounts?: AccountRef[] }> })) : null
  const remoteData: Array<{ id: string; days: DailyEntry[] }> = []
  if (wantsRemote && store && meta) {
    const allIds = await store.listDeviceIds()
    const targetIds = allIds.filter(id => {
      if (wantsLocal && localId && id === localId) return false
      if (wantsAll) return true
      const name = meta.devices[id]?.name
      return devices.includes(id) || (name ? devices.includes(name) : false)
    })
    for (const id of targetIds) {
      let rawRemoteDays = await store.readDailyEntries(id, rangeStartStr, rangeEndStr)
      // Sessions can arrive ahead of the device's next closed daily shard.
      // Fill the uncovered tail only, never overwrite an existing daily row.
      if (links && (links.groupBy === 'model' || links.deviceIds.includes(id))) {
        const until = new Date(rangeEndStr + 'T23:59:59.999')
        const now = new Date()
        const stop = new Date(Math.min(until.getTime(), new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() - 1))
        const last = rawRemoteDays.at(-1)
        const from = last ? new Date(last.date + 'T00:00:00') : new Date(rangeStartStr + 'T00:00:00')
        if (last) from.setDate(from.getDate() + 1)
        if (from <= stop) {
          const tail = await parseAllSessions({ start: from, end: stop }, opts.provider ?? 'all', {
            devices: [id], mirrorStore: store, localDevice: opts.localDevice, projectHarnessAccounts: true, includeAggregateOnly: true,
          })
          const extra = aggregateProjectsIntoDays(tail).filter(d => d.date >= toDateString(from) && d.date <= toDateString(stop))
          rawRemoteDays = [...rawRemoteDays, ...extra]
        }
      }
      remoteData.push({ id, days: singlePolicy ? singlePolicy.projectDays(rawRemoteDays, id) : rawRemoteDays })
    }
  }

  const hasUnknown = (day: DailyEntry) => !!day.providers.hermes && (!day.byAccount || !!day.byAccount.unattributed?.providers?.hermes)
  const needsHermes = reconcileHermes && ((unresolvedHermesDays?.size ?? 0) > 0 || remoteData.some(item => item.days.some(hasUnknown)))
  let localDays = localCache.days
  if (needsHermes) {
    const start = new Date(`${rangeStartStr}T00:00:00`), end = new Date(`${rangeEndStr}T23:59:59.999`)
    if (wantsLocal && localId) {
      const raw = await parseAllSessions({ start, end }, 'hermes', { includeAggregateOnly: true })
      const attributed = await applyAccounts(raw, { deviceId: localId, config: accountConfig, observe: false })
      localDays = mergeDayEntries(localDays, aggregateProjectsIntoDays(attributed), false)
    }
    if (store) {
      for (const item of remoteData) {
        const { id } = item
        const sessions = await store.readSessions([id], { start, end }, undefined, 'hermes')
        const hermesSessions = sessions.filter(session => inferSessionProvider(session) === 'hermes')
        const projects: ProjectSummary[] = [{ project: 'mirror', projectPath: '', sessions: hermesSessions,
          totalCostUSD: hermesSessions.reduce((n, s) => n + s.totalCostUSD, 0),
          totalSavingsUSD: hermesSessions.reduce((n, s) => n + s.totalSavingsUSD, 0),
          totalApiCalls: hermesSessions.reduce((n, s) => n + s.apiCalls, 0),
          totalProxiedCostUSD: 0,
        }]
        const attributed = await applyAccounts(projects, { deviceId: id, config: accountConfig, observe: false })
        const fresh = aggregateProjectsIntoDays(attributed)
        const projected = reconcileProviderAccountDays(item.days, fresh, 'hermes', !!links)
        for (let i = 0; i < item.days.length; i++) {
          const day = item.days[i]!
          if (projected[i] === day && hasUnknown(day)) unresolvedHermesDays?.add(day.date)
        }
        // Fill missing device/day provider slices before any date-level block,
        // so an opaque day on one device cannot hide another device's calls.
        item.days = mergeDayEntries(projected, fresh, false)
      }
    }
  }
  // Read only devices and dates with an unknown provider slice. The mirror
  // index bounds these reads; if source coverage is incomplete the durable
  // attribution remains authoritative and no stored rows are changed.
  if (hasAccountFilter && store) for (const item of remoteData) {
    const candidates = item.days.filter(day => Object.entries(day.byAccount?.unattributed?.providers ?? {})
      .some(([provider, slice]) => provider === 'codex' && !!slice && !!day.providers[provider] && (opts.provider == null || opts.provider === 'all' || opts.provider === provider)))
    if (!candidates.length) continue
    const dates = candidates.map(day => day.date).sort()
    const start = new Date(`${dates[0]}T00:00:00`), end = new Date(`${dates[dates.length - 1]}T23:59:59.999`)
    const sessions = await store.readSessions([item.id], { start, end }).catch(() => [])
    const sessionDays = new Map<SessionSummary, DailyEntry[]>()
    const projects: ProjectSummary[] = [{ project: 'mirror', projectPath: '', sessions,
      totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 }]
    const attributed = await applyAccounts(projects, { deviceId: item.id, config: accountConfig, observe: false })
    const fresh = aggregateProjectsIntoDays(attributed)
    const providers = new Set(candidates.flatMap(day => Object.keys(day.byAccount?.unattributed?.providers ?? {}).filter(provider => provider === 'codex')))
    for (const provider of providers) {
      const before = item.days
      item.days = reconcileKnownAccountEvidence(before, fresh, provider)
      for (let i = 0; i < before.length; i++) {
        const day = before[i]!
        if (day.byAccount?.unattributed?.providers?.[provider] && item.days[i] === day) {
          unresolvedAccounts?.add(JSON.stringify([item.id, day.date, provider]))
          // Confirm the surviving same-account set fits within the durable
          // named slice before treating any session in it as already counted.
          const groups = new Map<string, { sessions: SessionSummary[]; totals: number[]; valid: boolean }>()
          const fields = ['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const
          for (const session of sessions) {
            if (inferSessionProvider(session) !== provider || !session.account?.id || session.account.id === 'unattributed'
              || !day.byAccount?.[session.account.id]?.providers?.[provider]) continue
            const first = new Date(session.firstTimestamp), last = new Date(session.lastTimestamp)
            if (!Number.isFinite(first.getTime()) || !Number.isFinite(last.getTime()) || toDateString(first) > day.date || toDateString(last) < day.date) continue
            let derived = sessionDays.get(session)
            if (!derived) {
              derived = aggregateProjectsIntoDays([{ project: session.project, projectPath: session.workingDirectory || '', sessions: [session], totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 }])
              sessionDays.set(session, derived)
            }
            const one = derived.find(value => value.date === day.date)
            if (!one?.byAccount || Object.keys(one.providers).some(key => key !== provider)) continue
            const accounts = Object.entries(one.byAccount).filter(([, slice]) => !!slice.providers?.[provider])
            if (accounts.length !== 1 || accounts[0]![0] !== session.account.id) continue
            const actual = accounts[0]![1].providers?.[provider]
            if (!actual) continue
            const group = groups.get(session.account.id) ?? { sessions: [], totals: fields.map(() => 0), valid: true }
            group.sessions.push(session)
            fields.forEach((field, index) => {
              const value = actual[field]
              if (typeof value !== 'number' || !Number.isFinite(value)) group.valid = false
              else group.totals[index] = group.totals[index]! + value
            })
            groups.set(session.account.id, group)
          }
          for (const [id, group] of groups) {
            const held = day.byAccount?.[id]?.providers?.[provider]
            if (!held || !group.valid || !fields.every((field, index) => typeof held[field] === 'number' && Number.isFinite(held[field])
              && group.totals[index]! <= held[field]! + (field === 'cost' ? 1e-8 : 0))) continue
            for (const session of group.sessions) coveredSessions?.push({ device: item.id, date: day.date, provider, account: id, session })
          }
        }
      }
    }
  }
  for (const item of remoteData) {
    item.days = applyDailyAccountRulesByDate(item.days, accountConfig.accountBackfillRules ?? [], item.id)
    item.days = linkBillingDays(item.days, item.id, links)
    if (accountConfig.harnessAccountFallback === true) item.days = projectHarnessDays(item.days)
  }
  if (wantsLocal) for (const d of localDays) byDate.set(d.date, d)
  for (const item of remoteData) for (const rd of item.days) {
    const prev = byDate.get(rd.date)
    byDate.set(rd.date, prev ? sumDailyEntries(prev, rd) : rd)
  }

  let mergedDays = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
  const harnessAccounts = catalog(mergedDays)
  if (hasAccountFilter && normalizedAccounts) {
    const wantedExact = new Set(normalizedAccounts)
    const wantedLower = new Set(normalizedAccounts.map(a => a.toLowerCase()))
    const resolvedAccountIds = new Set<string>(normalizedAccounts)
    if (meta) {
      for (const dev of Object.values(meta.devices)) {
        for (const acc of dev.accounts ?? []) {
          if (wantedExact.has(acc.id) || (acc.label && wantedLower.has(acc.label.toLowerCase()))) {
            resolvedAccountIds.add(acc.id)
          }
        }
      }
    }
    const accountLog = await readAccountLog().catch(() => null)
    if (accountLog) {
      for (const entry of accountLog.entries) {
        if (wantedExact.has(entry.accountId) || (entry.label && wantedLower.has(entry.label.toLowerCase()))) {
          resolvedAccountIds.add(entry.accountId)
        }
      }
    }
    for (const id of Object.values(accountConfig.hermesBillingAccounts ?? {})) {
      if (typeof id !== 'string') continue
      const label = accountConfig.accountAliases?.[id] || id.slice(0, 12)
      if (wantedExact.has(id) || wantedLower.has(label.toLowerCase())) resolvedAccountIds.add(id)
    }
    const selectAccountDay = accountDaySelector(resolvedAccountIds, wantedLower)
    mergedDays = mergedDays.flatMap(selectAccountDay)
    if (unresolvedAccountSlices) for (const item of remoteData) for (const day of item.days) {
      const selected = selectAccountDay(day)[0]
      if (!selected) continue
      for (const provider of Object.keys(selected.providers)) {
        if (unresolvedAccounts?.has(JSON.stringify([item.id, day.date, provider])))
          unresolvedAccountSlices.push(sliceDayToProvider(selected, provider))
      }
    }
  }

  return {
    ...localCache,
    days: mergedDays,
    harnessAccounts,
  }
}

// Only the unfiltered desktop overview shares this rolling history. The
// caller validates sources before reuse and publishes it after a complete run.
export type DesktopHistory = {
  // The unredacted sessions response stays inside the CLI and is only ever
  // returned by the ordinary sessions command, never by status.
  reports?: { sessions?: string; models?: string; spend?: string }
  key?: string
  value?: Awaited<ReturnType<typeof prepareHistory>>
  linkedHistory?: { key: string; byProvider: Map<string, { through: string; days: DailyEntry[]; original?: DailyEntry[]; duplicates?: DailyEntry[] }> }
}
export const desktopHistory = new AsyncLocalStorage<DesktopHistory>()

function reconcileLinkedDays(days: DailyEntry[], evidence: DailyEntry[], links: BillingLinks): DailyEntry[] {
  const tools = new Set(links.rules.flatMap(rule => rule.tools))
  const fresh = new Map(evidence.map(day => [day.date, day]))
  return days.map(day => {
    const replacement = fresh.get(day.date)
    if (!replacement) return day
    let result = day
    for (const tool of Object.keys(replacement.providers)) {
      if ((links.groupBy !== 'model' && !tools.has(tool)) || !day.providers[tool]) continue
      const changed = Object.entries(replacement.byAccount ?? {}).some(([id, slice]) => {
        const part = slice.providers?.[tool]
        if (!part) return false
        const old = day.byAccount?.[id]?.providers?.[tool]
        return !old || part.calls !== old.calls || Math.abs(part.cost - old.cost) > 1e-8 ||
          part.inputTokens !== old.inputTokens || part.outputTokens !== old.outputTokens ||
          part.cacheReadTokens !== old.cacheReadTokens || part.cacheWriteTokens !== old.cacheWriteTokens
      })
      if (changed) result = reconcileProviderAccountDays([result], [replacement], tool, true)[0]!
    }
    return result
  })
}

function duplicateDays(sessions: SessionSummary[]): DailyEntry[] {
  return aggregateProjectsIntoDays(sessions.map(session => ({
    project: session.project, projectPath: session.workingDirectory || '', sessions: [session],
    totalCostUSD: session.totalCostUSD, totalSavingsUSD: session.totalSavingsUSD,
    totalApiCalls: session.apiCalls, totalProxiedCostUSD: 0,
  })))
}

// The heatmap and period previews also show dates before the active tab.
// Reconcile only sources that affect their totals, plus tools contributing to
// an account selection. Keep verified daily slices inside serve's validated
// source window, never a second persistent version of the user's history.
async function precedingLinkedDays(
  baseline: DailyEntry[], start: string, through: string, links: BillingLinks, opts: AggregateOpts,
  selection: Set<string> | undefined, slot: DesktopHistory | undefined, key: string | undefined,
): Promise<DailyEntry[]> {
  const pf = opts.provider ?? 'all'
  const multiple = opts.devices?.includes('all') || (opts.devices?.length ?? 0) > 1
  const tools = new Set<string>()
  // Cross-device Claude copies can share an identity. OpenCode may have
  // explicitly free calls priced in a previously sealed day.
  if (multiple) tools.add('claude')
  tools.add('opencode')
  for (const tool of ['antigravity', 'dsh']) {
    if (baseline.some(day => day.date >= start && day.date <= through &&
      Object.entries(day.providers[tool]?.models ?? {}).some(([name, m]) => m.cost === 0 && m.calls > 0 && hasReferencePrice(name)))) tools.add(tool)
  }
  if (selection?.size) {
    for (const rule of links.rules) {
      for (const tool of rule.tools) tools.add(tool)
    }
  }
  const memo = key && slot?.linkedHistory?.key === key ? slot.linkedHistory : undefined
  const byProvider = new Map(memo?.byProvider)
  let days = baseline
  for (const tool of tools) {
    if (pf !== 'all' && tool !== pf) continue
    const targets = baseline.filter(d => d.date >= start && d.date <= through && d.providers[tool])
    if (!targets.length) continue
    let stored = byProvider.get(tool)
    if (!stored || stored.through < through) {
      const range = { start: new Date(targets[0]!.date + 'T00:00:00'), end: new Date(targets.at(-1)!.date + 'T23:59:59.999') }
      let duplicates: DailyEntry[] | undefined, original: DailyEntry[] | undefined
      const raw = await parseAllSessions(range, tool, {
        devices: opts.devices, localDevice: opts.localDevice, mirrorStore: opts.mirrorStore,
        projectHarnessAccounts: true,
        onCrossDeviceDuplicates: (sessions, before) => {
          duplicates = duplicateDays(sessions)
          if (before) original = aggregateProjectsIntoDays(before)
        },
      })
      if (!isSessionHydrationComplete()) continue
      stored = { through, days: aggregateProjectsIntoDays(raw), original, duplicates }
      byProvider.set(tool, stored)
    }
    const prior = stored.days.filter(d => d.date <= through)
    if (stored.duplicates && stored.original) {
      days = reconcileDuplicateDaySlices(days, stored.original, stored.duplicates.filter(d => d.date <= through))
    }
    days = reconcileMissingPrices(days, prior)
    if (selection?.size) days = reconcileLinkedDays(days, prior, links)
  }
  if (slot && key) slot.linkedHistory = { key, byProvider }
  return days
}

async function prepareHistory(
  opts: AggregateOpts, localContext: Awaited<ReturnType<typeof localAttributionContext>>,
  rangeStartStr: string, rangeEndStr: string, todayStr: string,
) {
  const includesLocal = scopeIncludesLocal(opts.devices, opts.localDevice)
  const pf = opts.provider ?? 'all'
  // The shared daily cache is hydrated only by an all-provider request. A
  // provider tab must not turn into a hidden all-provider scan on a cold or
  // migrating cache; it loads the durable cache as-is and overlays the selected
  // provider's surviving source data below.
  const loadedCache = !includesLocal ? emptyCache() : pf === 'all' ? await hydrateCache() : await loadDailyCache()
  const hasNamedAccountFilter = opts.accounts?.some(id => id.trim() && id.trim().toLowerCase() !== 'all') === true
  const singlePolicy = (hasNamedAccountFilter || localContext.config.harnessAccountFallback === true) && localContext.config.singleAccountProviders ? await loadSingleAccountPolicy(localContext.config, opts.mirrorStore ?? new MirrorStore(), localContext.deviceId) : undefined
  const reconcileHermes = hasHermesBillingMappings(localContext.config) && (hasNamedAccountFilter || pf === 'hermes' || localContext.config.harnessAccountFallback === true)
  const unresolvedHermesDays = new Set<string>()
  const historyDays = includesLocal && reconcileHermes
    ? await projectHermesAccountDays(loadedCache.days, localContext.config, localContext.deviceId, localContext.config.deviceName).catch(() => loadedCache.days)
    : loadedCache.days
  const scopedClaudeDates = new Set((localContext.config.accountBackfillRules ?? [])
    .filter(rule => rule.provider.toLowerCase() === 'claude' && rule.deviceId === localContext.deviceId && rule.configDir && /^\d{4}-\d{2}-\d{2}$/.test(rule.dailyDate ?? '') && Number.isFinite(Date.parse(rule.from)) && Number.isFinite(Date.parse(rule.until)) && Date.parse(rule.from) < Date.parse(rule.until))
    .map(rule => rule.dailyDate!))
  const unresolvedClaudeDays = new Set<string>()
  let attributedHistoryDays = historyDays
  if (includesLocal && (hasNamedAccountFilter || localContext.config.harnessAccountFallback === true) && (pf === 'all' || pf === 'claude') && scopedClaudeDates.size) {
    const candidates = historyDays.filter(day => scopedClaudeDates.has(day.date) && day.date >= rangeStartStr && day.date <= rangeEndStr && day.date !== todayStr && day.providers.claude && day.byAccount?.unattributed?.providers?.claude)
    if (candidates.length) {
      candidates.forEach(day => unresolvedClaudeDays.add(day.date))
      if (loadedCache.tzKey === currentTzKey()) {
        for (const candidate of candidates) try {
          const start = new Date(`${candidate.date}T00:00:00`), end = new Date(`${candidate.date}T23:59:59.999`)
          const raw = await parseAllSessions({ start, end }, 'claude', { includeAggregateOnly: true })
          if (isSessionHydrationComplete()) {
            const attributed = await applyAccounts(raw, { deviceId: localContext.deviceId, config: localContext.config, observe: false })
            const fresh = aggregateProjectsIntoDays(attributed)
            const incoming = new Map(fresh.map(day => [day.date, day]))
            const projected = reconcileProviderAccountDays([candidate], fresh, 'claude')[0]!
            attributedHistoryDays = attributedHistoryDays.map(day => {
              if (day.date !== candidate.date || projected === candidate) return day
              const reconstructed = incoming.get(day.date)
              const preservesNamed = Object.entries(day.byAccount ?? {}).every(([id, slice]) => {
                if (id === 'unattributed' || !slice.providers?.claude) return true
                const old = slice.providers.claude, next = reconstructed?.byAccount?.[id]?.providers?.claude
                return !!next && (['calls', 'cost', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens'] as const).every(field => (next[field] ?? 0) + (field === 'cost' ? 1e-8 : 0) >= (old[field] ?? 0))
              })
              if (!preservesNamed) return day
              unresolvedClaudeDays.delete(day.date)
              return projected
            })
          }
        } catch { /* Preserve the raw day when full source reconciliation is unavailable. */ }
      }
    }
  }
  if (includesLocal && reconcileHermes) {
    for (let i = 0; i < loadedCache.days.length; i++) {
      const day = loadedCache.days[i]!
      if (historyDays[i] === day && day.providers.hermes && (!day.byAccount || day.byAccount.unattributed?.providers?.hermes)) unresolvedHermesDays.add(day.date)
    }
  }
  const antigravity = antigravityFallbackId(localContext.config, localContext.deviceId)
  const fallbackDays = antigravity ? attributedHistoryDays.map(day => assignAntigravityFallbackDay(day, antigravity)) : attributedHistoryDays
  const explicitDays = applyDailyAccountRules(fallbackDays, localContext.config.accountBackfillRules ?? [], localContext.deviceId, loadedCache.tzKey)
  const policyDays = singlePolicy ? singlePolicy.projectDays(explicitDays, localContext.deviceId) : explicitDays
  const linkedDays = linkBillingDays(policyDays, localContext.deviceId, localContext.config.billingLinks)
  const baseCache = { ...loadedCache, days: localContext.config.harnessAccountFallback === true ? projectHarnessDays(linkedDays) : linkedDays }
  // The menubar also displays a rolling history independently of the headline
  // period. Read those mirrored day rows once, while keeping all period
  // calculations below bounded to the requested range.
  const unresolvedAccounts = new Set<string>()
  const unresolvedAccountSlices: DailyEntry[] = []
  const coveredSessions: Array<{ device: string; date: string; provider: string; account: string; session: SessionSummary }> = []
  const cache = await mergeMirroredDailyCache(baseCache, opts,
    rangeStartStr, rangeEndStr, singlePolicy, unresolvedHermesDays, unresolvedAccounts, unresolvedAccountSlices, coveredSessions)

  return { cache, baseCache, singlePolicy, unresolvedClaudeDays, unresolvedHermesDays, unresolvedAccounts, unresolvedAccountSlices, coveredSessions }
}

export async function buildDurablePeriod(periodInfo: PeriodInfo, opts: AggregateOpts = {}, historyStartStr?: string): Promise<DurablePeriod> {
  if (opts.devices?.some(d => d.trim()) && !opts.localDevice) opts = { ...opts, localDevice: await resolveParserLocalDevice() }
  const pf = opts.provider ?? 'all'
  const daysSelection = opts.daysSelection ?? null
  const hasProjectFilter = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
  let fullPeriod: ProjectSummary[] | undefined
  const seenProjects: ProjectFilterTarget[] = []
  const fp = (p: ProjectSummary[]) => {
    seenProjects.push(...p)
    // The first parse is the requested period. Later calls can be a separate
    // today scan or a deduplication subset and cannot replace that evidence.
    if (hasProjectFilter) fullPeriod ??= p
    return filterProjectsByName(p, opts.project ?? [], opts.exclude ?? [])
  }

  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayRange: DateRange = { start: todayStart, end: now }
  const todayStr = toDateString(todayStart)
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  const isTodayOnly = rangeStartStr === todayStr && rangeEndStr === todayStr

  const localContext = await localAttributionContext()
  const links = reportBillingLinks(localContext.config)
  // Compare the full provider/day BEFORE choosing accounts: moving a call
  // between two accounts must reduce one side as well as increase the other.
  const selection = links && opts.accounts?.length && !opts.accounts.some(id => id.trim().toLowerCase() === 'all')
    ? new Set(opts.accounts.map(id => id.trim()).filter(Boolean)) : undefined
  if (links && opts.accounts) opts = { ...opts, accounts: undefined }
  let duplicateSessions: SessionSummary[] = []
  let beforeLinks: ProjectSummary[] | undefined
  const parseScopeOpts = {
    ...((opts.devices?.some(d => d.toLowerCase() === 'all') || (opts.devices?.length ?? 0) > 1) ? { onCrossDeviceDuplicates: (sessions: SessionSummary[], original?: ProjectSummary[]) => { duplicateSessions = sessions; beforeLinks = original } } : {}),
    ...(opts.devices ? { devices: opts.devices } : {}),
    ...(opts.accounts ? { accounts: opts.accounts } : {}),
    ...(opts.mirrorStore ? { mirrorStore: opts.mirrorStore } : {}),
    ...(opts.localDevice ? { localDevice: opts.localDevice } : {}),
    ...(localContext.config.harnessAccountFallback === true || links ? { projectHarnessAccounts: true } : {}),
  }

  const start = historyStartStr && historyStartStr < rangeStartStr ? historyStartStr : rangeStartStr
  const end = historyStartStr && todayStr > rangeEndStr ? todayStr : rangeEndStr
  // The shared ledger contains all accounts. Selection happens after reading
  // it. Never use a scoped query to seed unfiltered desktop reports.
  const slot = opts.desktopReports || links ? desktopHistory.getStore() : undefined
  const key = slot && JSON.stringify([todayStr, start, end, currentTzKey(), pf, opts.devices, opts.localDevice, localContext.deviceId, links, getDailyCacheConfigHash()])
  const history = slot?.value && slot.key === key
    ? slot.value : await prepareHistory(opts, localContext, start, end, todayStr)
  if (slot && history.cache.complete) {
    slot.key = key
    slot.value = history
  }
  const { baseCache, singlePolicy, unresolvedClaudeDays, unresolvedHermesDays, unresolvedAccounts, unresolvedAccountSlices, coveredSessions } = history
  // Cross-device duplicate reconciliation replaces days for this period only.
  const cache = { ...history.cache }

  let scanMatchesUnfiltered = true
  const omitUnreconciledLocalClaude = (projects: ProjectSummary[]): ProjectSummary[] => {
    if (!unresolvedClaudeDays.size) return projects
    return projects.map(project => ({ ...project, sessions: project.sessions.flatMap(session => {
      if ((session.device?.id && session.device.id !== localContext.deviceId) || inferSessionProvider(session) !== 'claude') return [session]
      const dates = new Set(session.turns.flatMap(turn => turn.assistantCalls.map(call => toDateString(new Date(call.timestamp)))))
      if (![...dates].some(date => unresolvedClaudeDays.has(date))) return [session]
      scanMatchesUnfiltered = false
      for (const date of unresolvedClaudeDays) dates.delete(date)
      if (!dates.size) return []
      return filterProjectsByDays([{ ...project, sessions: [session] }], dates).flatMap(p => p.sessions)
    }) }))
  }

  // Do not overlay a partial surviving account slice over an unresolved
  // durable day. Keep the decision per device/provider/day so another device
  // on the same date remains visible.
  const accountSafeDays = (projects: ProjectSummary[]): DailyEntry[] => {
    if (!unresolvedAccounts.size) return aggregateProjectsIntoDays(projects)
    const byDevice = new Map<string, ProjectSummary[]>()
    for (const project of projects) for (const session of project.sessions) {
      const id = session.device?.id ?? localContext.deviceId
      const group = byDevice.get(id) ?? []
      const overlapping = coveredSessions.filter(source => source.device !== id && source.provider === inferSessionProvider(session) && session.account?.id === source.account
        && dedupeCrossDeviceSessions([source.session, session]).dedupedCount > 0)
      if (overlapping.length) {
        const excludedDates = new Set(overlapping.map(source => source.date))
        const retainedDates = new Set(session.turns.flatMap(turn => turn.assistantCalls.map(call => toDateString(new Date(call.timestamp))))
          .filter(date => !excludedDates.has(date)))
        if (retainedDates.size) group.push(...filterProjectsByDays([{ ...project, sessions: [session], subagentAnchors: [] }], retainedDates))
      } else group.push({ ...project, sessions: [session], subagentAnchors: [] })
      byDevice.set(id, group)
    }
    const byDate = new Map<string, DailyEntry>()
    for (const [id, group] of byDevice) for (let day of aggregateProjectsIntoDays(group)) {
      for (const provider of Object.keys(day.providers)) {
        if (!unresolvedAccounts.has(JSON.stringify([id, day.date, provider]))) continue
        day = excludeProviderFromDay(day, provider)
        const providers = { ...day.providers }; delete providers[provider]
        day = { ...day, providers, byAccount: undefined }
      }
      if (!Object.keys(day.providers).length) continue
      const prior = byDate.get(day.date)
      byDate.set(day.date, prior ? sumDailyEntries(prior, day) : day)
    }
    for (const source of unresolvedAccountSlices) {
      const filtered = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
      const day = filtered ? sliceDayToProject(source, makeProjectFilter(opts.project, opts.exclude)) : source
      const prior = byDate.get(day.date)
      byDate.set(day.date, prior ? sumDailyEntries(prior, day) : day)
    }
    return [...byDate.values()]
  }

  // The unscoped path parses all providers. A provider-scoped path parses only
  // that provider and overlays its fresh slices onto the durable cache below.
  // `todayAllDays` is the today bucket for whichever scope is active.
  let liveProjects: ProjectSummary[]
  let todayAllDays: DailyEntry[]
  let freshProviderDays: DailyEntry[] = []
  let scanRange: DateRange
  if (pf === 'all') {
    if (isTodayOnly) {
      const raw = omitUnreconciledLocalClaude(fp(await parseAllSessions(todayRange, 'all', { includeAggregateOnly: true, ...parseScopeOpts })))
      liveProjects = raw
      scanRange = todayRange
      todayAllDays = aggregateProjectsIntoDays(raw).filter(d => d.date === todayStr)
    } else {
      const raw = omitUnreconciledLocalClaude(fp(await parseAllSessions(periodInfo.range, 'all', { includeAggregateOnly: true, ...parseScopeOpts })))
      liveProjects = daysSelection ? filterProjectsByDays(raw, daysSelection.days) : raw
      scanRange = periodInfo.range
      // A period that reaches today contains today's turns already, so derive the
      // today slice from the same parse instead of scanning today again. Slice it
      // to today first (filterProjectsByDays re-anchors a midnight-straddling
      // turn to its surviving today calls), so today's category / turn count
      // lands on today rather than staying anchored on the turn's yesterday
      // start. Otherwise the post-midnight half vanishes from By Activity and the
      // JSON daily turn count while the per-call cost/calls still bucket to today.
      todayAllDays = rangeEndStr >= todayStr
        ? aggregateProjectsIntoDays(filterProjectsByDays(raw, new Set([todayStr]))).filter(d => d.date === todayStr)
        : aggregateProjectsIntoDays(fp(await parseAllSessions(todayRange, 'all', { includeAggregateOnly: true, ...parseScopeOpts, onCrossDeviceDuplicates: undefined }))).filter(d => d.date === todayStr)
    }
  } else {
    // Provider-filtered: one provider-scoped parse feeds both today's union
    // slice and the detail/enrichment fields. Scanning every unrelated provider
    // here made a first hover deserialize the entire multi-gigabyte cache even
    // though the returned payload contains only `pf`.
    const rawProv = omitUnreconciledLocalClaude(fp(await parseAllSessions(isTodayOnly ? todayRange : periodInfo.range, pf, parseScopeOpts)))
    freshProviderDays = accountSafeDays(rawProv)
    todayAllDays = rangeEndStr >= todayStr
      ? aggregateProjectsIntoDays(filterProjectsByDays(rawProv, new Set([todayStr]))).filter(d => d.date === todayStr)
      : []
    liveProjects = daysSelection && !isTodayOnly ? filterProjectsByDays(rawProv, daysSelection.days) : rawProv
    scanRange = isTodayOnly ? todayRange : periodInfo.range
  }

  if (pf === 'claude' && unresolvedClaudeDays.size) {
    // The provider overlay otherwise replaces the combined cached day with a
    // partial remote-only fresh day after the local evidence was suppressed.
    const localOnly = await mergeMirroredDailyCache(baseCache, { ...opts, devices: ['local'] }, rangeStartStr, rangeEndStr, singlePolicy)
    const freshByDate = new Map(freshProviderDays.map(day => [day.date, day]))
    for (const day of localOnly.days) {
      if (!unresolvedClaudeDays.has(day.date) || !day.providers.claude) continue
      const remote = freshByDate.get(day.date)
      freshByDate.set(day.date, remote ? sumDailyEntries(day, remote) : day)
    }
    freshProviderDays = [...freshByDate.values()]
  }

  // Name filters must reach the cache-sourced days too. Today's parse is already
  // name-filtered above (`fp`), but the historical remainder comes straight out
  // of the day cache, so without this slice a --project/--exclude headline
  // counted every expired-source day whole while the detail panels did not.
  const matchesFilter = makeProjectFilter(opts.project, opts.exclude)
  // What a filtered total cannot claim, and therefore has to leave out: a cached
  // day with no project split at all, or — with a provider filter also active,
  // since the headline then reads that provider's slice — a slice carried from a
  // cache generation that predates per-project splits. Both are stated back to
  // the caller (footnoted by the overview) instead of vanishing from the total.
  const unattributableCost = (day: DailyEntry): number => {
    if (pf === 'all') return day.projects ? 0 : day.cost
    const slice = Object.hasOwn(day.providers, pf) ? day.providers[pf] : undefined
    if (!slice) return 0
    return !day.projects || !slice.projects ? slice.cost : 0
  }
  let unattributedCostUSD = 0
  const sliceHistorical = hasProjectFilter
    ? (day: DailyEntry): DailyEntry => {
        unattributedCostUSD += unattributableCost(day)
        return sliceDayToProject(day, matchesFilter)
      }
    : undefined

  // The period parse above already read these dates; today is excluded because
  // the union takes it from `todayAllDays`, which re-anchors a turn straddling
  // midnight (see the todayAllDays note above) and must stay the today source.
  const suppressUnresolvedHermes = (day: DailyEntry): DailyEntry => {
    if (!unresolvedHermesDays.has(day.date) || !day.providers.hermes) return day
    const without = excludeProviderFromDay(day, 'hermes')
    const providers = { ...without.providers }
    delete providers.hermes
    return { ...without, providers, byAccount: undefined }
  }
  let liveHistoricalDays = accountSafeDays(liveProjects).filter(d => d.date < todayStr).map(suppressUnresolvedHermes)
  if (duplicateSessions.length) {
    const duplicateProjects: ProjectSummary[] = duplicateSessions.map(session => ({
      project: session.project, projectPath: session.workingDirectory || '', sessions: [session],
      totalCostUSD: session.totalCostUSD, totalSavingsUSD: session.totalSavingsUSD,
      totalApiCalls: session.apiCalls, totalProxiedCostUSD: 0,
    }))
    const duplicates = aggregateProjectsIntoDays(fp(duplicateProjects))
    let evidence = liveHistoricalDays
    if (beforeLinks) {
      const providers = new Set(duplicateSessions.map(inferSessionProvider))
      const subset = fp(beforeLinks).map(p => ({ ...p, sessions: p.sessions.filter(s => providers.has(inferSessionProvider(s))) }))
      evidence = aggregateProjectsIntoDays(subset)
    }
    cache.days = reconcileDuplicateDaySlices(cache.days, evidence, duplicates)
  }
  if (liveHistoricalDays.length) {
    const pricingDays = fullPeriod && !unresolvedAccounts.size
      ? aggregateProjectsIntoDays(omitUnreconciledLocalClaude(fullPeriod)).filter(d => d.date < todayStr).map(suppressUnresolvedHermes)
      : liveHistoricalDays
    cache.days = reconcileMissingPrices(cache.days, pricingDays)
    if (links?.groupBy === 'model') cache.days = cache.days.map(day => groupModelDay(day, mergeDayStatsSlice))
    if (links) cache.days = reconcileLinkedDays(cache.days, pricingDays, links)
  } else if (links?.groupBy === 'model') {
    cache.days = cache.days.map(day => groupModelDay(day, mergeDayStatsSlice))
  }
  if (links && historyStartStr && historyStartStr < rangeStartStr && !hasProjectFilter && !daysSelection &&
      !opts.identity && isSessionHydrationComplete()) {
    const close = new Date(periodInfo.range.start)
    close.setHours(0, 0, 0, -1)
    const through = toDateString(close)
    cache.days = await precedingLinkedDays(cache.days, start, through, links, opts, selection, slot, key)
  }
  let accountUsage: AccountUsage[] | undefined
  let accountChoices: AccountChoice[] | undefined
  if (links) {
    const catalog = accountCatalog(liveProjects, links, localContext.config.accountAliases)
    const scopedDays = hasProjectFilter
      ? [...liveHistoricalDays, ...todayAllDays.filter(d => d.date >= rangeStartStr && d.date <= rangeEndStr)]
      : unionDaysForPeriod(cache, todayAllDays, periodInfo, daysSelection?.days ?? null, undefined, liveHistoricalDays)
    accountUsage = accountUsageByTool(scopedDays, catalog, pf, excludesAggregateOnlyProviders(pf))
    accountChoices = accountUsage.map(({ id, label, provider, plan, tools }) => ({ id, label, provider, tools: tools.map(t => t.provider), ...(plan ? { plan } : {}) }))
    if (selection?.size) {
      for (const entry of links.groupBy === 'model' ? accountChoices : catalog.refs.values()) if (selection.has(entry.label)) selection.add(entry.id)
      const choose = accountDaySelector(selection, new Set([...selection].map(id => id.toLowerCase())), true)
      cache.days = cache.days.flatMap(choose)
      liveProjects = filterProjectsByAccount(liveProjects, [...selection])
      todayAllDays = todayAllDays.flatMap(choose)
      liveHistoricalDays = liveHistoricalDays.flatMap(choose)
      freshProviderDays = freshProviderDays.flatMap(choose)
      accountUsage = accountUsage.filter(a => selection.has(a.id))
    }
  }
  // Day derivation above needed the whole corpus (the cache seals the gateway
  // slice). Everything downstream of here is a DETAIL view of the same period
  // the headline reports, so it drops the aggregate-only provider under the
  // same rule — otherwise By Project / By Model / By Activity / topProjects /
  // the JSON `projects[]` would over-report beside an excluded headline.
  liveProjects = excludeAggregateOnlyProjects(liveProjects, pf)
  const allDays = unionDaysForPeriod(cache, todayAllDays, periodInfo, daysSelection?.days ?? null, sliceHistorical, liveHistoricalDays)
  const freshDaysInSelection = freshProviderDays.filter(day =>
    day.date >= rangeStartStr
      && day.date <= rangeEndStr
      && (!daysSelection || daysSelection.days.has(day.date))
      && !(pf === 'hermes' && day.date < todayStr && unresolvedHermesDays.has(day.date)),
  )
  // Slices stay on the day (the provider list below reads them); only the
  // day-level rollups the headline is built from drop the gateway.
  const days = excludeGatewayFromDays(
    pf === 'all' ? allDays : overlayProviderDaySlices(allDays, freshDaysInSelection, pf),
    pf,
  )
  const data = buildPeriodDataFromDays(days, periodInfo.label)

  // Enrich the cache-authoritative headline with fields DailyEntry cannot carry.
  // These are all derivable only from surviving sessions (estimated-cost markers,
  // unpriced-model detection, per-turn workflow intelligence), so they describe
  // the live population, a subset of the carried headline.
  const scanData = buildPeriodData(periodInfo.label, liveProjects)
  data.estimatedCostUSD = scanData.estimatedCostUSD
  data.costBasis = scanData.costBasis
  data.unpricedModels = scanData.unpricedModels
  data.workflow = scanData.workflow
  data.topReworkedFiles = scanData.topReworkedFiles
  data.pricingCoverage = scanData.pricingCoverage
  // Daily occupancy ticks are not unique across a period (one session file
  // active on two days is two ticks). Prefer canonical provider+sessionId
  // from the live parse; occupancy remains only for source-dead days.
  // The union always takes today from this parse, never from the cache.
  // Keep every day for money, but only historical rows can lack identities.
  const sessionCountCacheDays = days.filter(day => day.date !== todayStr)
  const sessionCount = uniquePeriodSessionCount(liveProjects, sessionCountCacheDays)
  data.sessions = sessionCount.sessions
  data.sessionCountBasis = sessionCount.basis
  // Tokens/models/categories have no per-project split in the day cache, so
  // sliceDayToProject drops them (see there). Under a project filter they come
  // from the live parse instead: exact for the filtered projects, bounded by
  // source retention like every other scan-derived field above, and consistent
  // with the By Model / By Activity panels that read the same parse. Cost, calls,
  // sessions and savings stay durable — sliced out of the cache, expired days
  // included.
  if (hasProjectFilter) {
    data.inputTokens = scanData.inputTokens
    data.outputTokens = scanData.outputTokens
    data.cacheReadTokens = scanData.cacheReadTokens
    data.cacheWriteTokens = scanData.cacheWriteTokens
    data.models = scanData.models
    data.categories = scanData.categories
  }
  const estimatedByModel = new Map(
    scanData.models.filter(m => m.estimatedCostUSD != null).map(m => [m.name, m.estimatedCostUSD!]),
  )
  if (estimatedByModel.size > 0) {
    data.models = data.models.map(m =>
      estimatedByModel.has(m.name) ? { ...m, estimatedCostUSD: estimatedByModel.get(m.name) } : m,
    )
  }

  const carriedCostUSD = days.reduce((s, d) => s + (d.carried ? d.cost : 0), 0)
  const knownProjects = [...seenProjects, ...cachedProjectIdentities(cache, rangeStartStr, rangeEndStr)]
  // Same cache, same today set, same live days as the headline above; only the
  // window moves, so each entry is what a direct request for that period would
  // return. A window that reaches back past `scanRange` is NOT emitted: the live
  // parse never read those dates, so the cache would stand there unreconciled
  // and the total would trail a direct request by whatever an under-read cached
  // day is missing (#1217). A client falls back to the period's own payload for
  // a window that is absent.
  const scanStartStr = toDateString(scanRange.start)
  const periodTotals = pf === 'all' && !daysSelection && !hasProjectFilter
    ? Object.fromEntries(HEADLINE_PERIODS
      .map(period => [period, getDateRange(period)] as const)
      .filter(([, info]) => toDateString(info.range.start) >= scanStartStr)
      .map(([period, info]) => {
        const windowDays = excludeGatewayFromDays(
          unionDaysForPeriod(cache, todayAllDays, info, null, undefined, liveHistoricalDays),
          pf,
        )
        const windowData = buildPeriodDataFromDays(windowDays, info.label)
        return [period, {
          cost: windowData.cost,
          calls: windowData.calls,
          inputTokens: windowData.inputTokens,
          outputTokens: windowData.outputTokens,
          cacheReadTokens: windowData.cacheReadTokens,
          cacheWriteTokens: windowData.cacheWriteTokens,
        }]
      })) as PeriodTotals
    : undefined
  const durable = { ...(accountUsage ? { accountUsage, accountChoices } : {}), data, days, sessionCountCacheDays, carriedCostUSD, unattributedCostUSD, excludedGateway: excludedGatewayTotals(days, pf), liveProjects, scanMatchesUnfiltered, knownProjects, cache, todayAllDays, scanRange, periodTotals }
  if (!opts.identity) return durable
  const scoped = filterProjectsByIdentity(await applyClaudeIdentities(liveProjects, true), opts.identity)
  return { ...durable, data: buildPeriodData(periodInfo.label, scoped), days: aggregateProjectsIntoDays(scoped), sessionCountCacheDays: [], carriedCostUSD: 0, unattributedCostUSD: 0, excludedGateway: { costUSD: 0, calls: 0, tokens: 0 }, liveProjects: scoped, periodTotals: undefined }
}

type PayloadProject = NonNullable<PeriodData['projects']>[number]
type PayloadSessionDetail = NonNullable<PayloadProject['sessionDetails']>[number]

/// Period unique-count key: provider + cwd/project + canonical sessionId.
/// Filename-colliding `sess.jsonl` in two folders stay distinct. Same file
/// spanning days stays one. Not fingerprint/cost/calls.
export function canonicalSessionCountKey(session: SessionSummary, projectPath?: string): string {
  const loc = session.projectSplit?.primaryProjectPath || projectPath || session.workingDirectory || session.project
  const devPrefix = session.device?.id ? `${session.device.id}\0` : ''
  return `${devPrefix}${inferSessionProvider(session)}\0${loc}\0${session.sessionId}`
}

export function uniqueCanonicalSessionCount(
  sessions: Iterable<SessionSummary>,
  projectPath?: string,
): number {
  const ids = new Set<string>()
  let anonymous = 0
  for (const session of sessions) {
    if (session.sessionId) ids.add(canonicalSessionCountKey(session, projectPath))
    else anonymous += 1
  }
  return ids.size + anonymous
}

export function uniqueCanonicalSessionCountFromProjects(projects: Iterable<ProjectSummary>): number {
  const ids = new Set<string>()
  let anonymous = 0
  for (const project of projects) {
    for (const session of project.sessions) {
      if (session.sessionId) ids.add(canonicalSessionCountKey(session, project.projectPath))
      else anonymous += 1
    }
  }
  return ids.size + anonymous
}

export function uniqueCanonicalSessionCountForProvider(
  projects: Iterable<ProjectSummary>,
  provider: string,
): number {
  const ids = new Set<string>()
  let anonymous = 0
  for (const project of projects) {
    for (const session of project.sessions) {
      if (inferSessionProvider(session) !== provider) continue
      if (session.sessionId) ids.add(canonicalSessionCountKey(session, project.projectPath))
      else anonymous += 1
    }
  }
  return ids.size + anonymous
}

/// Live unique IDs are a lower bound. Per-day cache ticks are another.
/// Never sum those bounds; never sum ticks across dates; never treat matching
/// counts as identity. Exact only when accounting did not use cache rows that
/// lack identities (including empty source-only data → 0).
export function boundSessionCount(
  liveUnique: number,
  cacheDayBound: number,
  unknownCache: boolean,
): { sessions: number, basis: SessionCountBasis } {
  if (!unknownCache) return { sessions: liveUnique, basis: 'identity' }
  return { sessions: Math.max(liveUnique, cacheDayBound), basis: 'partial' }
}

export function maxDaySessionBound(days: Array<{ sessions?: number }>): number {
  let max = 0
  for (const day of days) {
    const n = day.sessions ?? 0
    if (n > max) max = n
  }
  return max
}

function hasUnknownCacheAccounting(entry: {
  cost?: number
  calls?: number
  savingsUSD?: number
  sessions?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
}): boolean {
  return (entry.cost ?? 0) > 0
    || (entry.calls ?? 0) > 0
    || (entry.savingsUSD ?? 0) > 0
    || (entry.sessions ?? 0) > 0
    || (entry.inputTokens ?? 0) > 0
    || (entry.outputTokens ?? 0) > 0
    || (entry.cacheReadTokens ?? 0) > 0
    || (entry.cacheWriteTokens ?? 0) > 0
}

/// Cache rows have no session identities. Any retained accounting on a row
/// (cost, calls, tokens, savings, or a positive session tick) is unknown
/// provenance — including sessions 0 / absent. A truly empty row is not.
function dayLacksSessionIdentities(day: DailyEntry): boolean {
  if (day.carried) return true
  if (hasUnknownCacheAccounting(day)) return true
  for (const project of Object.values(day.projects ?? {})) {
    if (hasUnknownCacheAccounting(project)) return true
  }
  for (const slice of Object.values(day.providers ?? {})) {
    if (hasUnknownCacheAccounting(slice)) return true
  }
  return false
}

export function uniquePeriodSessionCount(
  liveProjects: ProjectSummary[],
  days: DailyEntry[],
): { sessions: number, basis: SessionCountBasis } {
  const liveUnique = uniqueCanonicalSessionCountFromProjects(liveProjects)
  const unknownCache = days.some(dayLacksSessionIdentities)
  return boundSessionCount(liveUnique, maxDaySessionBound(days), unknownCache)
}

function applyProviderSessionCounts(
  providers: ProviderCost[],
  liveProjects: ProjectSummary[],
  unknownCache: boolean,
): void {
  for (const provider of providers) {
    const liveUnique = uniqueCanonicalSessionCountForProvider(liveProjects, provider.name)
    if (!unknownCache) {
      if (liveUnique > 0 || provider.sessions !== undefined) {
        provider.sessions = liveUnique
        provider.sessionCountBasis = 'identity'
      }
      continue
    }
    const cacheBound = provider.sessions ?? 0
    const counted = boundSessionCount(liveUnique, cacheBound, true)
    if (counted.sessions === 0 && provider.sessions === undefined && liveUnique === 0) {
      if ((provider.cost ?? 0) > 0) {
        provider.sessions = 0
        provider.sessionCountBasis = 'partial'
      }
      continue
    }
    provider.sessions = counted.sessions
    provider.sessionCountBasis = counted.basis
  }
}

function sessionDetailsOf(sessions: SessionSummary[]): PayloadSessionDetail[] {
  return [...sessions]
    .sort((a, b) => b.totalCostUSD - a.totalCostUSD ||
      b.firstTimestamp.localeCompare(a.firstTimestamp) || a.sessionId.localeCompare(b.sessionId))
    .slice(0, 10)
    .map(s => ({
      cost: s.totalCostUSD,
      savingsUSD: s.totalSavingsUSD,
      calls: s.apiCalls,
      inputTokens: s.totalInputTokens,
      outputTokens: sessionBillableOutputTokens(s),
      date: s.firstTimestamp?.split('T')[0] ?? '',
      models: Object.entries(s.modelBreakdown)
        .map(([name, m]) => ({ name, cost: m.costUSD, savingsUSD: m.savingsUSD }))
        .sort((a, b) => b.cost - a.cost)
        .slice(0, 3),
      // Drill-through identity (additive, optional): provider + session id let
      // the desktop open the exact session, not a lookalike row.
      ...(s.sessionId ? { sessionId: s.sessionId } : {}),
      ...(s.sessionId ? { provider: inferSessionProvider(s) } : {}),
    }))
}

const TEMPORARY_KEY = '\0temporary'
const TEMPORARY_NAME = 'Temporary folders'
const MAX_CHECKOUTS = 50

function displayBasename(path: string | undefined, fallback: string, home: string): string {
  if (!path) return fallback
  if (path === home || path === home + '/') return 'Home'
  return path.replace(/\\/g, '/').split('/').filter(Boolean).pop() || fallback
}

function disambiguatedProjectName(
  path: string | undefined,
  basename: string,
  fallback: string,
  basenameCounts: Map<string, number>,
): string {
  if (basename === 'Home') return 'Home'
  if ((basenameCounts.get(basename) ?? 0) <= 1) return basename
  const normalized = (path ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.length >= 2) return parts.slice(-2).join('/')
  return normalized || fallback || basename
}

/// Join cache project slugs with live parse rows by abs-cwd identity (#1260).
/// Canonical identity is case-preserving: POSIX `/tmp/Case/Vault` and
/// `/tmp/case/vault` are distinct. Same cwd across providers coalesces once;
/// distinct cwd with the same basename stays distinct.
///
/// Explicit known cache paths are identities of their own — a later day of the
/// same slug at a different path does not fold into the first path. Pathless
/// cache days attach only when cache+live agree on exactly one known identity.
/// Otherwise the pathless total stays at the legacy slug (unallocated) and is
/// cache-authoritative for matching live rows of that slug: do not add those
/// live costs again. Without a day set, a different live-only slug still counts.
///
/// Cost/savings stay per-contributor (cache ?? live) except for the
/// unallocated matching-slug case above. With a day set, money comes from the
/// days alone: they are what the headline sums, and a live parse can resolve
/// sealed calls to another identity (a deleted worktree, a bare cursor-agent
/// label), which counted them twice. Session *counts* are live unique IDs
/// when accounting is source-only; any cache row without identities is a
/// lower bound (max of live unique and the max per-day tick, never a sum).
/// Session details follow the same allocation: only matching sessions, never
/// the whole grouped project, and an unresolved legacy row does not inherit a
/// live folder path or name.
export function buildPayloadProjects(
  scanProjects: ProjectSummary[],
  cacheDays: DailyEntry[] | null,
  home: string,
  sessionCountCacheDays: DailyEntry[] | null = cacheDays,
): PayloadProject[] {
  // Money still comes from the complete day set. Only rows actually eligible
  // for cache-only accounting can make the corresponding project count partial.
  const sessionCountCacheDaySet = new Set(sessionCountCacheDays ?? [])
  type Contrib = {
    cacheCost: number
    cacheSavings: number
    cacheSessionDays: number
    cacheMaxDaySessions: number
    cacheCalls: number
    hasCache: boolean
    unknownSessions: boolean
    liveCost: number
    liveSavings: number
    liveSessions: number
    liveCalls: number
  }
  type Acc = {
    id: string
    path?: string
    originKey?: string
    fallbackName: string
    contribs: Map<string, Contrib>
    sessions: SessionSummary[]
    seen: Set<SessionSummary>
  }
  const byKey = new Map<string, Acc>()
  const take = (project: string, projectPath: string | undefined, fallbackName: string): Acc => {
    const ident = spendProjectIdentity({ project, projectPath })
    const key = ident.id
    let acc = byKey.get(key)
    if (!acc) {
      acc = {
        id: ident.id,
        path: projectPath,
        fallbackName,
        contribs: new Map(),
        sessions: [],
        seen: new Set(),
      }
      byKey.set(key, acc)
    } else if (projectPath && !acc.path) {
      acc.path = projectPath
      acc.id = ident.id
    }
    return acc
  }
  const contribOf = (acc: Acc, slug: string): Contrib => {
    let c = acc.contribs.get(slug)
    if (!c) {
      c = {
        cacheCost: 0,
        cacheSavings: 0,
        cacheSessionDays: 0,
        cacheMaxDaySessions: 0,
        cacheCalls: 0,
        hasCache: false,
        unknownSessions: false,
        liveCost: 0,
        liveSavings: 0,
        liveSessions: 0,
        liveCalls: 0,
      }
      acc.contribs.set(slug, c)
    }
    return c
  }
  const addSessionOnce = (acc: Acc, s: SessionSummary): void => {
    if (acc.seen.has(s)) return
    acc.seen.add(s)
    acc.sessions.push(s)
  }
  const placeCache = (
    slug: string,
    path: string | undefined,
    cost: number,
    savingsUSD: number,
    occupancy: { sessions: number, sessionDays: number, maxDaySessions: number, calls: number, unknownSessions: boolean, originKey?: string },
  ): Acc => {
    const acc = take(slug, path, slug)
    acc.originKey ??= occupancy.originKey
    const c = contribOf(acc, slug)
    c.hasCache = true
    c.unknownSessions ||= occupancy.unknownSessions
    c.cacheCost += cost
    c.cacheSavings += savingsUSD
    c.cacheCalls += occupancy.calls
    c.cacheSessionDays += occupancy.sessionDays
    if (occupancy.maxDaySessions > c.cacheMaxDaySessions) c.cacheMaxDaySessions = occupancy.maxDaySessions
    return acc
  }

  const livePathsBySlug = new Map<string, Set<string>>()
  const rememberLiveSlug = (slug: string, projectPath: string | undefined): void => {
    if (!projectPath) return
    const id = spendProjectIdentity({ project: slug, projectPath }).id
    let paths = livePathsBySlug.get(slug)
    if (!paths) {
      paths = new Set()
      livePathsBySlug.set(slug, paths)
    }
    paths.add(id)
  }
  for (const p of scanProjects) {
    rememberLiveSlug(p.project, p.projectPath)
    for (const s of p.sessions) rememberLiveSlug(s.project, p.projectPath)
  }

  type Totals = { cost: number; savingsUSD: number; sessions: number; sessionDays: number; maxDaySessions: number; calls: number; unknownSessions: boolean; originKey?: string }
  const knownBySlug = new Map<string, Map<string, Totals>>()
  const pathlessBySlug = new Map<string, Totals>()
  const emptyTotals = (): Totals => ({ cost: 0, savingsUSD: 0, sessions: 0, sessionDays: 0, maxDaySessions: 0, calls: 0, unknownSessions: false })
  const addTotals = (into: Totals, cost: number, savingsUSD: number, sessions: number, calls: number, unknownSessions: boolean): void => {
    into.unknownSessions ||= unknownSessions
    into.cost += cost
    into.savingsUSD += savingsUSD
    into.calls += calls
    into.sessions += sessions
    if (unknownSessions && sessions > 0) {
      into.sessionDays += 1
      if (sessions > into.maxDaySessions) into.maxDaySessions = sessions
    }
  }
  if (cacheDays) {
    for (const d of cacheDays) {
      for (const [key, p] of Object.entries(d.projects ?? {})) {
        const name = projectDayIdentity(key, p).project
        const unknownSessions = sessionCountCacheDaySet.has(d)
          && (d.carried === true || hasUnknownCacheAccounting(p))
        if (p.path) {
          const id = spendProjectIdentity({ project: name, projectPath: p.path }).id
          let byId = knownBySlug.get(name)
          if (!byId) {
            byId = new Map()
            knownBySlug.set(name, byId)
          }
          const acc = byId.get(id) ?? emptyTotals()
          addTotals(acc, p.cost, p.savingsUSD, p.sessions, p.calls, unknownSessions)
          acc.originKey ??= p.originKey
          byId.set(id, acc)
        } else {
          const acc = pathlessBySlug.get(name) ?? emptyTotals()
          addTotals(acc, p.cost, p.savingsUSD, p.sessions, p.calls, unknownSessions)
          pathlessBySlug.set(name, acc)
        }
      }
    }
  }

  const cacheIdentities = new Map<string, Set<string>>()
  const unallocatedSlugs = new Set<string>()
  const rememberCacheIdentity = (slug: string, id: string): void => {
    let ids = cacheIdentities.get(slug)
    if (!ids) {
      ids = new Set()
      cacheIdentities.set(slug, ids)
    }
    ids.add(id)
  }

  for (const [slug, byId] of knownBySlug) {
    for (const [id, totals] of byId) {
      placeCache(slug, id, totals.cost, totals.savingsUSD, totals)
      rememberCacheIdentity(slug, id)
    }
  }
  for (const [slug, totals] of pathlessBySlug) {
    const known = new Set(cacheIdentities.get(slug) ?? [])
    for (const id of livePathsBySlug.get(slug) ?? []) known.add(id)
    if (known.size === 1) {
      const id = [...known][0]!
      placeCache(slug, id, totals.cost, totals.savingsUSD, totals)
      rememberCacheIdentity(slug, id)
    } else {
      const acc = placeCache(slug, undefined, totals.cost, totals.savingsUSD, totals)
      unallocatedSlugs.add(slug)
      rememberCacheIdentity(slug, acc.id)
    }
  }

  const policyFor = (slug: string, liveId: string): 'use-cache' | 'use-live' | 'suppress' => {
    if (cacheIdentities.get(slug)?.has(liveId)) return 'use-cache'
    if (unallocatedSlugs.has(slug)) return 'suppress'
    return 'use-live'
  }

  for (const p of scanProjects) {
    const liveId = spendProjectIdentity({ project: p.project, projectPath: p.projectPath }).id
    if (p.sessions.length === 0) {
      const policy = policyFor(p.project, liveId)
      if (policy === 'suppress') continue
      const acc = take(p.project, p.projectPath, p.project)
      if (policy === 'use-live' && !cacheDays) {
        const c = contribOf(acc, p.project)
        c.liveCost += p.totalCostUSD
        c.liveSavings += p.totalSavingsUSD
        c.liveCalls += p.totalApiCalls
      }
      continue
    }
    for (const s of p.sessions) {
      const policy = policyFor(s.project, liveId)
      if (policy === 'suppress') {
        const cacheAcc = byKey.get(s.project)
        if (cacheAcc) addSessionOnce(cacheAcc, s)
        continue
      }
      const acc = take(p.project, p.projectPath, p.project)
      addSessionOnce(acc, s)
      const c = contribOf(acc, s.project)
      if (policy === 'use-live' && !cacheDays) {
        c.liveCost += s.totalCostUSD
        c.liveSavings += s.totalSavingsUSD
        c.liveSessions += 1
        c.liveCalls += s.apiCalls
      } else {
        c.liveSessions += 1
      }
    }
  }

  const rows = [...byKey.values()].map(acc => {
    const path = acc.path
    let cost = 0
    let savingsUSD = 0
    let calls = 0
    for (const c of acc.contribs.values()) {
      cost += c.hasCache ? c.cacheCost : c.liveCost
      savingsUSD += c.hasCache ? c.cacheSavings : c.liveSavings
      calls += c.hasCache ? c.cacheCalls : c.liveCalls
    }
    const liveUnique = uniqueCanonicalSessionCount(acc.sessions, acc.path)
    let cacheDayBound = 0
    let unknownCache = false
    for (const c of acc.contribs.values()) {
      if (!c.hasCache) continue
      unknownCache ||= c.unknownSessions
      if (c.cacheMaxDaySessions > cacheDayBound) cacheDayBound = c.cacheMaxDaySessions
    }
    const counted = boundSessionCount(liveUnique, cacheDayBound, unknownCache)
    const sessions = counted.sessions
    const sessionCountBasis = counted.basis
    return {
      acc,
      path,
      basename: displayBasename(path, acc.fallbackName, home),
      cost,
      savingsUSD,
      calls,
      sessions,
      sessionCountBasis,
      liveUnique,
    }
  })
  const basenameCounts = new Map<string, number>()
  for (const row of rows) basenameCounts.set(row.basename, (basenameCounts.get(row.basename) ?? 0) + 1)

  // Every checkout of one repository is one row, folded only after each
  // checkout's cache-or-live choice is made: folding first would let one clone's
  // cache row hide another clone's live-only spend under the same slug.
  const groups = new Map<string, typeof rows>()
  const byFolderName = new Set<(typeof rows)[number]>()
  for (const row of rows) {
    const realOrigin = linkedOriginKey(row.path) ?? row.acc.originKey ?? projectOriginKey(row.path)
    const nameOrigin = realOrigin ? null : folderNameOriginKey(row.path)
    if (nameOrigin) byFolderName.add(row)
    const key = realOrigin ?? nameOrigin ?? (isTemporaryProjectPath(row.path) ? TEMPORARY_KEY : `\0${row.acc.id}`)
    const held = groups.get(key)
    if (held) held.push(row)
    else groups.set(key, [row])
  }
  const repoNames = new Map<string, number>()
  for (const key of groups.keys()) if (!key.startsWith('\0')) repoNames.set(originRepoName(key), (repoNames.get(originRepoName(key)) ?? 0) + 1)

  return [...groups].map(([key, members]) => {
    members.sort((a, b) => b.cost - a.cost)
    const lead = members[0]!
    const repo = key.startsWith('\0') ? null : key
    const temporary = key === TEMPORARY_KEY
    // A session with slices in two checkouts counts once for the repository.
    const keys = new Set<string>()
    let anonymous = 0
    for (const m of members) {
      for (const session of m.acc.sessions) {
        if (session.sessionId) keys.add(canonicalSessionCountKey(session, m.acc.path))
        else anonymous += 1
      }
    }
    const shared = members.reduce((sum, m) => sum + m.liveUnique, 0) - keys.size - anonymous
    const sessions = members.reduce((sum, m) => sum + m.sessions, 0) - shared
    const sessionCountBasis = members.some(m => m.sessionCountBasis === 'partial') ? 'partial' as const : lead.sessionCountBasis
    const details = sessionDetailsOf(members.flatMap(m => m.acc.sessions))
    return {
      id: lead.acc.id,
      name: temporary ? TEMPORARY_NAME
        : repo ? (repoNames.get(originRepoName(repo))! > 1 ? repo.split('/').slice(-2).join('/') : originRepoName(repo))
        : disambiguatedProjectName(lead.path, lead.basename, lead.acc.fallbackName, basenameCounts),
      ...(temporary ? { temporary: true } : {}),
      // A rooted path that still resolves to the repository, so selecting the
      // row scopes to all of it (Codex records cwds without the leading slash).
      path: temporary ? TEMPORARY_PROJECTS
        : ((repo && members.find(m => m.path && /^(\/|[a-zA-Z]:[\\/])/.test(m.path) && projectOriginKey(m.path) === repo)) || lead).path ?? lead.acc.id,
      cost: members.reduce((sum, m) => sum + m.cost, 0),
      savingsUSD: members.reduce((sum, m) => sum + m.savingsUSD, 0),
      calls: members.reduce((sum, m) => sum + m.calls, 0),
      sessions,
      sessionCountBasis,
      // Capped: the temporary row can hold thousands, and this rides every poll.
      ...(members.length > 1 ? { checkouts: members.slice(0, MAX_CHECKOUTS).map(m => ({ id: m.acc.id, cost: m.cost, ...(byFolderName.has(m) ? { matchedByFolderName: true } : {}) })), checkoutCount: members.length } : {}),
      ...(details.length ? { sessionDetails: details } : {}),
    }
  }).sort((a, b) => b.cost - a.cost)
}

/** Explicit allowlist: titles and project summaries may contain prompt text. */
function safeDesktopSession(row: SessionRow, dropAccount: boolean): Omit<SessionRow, 'title' | 'subagents'> & { subagents?: ReturnType<typeof safeDesktopSession>[] } {
  const harness = dropAccount && row.account ? harnessAccount(row.account.provider) : undefined
  const safeAccount = dropAccount
    ? (harness?.id === row.account?.id ? harness : undefined)
    : row.account
  return {
    sessionId: row.sessionId, project: row.project, provider: row.provider, models: row.models,
    cost: row.cost, estimatedCost: row.estimatedCost, isEstimated: row.isEstimated,
    ...(row.costBasis ? { costBasis: row.costBasis } : {}),
    ...(row.speedBreakdown ? { speedBreakdown: row.speedBreakdown } : {}),
    savingsUSD: row.savingsUSD, calls: row.calls, turns: row.turns,
    inputTokens: row.inputTokens, outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens, cacheWriteTokens: row.cacheWriteTokens,
    cacheHitPercent: row.cacheHitPercent, startedAt: row.startedAt, endedAt: row.endedAt, durationMs: row.durationMs,
    ...(row.retained ? { retained: { since: row.retained.since } } : {}),
    ...(row.identity ? { identity: { hash: row.identity.hash, label: row.identity.label } } : {}),
    ...(row.device ? { device: { id: row.device.id, name: row.device.name } } : {}),
    ...(safeAccount ? { account: {
      id: safeAccount.id, provider: safeAccount.provider, label: safeAccount.label,
      ...(safeAccount.plan ? { plan: safeAccount.plan } : {}),
    } } : {}),
    ...(row.subagents ? { subagents: row.subagents.map(child => safeDesktopSession(child, dropAccount)) } : {}),
  }
}

/**
 * Resolved-range aggregation shared by `status --format menubar-json` and the MCP server.
 * Pricing must already be loaded (callers run loadPricing first). When opts.optimize is
 * false, the expensive scanAndDetect pass is skipped (retryTax/routingWaste still computed).
 */
export async function buildMenubarPayloadForRange(periodInfo: PeriodInfo, opts: AggregateOpts = {}): Promise<MenubarPayload> {
  if (opts.devices?.some(d => d.trim()) && !opts.localDevice) opts = { ...opts, localDevice: await resolveParserLocalDevice() }
  const includesLocal = scopeIncludesLocal(opts.devices, opts.localDevice)
  const pf = opts.provider ?? 'all'
  const daysSelection = opts.daysSelection ?? null
  const fp = (p: ProjectSummary[]) => filterProjectsByName(p, opts.project ?? [], opts.exclude ?? [])

  const now = new Date()
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayRange: DateRange = { start: todayStart, end: now }
  const todayStr = toDateString(todayStart)
  const yesterdayStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))
  const historyStartStr = toDateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS))
  const rangeStartStr = toDateString(periodInfo.range.start)
  const rangeEndStr = toDateString(periodInfo.range.end)
  const historicalRangeEndStr = rangeEndStr < yesterdayStr ? rangeEndStr : yesterdayStr
  const isAllProviders = pf === 'all'

  let todayAllProjects: ProjectSummary[] | null = null
  let todayAllDays: ReturnType<typeof aggregateProjectsIntoDays> | null = null

  const reportConfig = await readConfig().catch(() => ({} as CodeburnConfig))
  const scopePassThrough = {
    ...(opts.devices ? { devices: opts.devices } : {}),
    ...(opts.accounts ? { accounts: opts.accounts } : {}),
    ...(opts.mirrorStore ? { mirrorStore: opts.mirrorStore } : {}),
    ...(opts.localDevice ? { localDevice: opts.localDevice } : {}),
    ...(reportConfig.harnessAccountFallback === true || reportBillingLinks(reportConfig) ? { projectHarnessAccounts: true } : {}),
  }

  const getTodayAllProjects = async (): Promise<ProjectSummary[]> => {
    if (!todayAllProjects) {
      todayAllProjects = fp(await parseAllSessions(todayRange, 'all', { includeAggregateOnly: true, ...scopePassThrough }))
    }
    return todayAllProjects
  }

  const getTodayAllDays = async (): Promise<ReturnType<typeof aggregateProjectsIntoDays>> => {
    if (!todayAllDays) {
      todayAllDays = aggregateProjectsIntoDays(await getTodayAllProjects())
    }
    return todayAllDays
  }

  // Assigned in every branch below (scoped-valid, or the !effectivelyScoped
  // fallthrough); the `!` tells the compiler what the flag guarantees.
  let currentData!: PeriodData
  let scanProjects!: ProjectSummary[]
  let scanMatchesUnfiltered = false
  let scanRange!: DateRange
  let cache: DailyCache = emptyCache()
  let durablePeriodTotals: PeriodTotals | undefined
  let accountUsage: AccountUsage[] | undefined
  let accountChoices: AccountChoice[] | undefined
  /// The exact day set behind the all-provider headline (cache-backed
  /// historical days + today's live days, day-filtered). Non-null only on the
  /// unscoped all-provider path; it is the authority the projects view merges
  /// from, so carried days count even after their session files are gone.
  let cacheDaysForPeriod: DailyEntry[] | null = null
  let sessionCountCacheDays: DailyEntry[] | null = null
  let claudeConfigs: ClaudeConfigSelector | undefined
  const requestedClaudeConfigSourceId = opts.claudeConfigSourceId?.trim() || null
  const isClaudeConfigScoped = requestedClaudeConfigSourceId !== null

  // Captured synchronously right after whichever branch's primary parse resolves —
  // the ONLY safe read point for the module-level hydration global. Re-reading the
  // global later would race against this function's own history-block re-parse and
  // against concurrent requests (web-dashboard SWR, parallel MCP calls).
  let hydration: ReturnType<typeof sessionHydrationSnapshot> | undefined
  let effectivelyScoped = false
  if (isClaudeConfigScoped) {
    // A config source scopes Claude usage only, so scan just Claude (main.ts
    // rejects a contradictory non-Claude --provider). This also avoids parsing
    // every other provider's corpus on each scoped refresh.
    const rawProjects = fp(await parseAllSessions(periodInfo.range, 'claude', scopePassThrough))
    hydration = includesLocal ? sessionHydrationSnapshot() : undefined
    const fullProjects = daysSelection ? filterProjectsByDays(rawProjects, daysSelection.days) : rawProjects
    claudeConfigs = await claudeConfigSelector(fullProjects, requestedClaudeConfigSourceId)
    const selectedSourceId = claudeConfigs?.selectedId ?? null
    if (selectedSourceId) {
      effectivelyScoped = true
      scanProjects = filterProjectsByClaudeConfigSource(fullProjects, selectedSourceId)
      scanRange = periodInfo.range
      currentData = buildPeriodData(periodInfo.label, scanProjects)
    }
    // A stale/invalid id does NOT validate: fall through to the normal path so
    // an --provider all query returns real all-provider totals instead of the
    // Claude-only scan. claudeConfigs (selectedId null) is kept so the selector
    // still renders.
  }
  if (!effectivelyScoped) {
    // Every non-config-scoped headline is built by the shared durable-totals
    // builder. The all-provider path hydrates the cache; a provider-filtered
    // path overlays that provider's surviving source slices without scanning
    // unrelated providers. Expired-source history remains durable in both.
    const durable = await buildDurablePeriod(periodInfo, {
      desktopReports: opts.desktopReports,
      provider: pf,
      project: opts.project,
      exclude: opts.exclude,
      daysSelection,
      ...scopePassThrough,
    }, historyStartStr)
    hydration = includesLocal ? sessionHydrationSnapshot() : undefined
    currentData = durable.data
    accountUsage = durable.accountUsage
    accountChoices = durable.accountChoices
    scanProjects = durable.liveProjects
    scanMatchesUnfiltered = durable.scanMatchesUnfiltered
    scanRange = durable.scanRange
    cacheDaysForPeriod = durable.days
    sessionCountCacheDays = durable.sessionCountCacheDays
    cache = durable.cache
    todayAllDays = durable.todayAllDays
    durablePeriodTotals = durable.periodTotals
  }
  claudeConfigs = claudeConfigs ?? await claudeConfigSelector(scanProjects, null)

  // Codex credits for the period. Reuses the models aggregation (billable output
  // already includes reasoning for codex, keeps non-cached input + cached-read
  // separate) so the figure matches the official credit rates.
  const modelRows = await aggregateModels(scanProjects)
  currentData.codexCredits = modelRows.reduce(
    (sum, r) => sum + (r.provider === 'codex' && r.credits != null ? r.credits : 0),
    0,
  )

  // PROVIDERS
  // For .all: enumerate every provider with usage across the period (from cache) + installed-but-idle.
  // `hasUsage` preserves token-only and subscription-backed activity while
  // distinguishing a provider merely discovered on disk.
  // For specific: just this single provider with its scoped totals.
  const allProviders = await getAllProviders()
  const displayNameByName = new Map(allProviders.map(p => [p.name, p.displayName]))
  const providers: ProviderCost[] = []
  if (isClaudeConfigScoped) {
    const providerTotals: Record<string, ProviderSliceTotal> = {}
    for (const d of aggregateProjectsIntoDays(scanProjects)) {
      for (const [name, p] of Object.entries(d.providers)) addProviderSlice(providerTotals, name, p)
    }
    for (const [name, total] of Object.entries(providerTotals)) {
      providers.push({ name, displayName: displayNameByName.get(name) ?? name, ...total })
    }
    if (providers.length === 0 && claudeConfigs?.selectedId) {
      providers.push({ name: 'claude', displayName: displayNameByName.get('claude') ?? 'Claude', cost: 0, calls: 0, hasUsage: false })
    }
  } else if (isAllProviders) {
    // Reuse the day set the headline was built from instead of rebuilding one
    // straight out of the cache. The rebuilt version unioned unfiltered historical
    // days with an already-filtered today, so per-provider costs counted every
    // carried day whole while today honoured --project/--exclude, and the provider
    // list could not be reconciled with the By Project panel (#865).
    //
    // durable.days is that same union, already narrowed by range, day selection and
    // the project filter, which is what the comment above the buildDurablePeriod
    // call already promised this section would use. Non-null here: this branch
    // implies !isClaudeConfigScoped, which forces the !effectivelyScoped path that
    // assigns it.
    const allDaysForProviders = cacheDaysForPeriod ?? []
    const providerTotals: Record<string, ProviderSliceTotal> = {}
    for (const d of allDaysForProviders) {
      for (const [name, p] of Object.entries(d.providers)) addProviderSlice(providerTotals, name, p)
    }
    // The gateway slice is still on every day (only the day-level rollups drop
    // it), so its row carries the full amount and says it is not in the total.
    const gatewayExcluded = excludesGatewayFromTotals(pf)
    for (const [name, total] of Object.entries(providerTotals)) {
      providers.push({
        name,
        displayName: displayNameByName.get(name) ?? name,
        ...total,
        ...(gatewayExcluded && name === AGGREGATE_ONLY_PROVIDER ? { excludedFromTotal: true as const } : {}),
      })
    }
    for (const p of allProviders) {
      if (providers.some(pc => pc.name === p.name)) continue
      const sources = await safeDiscoverSessions(p)
      if (sources.length > 0) providers.push({ name: p.name, displayName: p.displayName, cost: 0, calls: 0, hasUsage: false })
    }
  } else {
    const providerCacheRead = cacheReadForProviderDays(cacheDaysForPeriod ?? [], pf)
    providers.push({
      name: pf,
      displayName: displayNameByName.get(pf) ?? pf,
      cost: currentData.cost,
      calls: currentData.calls,
      // The whole period is this one provider, so the period totals ARE its
      // per-provider breakdown.
      inputTokens: currentData.inputTokens,
      outputTokens: currentData.outputTokens,
      sessions: currentData.sessions,
      sessionCountBasis: currentData.sessionCountBasis,
      ...providerCacheRead,
      hasUsage: currentData.cost > 0
        || currentData.savingsUSD > 0
        || currentData.calls > 0
        || currentData.sessions > 0
        || currentData.inputTokens > 0
        || currentData.outputTokens > 0
        || currentData.cacheReadTokens > 0
        || currentData.cacheWriteTokens > 0,
    })
  }

  if (isAllProviders || (isClaudeConfigScoped && effectivelyScoped)) {
    applyProviderSessionCounts(
      providers,
      scanProjects,
      !(isClaudeConfigScoped && effectivelyScoped)
        && (sessionCountCacheDays ?? []).some(dayLacksSessionIdentities),
    )
  }
  // Day slices carry no estimated split, so it comes from the live parse, the
  // same overlay the per-model rows get in buildDurablePeriod.
  const estimatedByProvider = new Map<string, number>()
  for (const r of modelRows) estimatedByProvider.set(r.provider, (estimatedByProvider.get(r.provider) ?? 0) + r.estimatedCostUSD)
  for (const p of providers) {
    const estimated = estimatedByProvider.get(p.name)
    if (estimated) p.estimatedCostUSD = estimated
  }

  // DAILY HISTORY (last 365 days)
  // Cache stores per-provider cost+calls per day in DailyEntry.providers, so we can derive
  // a provider-filtered history without re-parsing. Tokens aren't broken down per provider
  // in the cache, so the filtered view shows zero tokens (heatmap/trend still works on cost).
  // Under a project filter the headline is sliced by buildDurablePeriod while
  // today's days come from the name-filtered parse, so without this the heatmap,
  // streak and month-to-date beside that headline were every project's spend for
  // all 364 days before today. Same slice the headline uses, same cost: a cache
  // day with no project split contributes nothing rather than everything.
  const rawCacheDays = getDaysInRange(cache, historyStartStr, yesterdayStr)
  const historyFilter = makeProjectFilter(opts.project, opts.exclude)
  const allCacheDays = (opts.project?.length ?? 0) > 0 || (opts.exclude?.length ?? 0) > 0
    ? rawCacheDays.map(day => sliceDayToProject(day, historyFilter))
    : rawCacheDays

  let dailyHistory
  let reconciledHistory: DailyEntry[] | undefined
  if (isClaudeConfigScoped && claudeConfigs?.selectedId) {
    const historyRange: DateRange = {
      start: new Date(now.getFullYear(), now.getMonth(), now.getDate() - BACKFILL_DAYS),
      end: now,
    }
    const historyProjects = filterProjectsByClaudeConfigSource(
      fp(await parseAllSessions(historyRange, 'claude')),
      claudeConfigs.selectedId,
    )
    dailyHistory = dailyEntriesToHistory(aggregateProjectsIntoDays(historyProjects))
  } else if (isAllProviders) {
    const todayDays = (await getTodayAllDays()).filter(d => d.date === todayStr)
    const history = new Map(excludeGatewayFromDays([...allCacheDays, ...todayDays], pf).map(day => [day.date, day]))
    // A mirror can have calls before the corresponding daily shard lands.
    // Use the exact days that priced the headline, already scoped and
    // gateway-adjusted, including dates missing from the historical cache.
    for (const day of cacheDaysForPeriod ?? []) {
      if (day.date >= historyStartStr && day.date < todayStr) history.set(day.date, day)
    }
    reconciledHistory = [...history.values()].sort((a, b) => a.date.localeCompare(b.date))
    dailyHistory = dailyEntriesToHistory(reconciledHistory)
  } else {
    const freshHistory = [...aggregateProjectsIntoDays(scanProjects), ...(todayAllDays ?? [])]
      .filter(day => day.date >= historyStartStr && day.date <= todayStr)
    dailyHistory = dailyEntriesToHistory(overlayProviderDaySlices(allCacheDays, freshHistory, pf))
  }

  const home = homedir()
  const friendlyFromPath = (path: string | undefined, fallback: string): string => {
    if (!path) return fallback
    if (path === home || path === home + '/') return 'Home'
    return path.split('/').filter(Boolean).pop() || fallback
  }
  const friendlyProject = (p: ProjectSummary) => friendlyFromPath(p.projectPath || p.project, p.project)

  // Project totals come from the SAME day set as the headline when a cache
  // day set exists, so carried days count here too. Join is by case-preserving
  // abs-cwd identity, not provider slug: same cwd coalesces once; distinct cwd
  // with the same basename stays distinct. Explicit known cache paths never
  // fold into each other; pathless cache attaches only when cache+live agree
  // on one identity. Ambiguous pathless cache stays at the legacy slug and is
  // authoritative for matching live rows of that slug. Cost is per-contributor
  // (cache ?? live) otherwise. Days recorded before the projects rollup existed
  // have totals but no project split, so this list can sum to less than the
  // headline — an honest gap.
  currentData.projects = buildPayloadProjects(scanProjects, cacheDaysForPeriod, home, sessionCountCacheDays)

  const effMap = aggregateModelEfficiency(scanProjects)
  currentData.modelEfficiency = [...effMap.entries()].map(([name, eff]) => ({
    name,
    costPerEdit: eff.costPerEditUSD,
    oneShotRate: eff.oneShotRate,
  }))

  const retryTax = buildRetryTax(effMap.values())

  const foldedRows = foldedSessionRows(mergeProjectSplits(scanProjects))
  // Equal-cost rows can arrive in different orders from the live scan and
  // mirror. Resolve ties before the cutoff without reordering session reports.
  const ranked = [...foldedRows].sort((a, b) =>
    (b.cost + b.savingsUSD) - (a.cost + a.savingsUSD) ||
    b.startedAt.localeCompare(a.startedAt) || a.sessionId.localeCompare(b.sessionId) ||
    a.provider.localeCompare(b.provider) || (a.device?.id ?? '').localeCompare(b.device?.id ?? ''))
  currentData.topSessions = ranked.slice(0, 5).map(row => ({
    project: friendlyProject(row.summary),
    cost: row.cost,
    savingsUSD: row.savingsUSD,
    calls: row.calls,
    date: row.startedAt?.split('T')[0] ?? '',
    // Drill-through identity (additive): provider + id let the desktop open
    // the exact session even when another provider reuses the id or title.
    // `projectKey` is the RAW session project (the sessions-list row key);
    // `project` above stays the friendly display name.
    sessionId: row.sessionId,
    provider: row.provider,
    projectKey: row.project,
    ...(row.device ? { device: row.device } : {}),
    ...(row.account ? { account: row.account } : {}),
  }))

  // PULL REQUESTS + BRANCHES (all-provider path only). Both are session-layer
  // aggregations over the surviving-session parse, so carried history cannot
  // contribute — expected and fine. PR links and per-turn git branches are
  // captured natively by Claude or correlated from any provider's saved session
  // through explicit references, exact launcher prompts, or unambiguous cwds.
  // Set only when non-empty so the payload omits them (and the app renders its
  // quiet empty state) whenever there is nothing to show. Excluded on the
  // Claude-config-scoped path (which replaces scanProjects with one config's
  // sessions) so this stays the genuine unscoped all-provider aggregation.
  if (isAllProviders && !effectivelyScoped) {
    // One pass yields both rows and totals, so they never disagree.
    const { rows: prRows, totals: prTotals } = buildPrAttribution(mergeProjectSplits(scanProjects))
    if (prRows.length > 0) {
      currentData.pullRequests = {
        // PRs are user-auditable spend records, so never collapse the tail into
        // an opaque "Other" bucket. The desktop list scrolls with the page.
        rows: prRows,
        distinctCost: prTotals.cost,
        distinctSessions: prTotals.sessions,
        attributedCost: prTotals.attributedCost,
        unattributedCost: prTotals.unattributedCost,
        ...(prTotals.subagentSessions > 0 ? { subagentSessions: prTotals.subagentSessions } : {}),
      }
    }
    const branchRows = aggregateByBranch(scanProjects)
    if (branchRows.length > 0) currentData.byBranch = branchRows.slice(0, TOP_BRANCHES)
  }
  const identities = identitySplit(scanProjects)
  if (identities) currentData.identities = identities

  // Routing waste: find cheapest reliable model (≥90% 1-shot, ≥5 edits),
  // then compute how much each pricier model overpaid.
  const reliableModels = [...effMap.values()]
    .filter(m => m.oneShotRate !== null && m.oneShotRate >= 90 && m.editTurns >= 5
      && (m.costPerEditUSD ?? 0) >= 0.01)
    .sort((a, b) => (a.costPerEditUSD ?? Infinity) - (b.costPerEditUSD ?? Infinity))
  const baseline = reliableModels[0]
  const routingWasteByModel = baseline
    ? [...effMap.values()]
        .filter(m => m.model !== baseline.model && m.editTurns > 0 && (m.costPerEditUSD ?? 0) > (baseline.costPerEditUSD ?? 0))
        .map(m => {
          const counterfactual = m.editTurns * (baseline.costPerEditUSD ?? 0)
          return {
            name: m.model,
            costPerEdit: m.costPerEditUSD ?? 0,
            editTurns: m.editTurns,
            actualUSD: m.editCostUSD,
            counterfactualUSD: counterfactual,
            savingsUSD: m.editCostUSD - counterfactual,
          }
        })
        .filter(m => m.savingsUSD > 0)
        .sort((a, b) => b.savingsUSD - a.savingsUSD)
    : []
  const routingWaste = {
    totalSavingsUSD: routingWasteByModel.reduce((s, m) => s + m.savingsUSD, 0),
    baselineModel: baseline?.model ?? '',
    baselineCostPerEdit: baseline?.costPerEditUSD ?? 0,
    byModel: routingWasteByModel.slice(0, 5),
  }

  const breakdowns: BreakdownArrays = (() => {
    const toolMap: Record<string, number> = Object.create(null)
    const skillMap: Record<string, { turns: number; cost: number }> = Object.create(null)
    const subagentMap: Record<string, { calls: number; cost: number }> = Object.create(null)
    const ompSubagentMap = new Map<string, {
      agentName: string
      model: string
      startedAt: string
      calls: number
      cost: number
      inputTokens: number
      outputTokens: number
      cacheReadTokens: number
      cacheWriteTokens: number
    }>()
    const mcpMap: Record<string, number> = Object.create(null)
    // Local-model savings rollup: avoided spend (cost forced to $0, baseline
    // recorded) grouped by model and provider. Mirrors the per-call savingsUSD
    // that applyLocalModelSavings stamps in the parser.
    const savingsByModel = new Map<string, { calls: number; actualUSD: number; savingsUSD: number; baselineModel: string; inputTokens: number; outputTokens: number }>()
    const savingsByProvider = new Map<string, { calls: number; savingsUSD: number }>()
    let totalSavings = 0
    let totalSavingsCalls = 0
    for (const p of scanProjects) for (const s of p.sessions) {
      for (const [t, d] of Object.entries(s.toolBreakdown)) { if (!t.startsWith('lang:')) toolMap[t] = (ownValue(toolMap, t) ?? 0) + d.calls }
      for (const [sk, d] of Object.entries(s.skillBreakdown)) { const e = ownValue(skillMap, sk) ?? { turns: 0, cost: 0 }; e.turns += d.turns; e.cost += d.costUSD; skillMap[sk] = e }
      for (const [sa, d] of Object.entries(s.subagentBreakdown)) { const e = ownValue(subagentMap, sa) ?? { calls: 0, cost: 0 }; e.calls += d.calls; e.cost += d.costUSD; subagentMap[sa] = e }
      if (s.agentName && s.turns.some(turn => turn.assistantCalls.some(call => call.provider === 'omp'))) {
        const calls = s.turns.flatMap(turn => turn.assistantCalls)
        const models = Array.from(new Set(calls.map(call => call.model))).sort()
        const model = models.join(', ') || 'unknown'
        const startedAt = s.agentStartedAt ?? s.firstTimestamp
        const key = `${s.agentName}\u0000${model}\u0000${startedAt}`
        const entry = ompSubagentMap.get(key) ?? {
          agentName: s.agentName,
          model,
          startedAt,
          calls: 0,
          cost: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        }
        entry.calls += s.apiCalls
        entry.cost += s.totalCostUSD
        entry.inputTokens += s.totalInputTokens
        entry.outputTokens += s.totalOutputTokens
        entry.cacheReadTokens += s.totalCacheReadTokens
        entry.cacheWriteTokens += s.totalCacheWriteTokens
        ompSubagentMap.set(key, entry)
      }
      for (const [m, d] of Object.entries(s.mcpBreakdown)) { mcpMap[m] = (ownValue(mcpMap, m) ?? 0) + d.calls }
      for (const turn of s.turns) for (const call of turn.assistantCalls) {
        if (!call.savingsUSD || call.savingsUSD <= 0) continue
        // Saved DOLLARS/tokens keep every call, but the `calls` figures are
        // request counts: a supplementary accounting call (copilot rollup /
        // paired store row) can carry configured model-savings too and must
        // not count as a request.
        const callWeight = behavioralCallWeight(call)
        totalSavings += call.savingsUSD
        totalSavingsCalls += callWeight
        const modelKey = modelRowKey(call.model, call.route)
        const acc = savingsByModel.get(modelKey) ?? { calls: 0, actualUSD: 0, savingsUSD: 0, baselineModel: call.savingsBaselineModel ?? '', inputTokens: 0, outputTokens: 0 }
        acc.calls += callWeight
        acc.actualUSD += call.costUSD
        acc.savingsUSD += call.savingsUSD
        acc.baselineModel = acc.baselineModel || (call.savingsBaselineModel ?? '')
        acc.inputTokens += call.usage.inputTokens
        acc.outputTokens += callBillableOutputTokens(call)
        savingsByModel.set(modelKey, acc)
        const provAcc = savingsByProvider.get(call.provider) ?? { calls: 0, savingsUSD: 0 }
        provAcc.calls += callWeight
        provAcc.savingsUSD += call.savingsUSD
        savingsByProvider.set(call.provider, provAcc)
      }
    }
    const localModelSavings = {
      totalUSD: totalSavings,
      calls: totalSavingsCalls,
      byModel: Array.from(savingsByModel.entries()).sort(([, a], [, b]) => b.savingsUSD - a.savingsUSD).slice(0, 5).map(([name, d]) => ({ name, ...d })),
      byProvider: Array.from(savingsByProvider.entries()).sort(([, a], [, b]) => b.savingsUSD - a.savingsUSD).slice(0, 5).map(([name, d]) => ({ name, ...d })),
    }
    const subagents: SubagentRow[] = [
      ...Object.entries(subagentMap).map(([name, d]) => ({ name, ...d })),
      ...Array.from(ompSubagentMap.values()).map(entry => ({
        name: entry.agentName,
        ...entry,
        totalTokens: entry.inputTokens + entry.outputTokens + entry.cacheReadTokens + entry.cacheWriteTokens,
      })),
    ]
    return {
      // Telemetry-only inputs: the model x task cross and session lengths, which
      // the payload itself does not carry. Bucketed inside the snapshot builder.
      telemetry: {
        modelTasks: aggregateModelTaskTurns(scanProjects),
        sessionMinutes: sessionDurationMinutes(scanProjects),
      },
      tools: Object.entries(toolMap).sort(([, a], [, b]) => b - a).slice(0, 10).map(([name, calls]) => ({ name, calls })),
      skills: Object.entries(skillMap).sort(([, a], [, b]) => b.cost - a.cost).slice(0, 10).map(([name, d]) => ({ name, ...d })),
      subagents: subagents.sort((a, b) => b.cost - a.cost || (b.totalTokens ?? 0) - (a.totalTokens ?? 0)),
      mcpServers: Object.entries(mcpMap).sort(([, a], [, b]) => b - a).slice(0, 10).map(([name, calls]) => ({ name, calls })),
      localModelSavings,
    }
  })()

  const optimize = opts.optimize === false ? null : await scanAndDetect(scanProjects, scanRange, opts.provider)
  const granularRange = opts.daysSelection?.range ?? scanRange
  const granularHistory = opts.timeline === false ? undefined : buildGranularHistory(scanProjects, granularRange)
  // `stale` keeps its original meaning: a read-only serve that could not see
  // real files. A first paint is incomplete for a different reason (files
  // deliberately sequenced behind it) and reports that through `hydration`
  // instead, so the two are never conflated.
  const partialFirstPaint = hydration?.deferredForFirstPaint === true
  const stale = hydration?.complete === false && !partialFirstPaint ? true : undefined
  const payload = buildMenubarPayload(currentData, providers, optimize, dailyHistory, retryTax, routingWaste, breakdowns, claudeConfigs, granularHistory, stale, hydrationStateFor(hydration))
  if (accountUsage) payload.current.accountUsage = accountUsage
  const speeds = combinedSpeedUsage(modelRows)
  if (speeds) payload.current.speedBreakdown = speeds
  // Only the exact desktop report scope may share these already-built facts.
  // Do not truncate: a missing field asks the consumer to load independently.
  const canShareScope = opts.desktopReports === true && process.env['CODEBURN_DESKTOP_REPORTS'] === '1' &&
    process.env[SERVE_HYDRATION_ENV] === '1' && hydration?.complete === true && !stale &&
    scanMatchesUnfiltered && !gatewayIncludedInTotals() && pf === 'all' &&
    !(opts.project?.length || opts.exclude?.length || opts.accounts?.length || opts.daysSelection || opts.identity || opts.claudeConfigSourceId) &&
    opts.optimize === false && opts.timeline === false &&
    (!opts.devices || (opts.devices.length === 1 && ['all', 'local'].includes(opts.devices[0]!.toLowerCase())))
  const exactScope = scanRange.start.getTime() === periodInfo.range.start.getTime() &&
    scanRange.end.getTime() === periodInfo.range.end.getTime()
  const todayScope = scanRange.start.getTime() === todayStart.getTime() &&
    scanRange.end.getTime() >= todayStart.getTime() && scanRange.end.getTime() <= periodInfo.range.end.getTime() &&
    toDateString(scanRange.end) === todayStr && periodInfo.range.start.getTime() === todayStart.getTime() &&
    toDateString(periodInfo.range.end) === todayStr
  if (canShareScope && (exactScope || todayScope)) {
    if (exactScope) {
      const modelsJson = renderModelsJson(modelRows.filter(row => row.costUSD >= 0 || row.savingsUSD >= 0))
      const models = JSON.parse(modelsJson) as unknown[]
      if (models.length <= 1000 && Buffer.byteLength(JSON.stringify(models)) <= 1024 * 1024) payload.desktopModels = models
      const flow = aggregateSpendFlow(periodInfo.range, scanProjects)
      const flowJson = JSON.stringify(flow)
      if (Buffer.byteLength(flowJson) <= 1024 * 1024) payload.desktopSpendFlow = flow

      // The explicit all-device scope has identical account, device and
      // folding semantics in the three desktop detail commands. Today has a
      // moving cutoff and must always take the independent path.
      const slot = desktopHistory.getStore()
      if (slot && opts.devices?.[0] === 'all' && !todayScope) {
        const sessions = JSON.stringify(foldedRows, (key, value) => key === 'summary' ? undefined : value, 2)
        slot.reports = {
          sessions: Buffer.byteLength(sessions) <= 4 * 1024 * 1024 ? sessions : undefined,
          models: payload.desktopModels ? modelsJson : undefined,
          spend: payload.desktopSpendFlow ? flowJson : undefined,
        }
      }
    }
    const sessions = foldedRows.map(row => safeDesktopSession(row, reportConfig.harnessAccountFallback === true))
    if (Buffer.byteLength(JSON.stringify(sessions)) <= 4 * 1024 * 1024) {
      payload.desktopSessions = sessions
      if (todayScope) payload.desktopSessionsAsOf = scanRange.end.toISOString()
    }
  }
  // A wider already-parsed range may also seed today's list, but each session
  // must first be clipped at call level before its parent/child totals are folded.
  const todayCutoff = todayScope ? scanRange.end : todayRange.end
  // An aggregate-only legacy session has no calls from which to reconstruct a
  // day slice; an unknown span is equally unsuitable for a complete preview.
  const todaySliceSafe = todayScope || !scanProjects.some(project => project.sessions.some(session => {
    if (session.turns.length) return false
    const first = Date.parse(session.firstTimestamp)
    const last = Date.parse(session.lastTimestamp)
    return !Number.isFinite(first) || !Number.isFinite(last) || (first <= todayCutoff.getTime() && last >= todayStart.getTime())
  }))
  // A broad multi-device scan may have deduplicated copies before the today
  // slice; another copy could win only within today, so do not infer it here.
  const safeDeviceSlice = todayScope || !opts.devices || (opts.devices.length === 1 && opts.devices[0]!.toLowerCase() === 'local')
  if (canShareScope && safeDeviceSlice && todaySliceSafe && scanRange.start.getTime() <= todayStart.getTime() && scanRange.end.getTime() >= todayCutoff.getTime()) {
    const todayProjects = todayScope ? scanProjects : filterProjectsByDateRange(scanProjects, { start: todayStart, end: todayCutoff })
    const rows = (todayScope ? foldedRows : foldedSessionRows(mergeProjectSplits(todayProjects)))
      .map(row => safeDesktopSession(row, reportConfig.harnessAccountFallback === true))
    if (Buffer.byteLength(JSON.stringify(rows)) <= 4 * 1024 * 1024) {
      payload.desktopTodaySessions = rows
      payload.desktopTodaySessionsAsOf = todayCutoff.toISOString()
    }
  }
  // Deliberately NOT derived from this payload's own history: that is narrowed
  // by the period, which made the same pill read a different number on every
  // tab. Emitted only from the all-provider path, whose cache and today set are
  // already the whole machine's: a provider-scoped render must not scan
  // unrelated providers just to count days, so it omits the field and consumers
  // keep the last one they were given.
  if (durablePeriodTotals) payload.periodTotals = durablePeriodTotals
  if (isAllProviders) {
    payload.streak = activityStreak(
      reconciledHistory ?? [...getDaysInRange(cache, historyStartStr, yesterdayStr), ...(await getTodayAllDays()).filter(d => d.date === todayStr)],
      now,
    )
  }
  // Plugin socket: add-only sections from loaded plugins (empty socket by
  // default, so the payload is byte-identical without plugins installed).
  const pluginSections = await pluginPayloadSections(await loadPlugins())
  if (Object.keys(pluginSections).length > 0) payload.plugins = pluginSections
  // Add-only live-session block. Its own disk pass is independent of the
  // aggregation above, so a failure here must leave the rest of the payload
  // intact rather than blank the menubar.
  const liveSessions = await collectLiveSessions().catch(() => null)
  if (liveSessions) payload.liveSessions = liveSessions

  // Multi-device / multi-account catalog metadata (add-only).
  const catalogStore = opts.mirrorStore ?? new MirrorStore()
  const [catalogMeta, catalogMirrorIds, catalogAccountLog] = await Promise.all([
    catalogStore.readDevicesMeta().catch(() => ({ version: 1 as const, updatedAt: '', devices: {} as Record<string, { name?: string; online?: boolean; lastSyncAt?: string; accounts?: AccountRef[] }> })),
    catalogStore.listDeviceIds().catch(() => [] as string[]),
    readAccountLog().catch(() => null),
  ])
  const localDevId = opts.localDevice?.id ?? 'local'
  const localDevName = opts.localDevice?.name ?? hostname()
  const seenDevices = new Map<string, { id: string; name: string; local: boolean; online?: boolean; lastSyncAt?: string }>()
  seenDevices.set(localDevId, { id: localDevId, name: localDevName, local: true, online: true })
  for (const [id, info] of Object.entries(catalogMeta.devices)) {
    if (id !== localDevId && !catalogMirrorIds.includes(id)) continue
    if (id === localDevId) {
      seenDevices.set(id, { id, name: info.name || localDevName, local: true, online: true, ...(info.lastSyncAt ? { lastSyncAt: info.lastSyncAt } : {}) })
      continue
    }
    seenDevices.set(id, {
      id,
      name: info.name || id,
      local: false,
      ...(typeof info.online === 'boolean' ? { online: info.online } : {}),
      ...(info.lastSyncAt ? { lastSyncAt: info.lastSyncAt } : {}),
    })
  }
  for (const id of catalogMirrorIds) {
    if (!seenDevices.has(id)) {
      seenDevices.set(id, { id, name: id, local: false })
    }
  }
  const deviceList = [...seenDevices.values()]
  const hasActiveDeviceFilter = Boolean(opts.devices && opts.devices.length > 0)
  const hasActiveAccountFilter = Boolean(opts.accounts && opts.accounts.length > 0)
  if (deviceList.length > 1 || hasActiveDeviceFilter) {
    payload.availableDevices = deviceList
  }

  if (accountChoices) {
    payload.availableAccounts = accountChoices
  } else {
    const accountsById = new Map<string, AccountRef>()
    const rememberAccount = (acc: AccountRef | undefined): void => {
      if (!acc || !acc.id) return
      const prev = accountsById.get(acc.id)
      if (!prev || (!prev.label && acc.label) || (!prev.plan && acc.plan)) {
        accountsById.set(acc.id, { ...prev, ...acc })
      }
    }
    for (const p of scanProjects) {
      for (const s of p.sessions) {
        rememberAccount(s.account)
        for (const turn of s.turns) for (const call of turn.assistantCalls) rememberAccount(call.account)
      }
    }
    for (const [deviceId, info] of Object.entries(catalogMeta.devices)) {
      for (const acc of info.accounts ?? []) {
        if (acc.id !== `${acc.provider}-unidentified-${deviceId}`) rememberAccount(acc)
      }
    }
    if (catalogAccountLog) {
      for (const entry of catalogAccountLog.entries) {
        rememberAccount({
          id: entry.accountId,
          provider: entry.provider,
          label: entry.label || entry.accountId,
          ...(entry.plan ? { plan: entry.plan } : {}),
        })
      }
    }
    const catalogConfig = await readConfig().catch(() => ({} as CodeburnConfig))
    if (catalogConfig.harnessAccountFallback === true) {
      for (const account of (cache as DailyCache & { harnessAccounts?: AccountRef[] }).harnessAccounts ?? []) rememberAccount(account)
      for (const day of cache?.days ?? []) for (const id of Object.keys(day.byAccount ?? {})) {
        if (id.startsWith('harness:')) rememberAccount(harnessAccount(id.slice('harness:'.length)))
      }
      if (hasActiveAccountFilter) {
        const { accounts: _accounts, ...catalogScope } = scopePassThrough
        const unfiltered = await parseAllSessions(periodInfo.range, pf, { includeAggregateOnly: true, ...catalogScope })
        for (const project of fp(unfiltered)) for (const session of project.sessions) {
          if (session.account?.id.startsWith('harness:')) rememberAccount(session.account)
          for (const turn of session.turns) for (const call of turn.assistantCalls) if (call.account?.id.startsWith('harness:')) rememberAccount(call.account)
        }
      }
    }
    for (const device of deviceList) {
      const id = antigravityFallbackId(catalogConfig, device.id)
      if (id) rememberAccount({ id, provider: 'antigravity', label: catalogConfig.accountAliases?.[id]?.trim() || 'Antigravity' })
    }
    for (const rule of catalogConfig.accountRules ?? []) {
      if (rule.id?.trim() && rule.id !== ACCOUNT_UNATTRIBUTED && rule.provider?.trim() && (!rule.deviceId || seenDevices.has(rule.deviceId))) {
        rememberAccount({ id: rule.id, provider: rule.provider, label: catalogConfig.accountAliases?.[rule.id]?.trim() || rule.label || rule.id, ...(rule.plan ? { plan: rule.plan } : {}) })
      }
    }
    for (const [deviceId, providers] of Object.entries(catalogConfig.deviceDefaultAccounts ?? {})) {
      if (!seenDevices.has(deviceId)) continue
      for (const [provider, value] of Object.entries(providers)) {
        const id = value?.trim()
        if (id && id !== ACCOUNT_UNATTRIBUTED && provider.trim()) rememberAccount({ id, provider, label: catalogConfig.accountAliases?.[id]?.trim() || id })
      }
    }
    for (const rule of catalogConfig.accountBackfillRules ?? []) {
      if (rule.id?.trim() && rule.id !== 'unattributed' && rule.deviceId && rule.provider && rule.from && rule.until) {
        rememberAccount({ id: rule.id, provider: rule.provider, label: catalogConfig.accountAliases?.[rule.id]?.trim() || rule.label || rule.id })
      }
    }
    if (catalogConfig.singleAccountProviders) {
      for (const account of new SingleAccountPolicy(catalogConfig).accounts()) rememberAccount(account)
    }
    if (accountsById.size > 1 || hasActiveAccountFilter || hasActiveDeviceFilter || (deviceList.length > 1 && accountsById.size > 0) || [...accountsById.keys()].some(id => id.startsWith('harness:'))) {
      payload.availableAccounts = [...accountsById.values()]
    }
  }
  if (hasActiveDeviceFilter || hasActiveAccountFilter) {
    payload.activeFilter = {
      ...(hasActiveDeviceFilter ? { devices: opts.devices } : {}),
      ...(hasActiveAccountFilter ? { accounts: opts.accounts } : {}),
    }
  }

  return payload
}
