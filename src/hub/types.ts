import { createHash } from 'crypto'

import type { CategoryDayStats, DailyEntry, DayStatsSlice, ModelDayStats, ProjectDayStats } from '../daily-cache.js'
import type {
  AccountRef,
  ClassifiedTurn,
  DeviceRef,
  ParsedApiCall,
  SessionSummary,
  TaskCategory,
  TokenUsage,
  ToolCall,
} from '../types.js'

export type DeviceRegistration = {
  id: string
  name: string
  fingerprint?: string
  callbackUrl?: string
  registeredAt: string
  lastSyncAt?: string
  online?: boolean
  accounts?: AccountRef[]
}

export type YieldSessionRecord = {
  sessionId: string
  deviceId: string
  provider: string
  accountId?: string
  project: string
  date: string
  costUSD: number
  commits: number
  reverted: boolean
  abandoned: boolean
  linesAdded?: number
  linesRemoved?: number
  updatedAt: string
}

export type OptimizeFindingRecord = {
  id: string
  kind: 'waste' | 'revert' | 'abandoned' | 'fix' | 'routing' | 'other'
  title: string
  summary: string
  costUSD?: number
  savingsUSD?: number
  provider?: string
  project?: string
  accountId?: string
  sessionId?: string
  device: DeviceRef
  local?: boolean
  computedAt: string
}

export type QuotaWindowRecord = {
  label: string
  percent: number
  resetsAt: string | null
}

export type QuotaSnapshotRecord = {
  provider: string
  accountId: string
  accountLabel: string
  deviceId: string
  deviceName?: string
  /** All devices that reported this deduplicated (provider, accountId) quota. */
  deviceIds?: string[]
  connection: 'connected' | 'disconnected' | 'keychainUnchecked' | 'accessDenied' | 'loading' | 'stale' | 'transientFailure' | 'terminalFailure'
  primary: QuotaWindowRecord | null
  details: QuotaWindowRecord[]
  planLabel: string | null
  footerLines?: string[]
  source?: string
  percentUnit?: 'fraction'
  rateLimited?: boolean
  connectable?: boolean
  stale?: boolean
  updatedAt: string
}

export type WidgetQuotaEntry = {
  agent: 'codex' | 'zcode' | 'antigravity'
  accountId: string
  accountLabel: string
  deviceId: string
  deviceName?: string
  /** All devices sharing this account's quota so device filtering never drops shared accounts. */
  deviceIds?: string[]
  updatedAt: string
  stale?: boolean
  planLabel?: string | null
  windows: QuotaWindowRecord[]
}

export type WidgetQuotaSnapshot = {
  updatedAt: string
  entries: WidgetQuotaEntry[]
}

export type SyncedSessionRecord = SessionSummary & {
  updatedAt: string
}

export type SyncPushRequest = {
  device: DeviceRef
  cursor?: string
  callbackUrl?: string
  sessions?: SyncedSessionRecord[]
  dailyEntries?: DailyEntry[]
  yieldRecords?: YieldSessionRecord[]
  optimizeFindings?: OptimizeFindingRecord[]
  quotaSnapshots?: QuotaSnapshotRecord[]
  accounts?: AccountRef[]
}

export type RemoteMirrorBundle = {
  device: DeviceRef
  sessionsByMonth: Record<string, SyncedSessionRecord[]>
  dailyEntries: DailyEntry[]
  yieldRecords: YieldSessionRecord[]
  optimizeFindings: OptimizeFindingRecord[]
  quotaSnapshots: QuotaSnapshotRecord[]
  cursor: string
}

export type SyncPullResponse = {
  serverTime: string
  devices: DeviceRegistration[]
  bundles: RemoteMirrorBundle[]
  cursors: Record<string, string>
}

export type DevicesMeta = {
  version: 1
  updatedAt: string
  devices: Record<string, DeviceRegistration>
  cursors: Record<string, string>
}

const VALID_CATEGORIES = new Set<TaskCategory>([
  'coding',
  'debugging',
  'feature',
  'refactoring',
  'testing',
  'exploration',
  'planning',
  'delegation',
  'git',
  'build/deploy',
  'conversation',
  'brainstorming',
  'general',
])

const VALID_OPTIMIZE_KINDS = new Set<OptimizeFindingRecord['kind']>([
  'waste',
  'revert',
  'abandoned',
  'fix',
  'routing',
  'other',
])

const VALID_QUOTA_CONNECTIONS = new Set<QuotaSnapshotRecord['connection']>([
  'connected',
  'disconnected',
  'keychainUnchecked',
  'accessDenied',
  'loading',
  'stale',
  'transientFailure',
  'terminalFailure',
])

const SENSITIVE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bAIza[A-Za-z0-9_-]{12,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|oauth[_-]?token|auth[_-]?token|sync[_-]?token|secret|password|passwd|authorization)\s*[:=]\s*["']?[^\s"',;]+["']?/gi,
  /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g,
]

const PROMPT_LIKE_PROJECT_RE =
  /(?:[\r\n\t]|diff --git|@@\s*-\d+|\b(?:please|can you|could you|help me|fix the|write a|implement the|explain why|refactor this|select\s+.+\s+from|curl\s+-|export\s+[A-Z0-9_]+=)\b|[?!;]{1,})/i

function finiteNum(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function safeTimestamp(value: unknown, fallback = ''): string {
  return typeof value === 'string' && value.length <= 40 && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value)) ? value : fallback
}

function safeStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 8)
}

/**
 * Redact API keys, OAuth/Bearer tokens, JWTs, passwords, and PEM blocks from
 * any free-text metadata or error string before logging or persisting.
 */
export function redactSensitiveText(value: unknown, maxLen = 240): string {
  if (typeof value !== 'string') return ''
  let text = value.replace(/[\r\n\t]+/g, ' ').trim()
  for (const pattern of SENSITIVE_PATTERNS) {
    text = text.replace(pattern, '[REDACTED]')
  }
  if (text.length > maxLen) {
    text = text.slice(0, maxLen)
  }
  return text
}

function containsSensitiveMaterial(text: string): boolean {
  for (const pattern of SENSITIVE_PATTERNS) {
    pattern.lastIndex = 0
    if (pattern.test(text)) return true
  }
  return false
}

/**
 * Sanitize project identifiers so prompt bodies (e.g., Devin's unsummarized
 * `firstPrompt` fallback when `workingDirectory` is absent) or credentials can
 * never leak into sync payloads or mirror files.
 */
export function sanitizeProjectName(
  value: unknown,
  opts?: { promptTexts?: readonly string[]; title?: string; hasWorkingDirectory?: boolean },
): string {
  if (typeof value !== 'string') return 'unknown'
  const raw = value.trim()
  if (!raw) return 'unknown'

  // Never allow a project label that matches a known user prompt or untrusted title fallback
  if (opts?.promptTexts?.some(p => p && p.trim() === raw)) {
    return `project-${shortHash(raw)}`
  }
  if (opts?.hasWorkingDirectory === false && opts.title && opts.title.trim() === raw) {
    return `project-${shortHash(raw)}`
  }

  // Block credentials, multi-line text, diffs, or natural-language sentences
  const words = raw.split(/\s+/).filter(Boolean)
  if (
    raw.length > 80 ||
    words.length >= 5 ||
    containsSensitiveMaterial(raw) ||
    PROMPT_LIKE_PROJECT_RE.test(raw)
  ) {
    return `project-${shortHash(raw)}`
  }

  return raw
}

export function sanitizeDeviceRef(device: unknown, fallbackId?: string): DeviceRef {
  const rec = device && typeof device === 'object' ? (device as Partial<DeviceRef>) : {}
  const id = safeStr(rec.id, fallbackId ?? '').trim() || (fallbackId ?? 'unknown')
  const name = redactSensitiveText(rec.name ?? id, 80) || id
  return { id, name }
}

export function sanitizeAccountRef(account: unknown): AccountRef | undefined {
  if (!account || typeof account !== 'object') return undefined
  const rec = account as Partial<AccountRef>
  const id = redactSensitiveText(rec.id, 80)
  const provider = redactSensitiveText(rec.provider, 40)
  if (!id || !provider) return undefined
  const label = redactSensitiveText(rec.label ?? id, 80) || id
  const plan = typeof rec.plan === 'string' ? redactSensitiveText(rec.plan, 60) : undefined
  return {
    id,
    provider,
    label,
    ...(plan ? { plan } : {}),
  }
}

function sanitizeTokenUsage(raw: unknown): TokenUsage {
  const u = raw && typeof raw === 'object' ? (raw as Partial<TokenUsage>) : {}
  return {
    inputTokens: Math.max(0, finiteNum(u.inputTokens)),
    outputTokens: Math.max(0, finiteNum(u.outputTokens)),
    cacheCreationInputTokens: Math.max(0, finiteNum(u.cacheCreationInputTokens)),
    cacheReadInputTokens: Math.max(0, finiteNum(u.cacheReadInputTokens)),
    cachedInputTokens: Math.max(0, finiteNum(u.cachedInputTokens)),
    reasoningTokens: Math.max(0, finiteNum(u.reasoningTokens)),
    webSearchRequests: Math.max(0, finiteNum(u.webSearchRequests)),
  }
}

function sanitizeStringList(raw: unknown, maxItems = 200, maxLen = 80): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const clean = redactSensitiveText(item, maxLen)
    if (clean) out.push(clean)
    if (out.length >= maxItems) break
  }
  return out
}

function sanitizeToolSequence(raw: unknown): ToolCall[][] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ToolCall[][] = []
  for (const step of raw) {
    if (!Array.isArray(step)) continue
    const cleanStep: ToolCall[] = []
    for (const tc of step) {
      if (!tc || typeof tc !== 'object') continue
      const rec = tc as Partial<ToolCall>
      const tool = redactSensitiveText(rec.tool, 80)
      if (!tool) continue
      const file = typeof rec.file === 'string' && !containsSensitiveMaterial(rec.file)
        ? rec.file.replace(/[\r\n\t]+/g, '').trim().slice(0, 200)
        : undefined
      // Never sync raw bash command arguments
      cleanStep.push({ tool, ...(file ? { file } : {}) })
    }
    if (cleanStep.length > 0) out.push(cleanStep)
  }
  return out.length > 0 ? out : undefined
}

function sanitizeParsedApiCall(raw: unknown): ParsedApiCall | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Partial<ParsedApiCall>
  const account = sanitizeAccountRef(c.account)
  const safeCallAccount = account && (
    ((c.provider === 'codex' || c.provider === 'zcode') && account.provider === c.provider && (account.id === 'unknown' || account.id === 'unattributed' || new RegExp(`^${c.provider}-[0-9a-f]{12}$`).test(account.id))) ||
    (c.provider === 'hermes' && (
    (c.hermesBillingChannel === 'openai-codex' && account.provider === 'codex' && /^codex-[0-9a-f]{12}$/.test(account.id)) ||
    (c.hermesBillingChannel === 'zai' && account.provider === 'zcode' && /^zcode-[0-9a-f]{12}$/.test(account.id)) ||
    (account.provider === 'hermes' && account.id === 'unattributed')))
  ) ? { id: account.id, provider: account.provider, label: account.id === 'unattributed' || account.id === 'unknown' ? account.id : account.id.slice(0, 12) } : undefined
  const speed = c.speed === 'fast' || c.speed === 'flex' || c.speed === 'ultrafast' ? c.speed : 'standard'
  const toolSequence = sanitizeToolSequence(c.toolSequence)
  const clean: ParsedApiCall = {
    provider: redactSensitiveText(c.provider, 40),
    ...(c.provider === 'pi' && c.billingChannel === 'openai-codex' ? { billingChannel: 'openai-codex' as const } : {}),
    ...(c.provider === 'opencode' && c.billingChannel === 'opencode-free' && c.costUSD === 0 && typeof c.model === 'string' && c.model.endsWith('-free') ? { billingChannel: 'opencode-free' as const } : {}),
    ...(c.provider === 'opencode' && c.billingChannel === 'local' ? { billingChannel: 'local' as const } : {}),
    ...(c.provider === 'hermes' && (c.hermesBillingChannel === 'zai' || c.hermesBillingChannel === 'openai-codex') ? { hermesBillingChannel: c.hermesBillingChannel } : {}),
    ...(safeCallAccount ? { account: safeCallAccount } : {}),
    model: redactSensitiveText(c.model, 100),
    usage: sanitizeTokenUsage(c.usage),
    costUSD: finiteNum(c.costUSD),
    tools: sanitizeStringList(c.tools),
    mcpTools: sanitizeStringList(c.mcpTools),
    skills: sanitizeStringList(c.skills),
    subagentTypes: sanitizeStringList(c.subagentTypes),
    hasAgentSpawn: Boolean(c.hasAgentSpawn),
    hasPlanMode: Boolean(c.hasPlanMode),
    speed,
    timestamp: safeTimestamp(c.timestamp),
    // Privacy redline: never sync raw bash command arguments
    bashCommands: [],
    deduplicationKey: redactSensitiveText(c.deduplicationKey, 160),
    ...(typeof c.cacheCreationOneHourTokens === 'number' && Number.isFinite(c.cacheCreationOneHourTokens)
      ? { cacheCreationOneHourTokens: c.cacheCreationOneHourTokens }
      : {}),
    ...(toolSequence ? { toolSequence } : {}),
    ...(typeof c.savingsUSD === 'number' && Number.isFinite(c.savingsUSD) ? { savingsUSD: c.savingsUSD } : {}),
    ...(typeof c.savingsBaselineModel === 'string'
      ? { savingsBaselineModel: redactSensitiveText(c.savingsBaselineModel, 100) }
      : {}),
    ...(typeof c.isLocalSavings === 'boolean' ? { isLocalSavings: c.isLocalSavings } : {}),
    ...(typeof c.isEstimated === 'boolean' ? { isEstimated: c.isEstimated } : {}),
    ...(typeof c.estimatedCostUSD === 'number' && Number.isFinite(c.estimatedCostUSD)
      ? { estimatedCostUSD: c.estimatedCostUSD }
      : {}),
    ...(typeof c.costBasis === 'string' && ['recorded', 'calculated', 'estimated', 'included', 'unpriced'].includes(c.costBasis) ? { costBasis: c.costBasis } : {}),
    ...(typeof c.listCostUSD === 'number' && Number.isFinite(c.listCostUSD) ? { listCostUSD: c.listCostUSD } : {}),
    ...(typeof c.locAdded === 'number' && Number.isFinite(c.locAdded) ? { locAdded: c.locAdded } : {}),
    ...(typeof c.locRemoved === 'number' && Number.isFinite(c.locRemoved) ? { locRemoved: c.locRemoved } : {}),
    ...(c.interrupted === true ? { interrupted: true } : {}),
    ...(c.userModified === true ? { userModified: true } : {}),
    ...(typeof c.toolErrors === 'number' && Number.isFinite(c.toolErrors) ? { toolErrors: c.toolErrors } : {}),
    ...(typeof c.activeDurationMs === 'number' && Number.isFinite(c.activeDurationMs)
      ? { activeDurationMs: c.activeDurationMs }
      : {}),
    ...(typeof c.activeGeneratedTokens === 'number' && Number.isFinite(c.activeGeneratedTokens)
      ? { activeGeneratedTokens: c.activeGeneratedTokens }
      : {}),
    ...(typeof c.toolWaitMs === 'number' && Number.isFinite(c.toolWaitMs) ? { toolWaitMs: c.toolWaitMs } : {}),
    ...(c.billing === 'metered' || c.billing === 'subscription' ? { billing: c.billing } : {}),
    ...(c.supplementaryAccounting === true ? { supplementaryAccounting: true } : {}),
    ...(typeof c.requestCount === 'number' && Number.isFinite(c.requestCount) ? { requestCount: c.requestCount } : {}),
    ...(typeof c.nanoAiu === 'number' && Number.isFinite(c.nanoAiu) ? { nanoAiu: c.nanoAiu } : {}),
    ...(typeof c.route === 'string' ? { route: redactSensitiveText(c.route, 60) } : {}),
  }
  return clean
}

function sanitizeTurn(raw: unknown): ClassifiedTurn | null {
  if (!raw || typeof raw !== 'object') return null
  const t = raw as Partial<ClassifiedTurn>
  const category: TaskCategory = VALID_CATEGORIES.has(t.category as TaskCategory)
    ? (t.category as TaskCategory)
    : 'general'
  const calls = Array.isArray(t.assistantCalls)
    ? t.assistantCalls.map(sanitizeParsedApiCall).filter((c): c is ParsedApiCall => c !== null)
    : []
  const prRefs = Array.isArray(t.prRefs)
    ? t.prRefs.filter((u): u is string => typeof u === 'string' && /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/i.test(u))
    : undefined
  return {
    // Privacy redline: never sync user prompt bodies
    userMessage: '',
    assistantCalls: calls,
    timestamp: safeTimestamp(t.timestamp),
    sessionId: safeStr(t.sessionId),
    category,
    ...(typeof t.subCategory === 'string' ? { subCategory: redactSensitiveText(t.subCategory, 60) } : {}),
    retries: Math.max(0, finiteNum(t.retries)),
    hasEdits: Boolean(t.hasEdits),
    ...(t.projectContinuation === true ? { projectContinuation: true } : {}),
    ...(typeof t.gitBranch === 'string' ? { gitBranch: redactSensitiveText(t.gitBranch, 120) } : {}),
    ...(prRefs && prRefs.length > 0 ? { prRefs } : {}),
  }
}

function sanitizeCategoryBreakdown(
  raw: unknown,
): SessionSummary['categoryBreakdown'] {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const out = {} as SessionSummary['categoryBreakdown']
  for (const cat of VALID_CATEGORIES) {
    const entry = src[cat] && typeof src[cat] === 'object' ? (src[cat] as Record<string, unknown>) : {}
    out[cat] = {
      turns: Math.max(0, finiteNum(entry.turns)),
      costUSD: finiteNum(entry.costUSD),
      savingsUSD: finiteNum(entry.savingsUSD),
      retries: Math.max(0, finiteNum(entry.retries)),
      editTurns: Math.max(0, finiteNum(entry.editTurns)),
      oneShotTurns: Math.max(0, finiteNum(entry.oneShotTurns)),
    }
  }
  return out
}

function sanitizeModelBreakdown(raw: unknown): SessionSummary['modelBreakdown'] {
  if (!raw || typeof raw !== 'object') return {}
  const out: SessionSummary['modelBreakdown'] = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const m = v as Record<string, unknown>
    const key = redactSensitiveText(k, 100)
    if (!key) continue
    out[key] = {
      calls: Math.max(0, finiteNum(m.calls)),
      costUSD: finiteNum(m.costUSD),
      tokens: sanitizeTokenUsage(m.tokens),
      savingsUSD: finiteNum(m.savingsUSD),
      ...(typeof m.estimatedCostUSD === 'number' && Number.isFinite(m.estimatedCostUSD)
        ? { estimatedCostUSD: m.estimatedCostUSD }
        : {}),
      ...(typeof m.activeDurationMs === 'number' && Number.isFinite(m.activeDurationMs)
        ? { activeDurationMs: m.activeDurationMs }
        : {}),
      ...(typeof m.activeGeneratedTokens === 'number' && Number.isFinite(m.activeGeneratedTokens)
        ? { activeGeneratedTokens: m.activeGeneratedTokens }
        : {}),
      ...(typeof m.toolWaitMs === 'number' && Number.isFinite(m.toolWaitMs) ? { toolWaitMs: m.toolWaitMs } : {}),
    }
  }
  return out
}

function sanitizeCallsMap(raw: unknown): Record<string, { calls: number }> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, { calls: number }> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const key = redactSensitiveText(k, 100)
    if (!key) continue
    out[key] = { calls: Math.max(0, finiteNum((v as { calls?: unknown }).calls)) }
  }
  return out
}

function sanitizeBashBreakdown(raw: unknown): Record<string, { calls: number }> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, { calls: number }> = {}
  for (const [cmd, stats] of Object.entries(raw as Record<string, unknown>)) {
    if (!stats || typeof stats !== 'object') continue
    const baseCmd = cmd.trim().split(/\s+/)[0] || ''
    if (!baseCmd || baseCmd.includes('=') || containsSensitiveMaterial(baseCmd) || !/^[A-Za-z0-9._/@:-]{1,64}$/.test(baseCmd)) {
      continue
    }
    const calls = Math.max(0, finiteNum((stats as { calls?: unknown }).calls))
    out[baseCmd] = { calls: (out[baseCmd]?.calls ?? 0) + calls }
  }
  return out
}

function sanitizeSkillBreakdown(raw: unknown): SessionSummary['skillBreakdown'] {
  if (!raw || typeof raw !== 'object') return {}
  const out: SessionSummary['skillBreakdown'] = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const s = v as Record<string, unknown>
    const key = redactSensitiveText(k, 100)
    if (!key) continue
    out[key] = {
      turns: Math.max(0, finiteNum(s.turns)),
      costUSD: finiteNum(s.costUSD),
      savingsUSD: finiteNum(s.savingsUSD),
      editTurns: Math.max(0, finiteNum(s.editTurns)),
      oneShotTurns: Math.max(0, finiteNum(s.oneShotTurns)),
    }
  }
  return out
}

function sanitizeSubagentBreakdown(raw: unknown): SessionSummary['subagentBreakdown'] {
  if (!raw || typeof raw !== 'object') return {}
  const out: SessionSummary['subagentBreakdown'] = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const s = v as Record<string, unknown>
    const key = redactSensitiveText(k, 100)
    if (!key) continue
    out[key] = {
      calls: Math.max(0, finiteNum(s.calls)),
      costUSD: finiteNum(s.costUSD),
      savingsUSD: finiteNum(s.savingsUSD),
    }
  }
  return out
}

/**
 * Construct an outbound/inbound synced session using a STRICT runtime allowlist.
 * Privacy redline: synced facts must NEVER contain prompt bodies (including via
 * project/title fallbacks), code diffs, bash arguments, or credentials.
 */
export function sanitizeOutboundSession<T extends SessionSummary>(session: T, forcedDevice?: DeviceRef): T {
  const rawTurns = Array.isArray(session.turns) ? session.turns : []
  const promptTexts = rawTurns
    .map(t => (typeof t?.userMessage === 'string' ? t.userMessage.trim() : ''))
    .filter(Boolean)

  const sanitizedProject = sanitizeProjectName(session.project, {
    promptTexts,
    title: typeof session.title === 'string' ? session.title : undefined,
    hasWorkingDirectory: Boolean(session.workingDirectory),
  })

  const device = forcedDevice
    ? sanitizeDeviceRef(forcedDevice)
    : (session.device ? sanitizeDeviceRef(session.device) : undefined)
  const account = sanitizeAccountRef(session.account)
  const updatedAt = (session as Partial<SyncedSessionRecord>).updatedAt

  const clean: SessionSummary & { updatedAt?: string } = {
    sessionId: redactSensitiveText(session.sessionId, 160),
    project: sanitizedProject,
    ...(device ? { device } : {}),
    ...(account ? { account } : {}),
    ...(session.isSidechain === true ? { isSidechain: true } : {}),
    ...(typeof session.agentType === 'string' ? { agentType: redactSensitiveText(session.agentType, 80) } : {}),
    ...(typeof session.agentName === 'string' ? { agentName: redactSensitiveText(session.agentName, 80) } : {}),
    ...(safeTimestamp(session.agentStartedAt) ? { agentStartedAt: safeTimestamp(session.agentStartedAt) } : {}),
    ...(typeof session.parentSessionId === 'string'
      ? { parentSessionId: redactSensitiveText(session.parentSessionId, 160) }
      : {}),
    ...(typeof session.agentId === 'string' ? { agentId: redactSensitiveText(session.agentId, 160) } : {}),
    firstTimestamp: safeTimestamp(session.firstTimestamp),
    lastTimestamp: safeTimestamp(session.lastTimestamp),
    totalCostUSD: finiteNum(session.totalCostUSD),
    totalSavingsUSD: finiteNum(session.totalSavingsUSD),
    ...(typeof session.totalEstimatedCostUSD === 'number' && Number.isFinite(session.totalEstimatedCostUSD)
      ? { totalEstimatedCostUSD: session.totalEstimatedCostUSD }
      : {}),
    totalInputTokens: Math.max(0, finiteNum(session.totalInputTokens)),
    totalOutputTokens: Math.max(0, finiteNum(session.totalOutputTokens)),
    totalReasoningTokens: Math.max(0, finiteNum(session.totalReasoningTokens)),
    totalCacheReadTokens: Math.max(0, finiteNum(session.totalCacheReadTokens)),
    totalCacheWriteTokens: Math.max(0, finiteNum(session.totalCacheWriteTokens)),
    apiCalls: Math.max(0, finiteNum(session.apiCalls)),
    turns: rawTurns.map(sanitizeTurn).filter((t): t is ClassifiedTurn => t !== null),
    ...(session.everHadBranch === true ? { everHadBranch: true } : {}),
    ...(Array.isArray(session.prLinks)
      ? (() => {
          const safePrLinks = session.prLinks.filter(
            (u): u is string => typeof u === 'string' && /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/i.test(u),
          )
          return safePrLinks.length > 0 ? { prLinks: safePrLinks } : {}
        })()
      : {}),
    modelBreakdown: sanitizeModelBreakdown(session.modelBreakdown),
    toolBreakdown: sanitizeCallsMap(session.toolBreakdown),
    mcpBreakdown: sanitizeCallsMap(session.mcpBreakdown),
    bashBreakdown: sanitizeBashBreakdown(session.bashBreakdown),
    categoryBreakdown: sanitizeCategoryBreakdown(session.categoryBreakdown),
    skillBreakdown: sanitizeSkillBreakdown(session.skillBreakdown),
    subagentBreakdown: sanitizeSubagentBreakdown(session.subagentBreakdown),
    ...(Array.isArray(session.mcpInventory) ? { mcpInventory: sanitizeStringList(session.mcpInventory) } : {}),
    ...(session.lineage && (session.lineage.role === 'root' || session.lineage.role === 'child')
      ? {
          lineage: {
            role: session.lineage.role,
            evidence: 'provider-recorded' as const,
            ...(typeof session.lineage.parentSessionId === 'string'
              ? { parentSessionId: redactSensitiveText(session.lineage.parentSessionId, 160) }
              : {}),
          },
        }
      : {}),
    ...(session.retained && safeTimestamp(session.retained.since)
      ? { retained: { since: safeTimestamp(session.retained.since) } }
      : {}),
    ...(session.identity && typeof session.identity.hash === 'string'
      ? {
          identity: {
            hash: redactSensitiveText(session.identity.hash, 64),
            label: redactSensitiveText(session.identity.label, 80),
            ...(typeof session.identity.plan === 'string'
              ? { plan: redactSensitiveText(session.identity.plan, 60) }
              : {}),
          },
        }
      : {}),
    ...(safeTimestamp(updatedAt) ? { updatedAt: safeTimestamp(updatedAt) } : {}),
  }

  return clean as T
}

function sanitizeDailyModels(raw: unknown): Record<string, ModelDayStats> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, ModelDayStats> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const m = v as Partial<ModelDayStats>
    const key = redactSensitiveText(k, 100)
    if (!key) continue
    out[key] = {
      calls: Math.max(0, finiteNum(m.calls)),
      cost: finiteNum(m.cost),
      savingsUSD: finiteNum(m.savingsUSD),
      inputTokens: Math.max(0, finiteNum(m.inputTokens)),
      outputTokens: Math.max(0, finiteNum(m.outputTokens)),
      cacheReadTokens: Math.max(0, finiteNum(m.cacheReadTokens)),
      cacheWriteTokens: Math.max(0, finiteNum(m.cacheWriteTokens)),
    }
  }
  return out
}

function sanitizeDailyCategories(raw: unknown): Record<string, CategoryDayStats> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, CategoryDayStats> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || !VALID_CATEGORIES.has(k as TaskCategory)) continue
    const c = v as Partial<CategoryDayStats>
    out[k] = {
      turns: Math.max(0, finiteNum(c.turns)),
      cost: finiteNum(c.cost),
      savingsUSD: finiteNum(c.savingsUSD),
      editTurns: Math.max(0, finiteNum(c.editTurns)),
      oneShotTurns: Math.max(0, finiteNum(c.oneShotTurns)),
    }
  }
  return out
}

function sanitizeDailyProjects(raw: unknown): Record<string, ProjectDayStats> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const out: Record<string, ProjectDayStats> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object') continue
    const p = v as Partial<ProjectDayStats>
    const sep = k.indexOf('\u0000')
    const rawLabel = sep === -1 ? k : k.slice(0, sep)
    const safeLabel = sanitizeProjectName(rawLabel)
    const originKey = typeof p.originKey === 'string' && !containsSensitiveMaterial(p.originKey)
      ? redactSensitiveText(p.originKey, 160)
      : undefined
    const existing = out[safeLabel]
    if (existing) {
      existing.cost += finiteNum(p.cost)
      existing.calls += Math.max(0, finiteNum(p.calls))
      existing.savingsUSD += finiteNum(p.savingsUSD)
      existing.sessions += Math.max(0, finiteNum(p.sessions))
      if (!existing.originKey && originKey) existing.originKey = originKey
    } else {
      out[safeLabel] = {
        cost: finiteNum(p.cost),
        calls: Math.max(0, finiteNum(p.calls)),
        savingsUSD: finiteNum(p.savingsUSD),
        sessions: Math.max(0, finiteNum(p.sessions)),
        ...(originKey ? { originKey } : {}),
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function sanitizeDayStatsSlice(raw: unknown, includeProviders = false): DayStatsSlice | null {
  if (!raw || typeof raw !== 'object') return null
  const s = raw as Partial<DayStatsSlice> & { providers?: Record<string, DayStatsSlice> }
  const models = s.models ? sanitizeDailyModels(s.models) : undefined
  const categories = s.categories ? sanitizeDailyCategories(s.categories) : undefined
  const projects = sanitizeDailyProjects(s.projects)
  const providers = includeProviders && s.providers ? sanitizeSliceMap(s.providers, false) : undefined
  const clean: DayStatsSlice = {
    calls: Math.max(0, finiteNum(s.calls)),
    cost: finiteNum(s.cost),
    savingsUSD: finiteNum(s.savingsUSD),
    ...(typeof s.sessions === 'number' && Number.isFinite(s.sessions) ? { sessions: Math.max(0, s.sessions) } : {}),
    ...(typeof s.inputTokens === 'number' && Number.isFinite(s.inputTokens) ? { inputTokens: Math.max(0, s.inputTokens) } : {}),
    ...(typeof s.outputTokens === 'number' && Number.isFinite(s.outputTokens) ? { outputTokens: Math.max(0, s.outputTokens) } : {}),
    ...(typeof s.cacheReadTokens === 'number' && Number.isFinite(s.cacheReadTokens) ? { cacheReadTokens: Math.max(0, s.cacheReadTokens) } : {}),
    ...(typeof s.cacheWriteTokens === 'number' && Number.isFinite(s.cacheWriteTokens) ? { cacheWriteTokens: Math.max(0, s.cacheWriteTokens) } : {}),
    ...(typeof s.editTurns === 'number' && Number.isFinite(s.editTurns) ? { editTurns: Math.max(0, s.editTurns) } : {}),
    ...(typeof s.oneShotTurns === 'number' && Number.isFinite(s.oneShotTurns) ? { oneShotTurns: Math.max(0, s.oneShotTurns) } : {}),
    ...(models && Object.keys(models).length > 0 ? { models } : {}),
    ...(categories && Object.keys(categories).length > 0 ? { categories } : {}),
    ...(projects ? { projects } : {}),
    ...(providers && Object.keys(providers).length > 0 ? { providers } : {}),
  }
  return clean
}

function sanitizeSliceMap(raw: unknown, includeProviders = false): Record<string, DayStatsSlice> {
  if (!raw || typeof raw !== 'object') return {}
  const out: Record<string, DayStatsSlice> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = redactSensitiveText(k, 80)
    if (!key) continue
    const slice = sanitizeDayStatsSlice(v, includeProviders)
    if (slice) out[key] = slice
  }
  return out
}

export function sanitizeDailyEntry(raw: DailyEntry): DailyEntry | null {
  if (!raw || typeof raw !== 'object') return null
  const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : ''
  if (!date) return null
  const byAccount = sanitizeSliceMap(raw.byAccount, true)
  const projects = sanitizeDailyProjects(raw.projects)
  return {
    date,
    cost: finiteNum(raw.cost),
    savingsUSD: finiteNum(raw.savingsUSD),
    calls: Math.max(0, finiteNum(raw.calls)),
    sessions: Math.max(0, finiteNum(raw.sessions)),
    inputTokens: Math.max(0, finiteNum(raw.inputTokens)),
    outputTokens: Math.max(0, finiteNum(raw.outputTokens)),
    cacheReadTokens: Math.max(0, finiteNum(raw.cacheReadTokens)),
    cacheWriteTokens: Math.max(0, finiteNum(raw.cacheWriteTokens)),
    editTurns: Math.max(0, finiteNum(raw.editTurns)),
    oneShotTurns: Math.max(0, finiteNum(raw.oneShotTurns)),
    models: sanitizeDailyModels(raw.models),
    categories: sanitizeDailyCategories(raw.categories),
    providers: sanitizeSliceMap(raw.providers, false),
    ...(Object.keys(byAccount).length > 0 ? { byAccount } : {}),
    ...(projects ? { projects } : {}),
    ...(raw.carried === true ? { carried: true as const } : {}),
  }
}

export function sanitizeYieldRecord(raw: YieldSessionRecord, forcedDeviceId?: string): YieldSessionRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const sessionId = redactSensitiveText(raw.sessionId, 160)
  const provider = redactSensitiveText(raw.provider, 40)
  const date = typeof raw.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw.date) ? raw.date : ''
  if (!sessionId || !provider || !date) return null
  return {
    sessionId,
    deviceId: forcedDeviceId ?? redactSensitiveText(raw.deviceId, 64),
    provider,
    ...(typeof raw.accountId === 'string' && raw.accountId ? { accountId: redactSensitiveText(raw.accountId, 80) } : {}),
    project: sanitizeProjectName(raw.project),
    date,
    costUSD: finiteNum(raw.costUSD),
    commits: Math.max(0, finiteNum(raw.commits)),
    reverted: Boolean(raw.reverted),
    abandoned: Boolean(raw.abandoned),
    ...(typeof raw.linesAdded === 'number' && Number.isFinite(raw.linesAdded) ? { linesAdded: Math.max(0, raw.linesAdded) } : {}),
    ...(typeof raw.linesRemoved === 'number' && Number.isFinite(raw.linesRemoved) ? { linesRemoved: Math.max(0, raw.linesRemoved) } : {}),
    updatedAt: safeTimestamp(raw.updatedAt, new Date().toISOString()),
  }
}

export function sanitizeOptimizeFinding(raw: OptimizeFindingRecord, forcedDevice?: DeviceRef): OptimizeFindingRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const id = redactSensitiveText(raw.id, 120)
  if (!id) return null
  const kind = VALID_OPTIMIZE_KINDS.has(raw.kind) ? raw.kind : 'other'
  return {
    id,
    kind,
    title: redactSensitiveText(raw.title, 160),
    summary: redactSensitiveText(raw.summary, 320),
    ...(typeof raw.costUSD === 'number' && Number.isFinite(raw.costUSD) ? { costUSD: raw.costUSD } : {}),
    ...(typeof raw.savingsUSD === 'number' && Number.isFinite(raw.savingsUSD) ? { savingsUSD: raw.savingsUSD } : {}),
    ...(typeof raw.provider === 'string' && raw.provider ? { provider: redactSensitiveText(raw.provider, 40) } : {}),
    ...(typeof raw.project === 'string' && raw.project ? { project: sanitizeProjectName(raw.project) } : {}),
    ...(typeof raw.accountId === 'string' && raw.accountId ? { accountId: redactSensitiveText(raw.accountId, 80) } : {}),
    ...(typeof raw.sessionId === 'string' && raw.sessionId ? { sessionId: redactSensitiveText(raw.sessionId, 160) } : {}),
    device: forcedDevice ? sanitizeDeviceRef(forcedDevice) : sanitizeDeviceRef(raw.device),
    ...(typeof raw.local === 'boolean' ? { local: raw.local } : {}),
    computedAt: safeTimestamp(raw.computedAt, new Date().toISOString()),
  }
}

function sanitizeQuotaWindow(raw: unknown): QuotaWindowRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const w = raw as Partial<QuotaWindowRecord>
  const label = redactSensitiveText(w.label, 60)
  if (!label) return null
  return {
    label,
    percent: finiteNum(w.percent),
    resetsAt: safeTimestamp(w.resetsAt) || null,
  }
}

export function sanitizeQuotaSnapshot(raw: QuotaSnapshotRecord, forcedDevice?: DeviceRef): QuotaSnapshotRecord | null {
  if (!raw || typeof raw !== 'object') return null
  const provider = redactSensitiveText(raw.provider, 40)
  if (!provider) return null
  const deviceId = forcedDevice?.id ?? redactSensitiveText(raw.deviceId, 64)
  const deviceName = forcedDevice?.name ?? (typeof raw.deviceName === 'string' ? redactSensitiveText(raw.deviceName, 80) : undefined)
  const connection = VALID_QUOTA_CONNECTIONS.has(raw.connection) ? raw.connection : 'stale'
  const details = Array.isArray(raw.details)
    ? raw.details.map(sanitizeQuotaWindow).filter((w): w is QuotaWindowRecord => w !== null)
    : []
  const deviceIds = Array.isArray(raw.deviceIds)
    ? [...new Set(raw.deviceIds.map(d => redactSensitiveText(d, 64)).filter(Boolean))]
    : undefined
  return {
    provider,
    accountId: redactSensitiveText(raw.accountId || 'default', 80) || 'default',
    accountLabel: redactSensitiveText(raw.accountLabel || raw.accountId || provider, 80) || provider,
    deviceId,
    ...(deviceName ? { deviceName } : {}),
    ...(deviceIds && deviceIds.length > 0 ? { deviceIds } : {}),
    connection,
    primary: sanitizeQuotaWindow(raw.primary),
    details,
    planLabel: typeof raw.planLabel === 'string' ? redactSensitiveText(raw.planLabel, 60) : null,
    ...(Array.isArray(raw.footerLines)
      ? { footerLines: raw.footerLines.map(l => redactSensitiveText(l, 120)).filter(Boolean) }
      : {}),
    ...(typeof raw.source === 'string' ? { source: redactSensitiveText(raw.source, 60) } : {}),
    ...(raw.percentUnit === 'fraction' ? { percentUnit: 'fraction' as const } : {}),
    ...(typeof raw.rateLimited === 'boolean' ? { rateLimited: raw.rateLimited } : {}),
    ...(typeof raw.connectable === 'boolean' ? { connectable: raw.connectable } : {}),
    ...(typeof raw.stale === 'boolean' ? { stale: raw.stale } : {}),
    updatedAt: safeTimestamp(raw.updatedAt, new Date().toISOString()),
  }
}

/**
 * Construct a sanitized SyncPushRequest via runtime allowlist on both send and receive.
 */
export function sanitizeSyncPushRequest(req: SyncPushRequest, forcedDeviceId?: string): SyncPushRequest {
  const device = sanitizeDeviceRef(req.device, forcedDeviceId)
  if (forcedDeviceId) device.id = forcedDeviceId
  const cursor = safeTimestamp(req.cursor, new Date().toISOString())
  let safeCallbackUrl: string | undefined
  if (typeof req.callbackUrl === 'string' && req.callbackUrl.trim()) {
    try {
      const u = new URL(req.callbackUrl.trim())
      if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) {
        safeCallbackUrl = u.origin + u.pathname.replace(/\/+$/, '')
      }
    } catch {
      /* ignore invalid callbackUrl */
    }
  }

  return {
    device,
    cursor,
    ...(safeCallbackUrl ? { callbackUrl: safeCallbackUrl } : {}),
    ...(Array.isArray(req.sessions)
      ? {
          sessions: req.sessions.map(s =>
            sanitizeOutboundSession(
              { ...s, updatedAt: typeof s.updatedAt === 'string' && s.updatedAt ? s.updatedAt : cursor },
              device,
            ),
          ),
        }
      : {}),
    ...(Array.isArray(req.dailyEntries)
      ? {
          dailyEntries: req.dailyEntries
            .map(sanitizeDailyEntry)
            .filter((d): d is DailyEntry => d !== null),
        }
      : {}),
    ...(Array.isArray(req.yieldRecords)
      ? {
          yieldRecords: req.yieldRecords
            .map(r => sanitizeYieldRecord(r, device.id))
            .filter((r): r is YieldSessionRecord => r !== null),
        }
      : {}),
    ...(Array.isArray(req.optimizeFindings)
      ? {
          optimizeFindings: req.optimizeFindings
            .map(f => sanitizeOptimizeFinding(f, device))
            .filter((f): f is OptimizeFindingRecord => f !== null),
        }
      : {}),
    ...(Array.isArray(req.quotaSnapshots)
      ? {
          quotaSnapshots: req.quotaSnapshots
            .map(q => sanitizeQuotaSnapshot(q, device))
            .filter((q): q is QuotaSnapshotRecord => q !== null),
        }
      : {}),
    ...(Array.isArray(req.accounts)
      ? {
          accounts: req.accounts
            .map(sanitizeAccountRef)
            .filter((a): a is AccountRef => a !== undefined),
        }
      : {}),
  }
}

/** Only numeric diagnostics cross the Why bridge. */
export function sanitizeWhyDiagnostics(value: unknown, sessionId: string): Record<string, unknown> | null {
  if (!value || typeof value !== 'object') return null
  const p = value as Record<string, unknown>
  const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : 0
  const numericMap = (v: unknown, keys: string[]) => Object.fromEntries(keys.map(k => [k, num(v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined)]))
  return { sessionId: redactSensitiveText(sessionId, 160), title: '', project: '', startedAt: safeTimestamp(p.startedAt, '1970-01-01T00:00:00.000Z'), endedAt: safeTimestamp(p.endedAt, '1970-01-01T00:00:00.000Z'),
    cost: num(p.cost), calls: num(p.calls), parts: numericMap(p.parts, ['input', 'output', 'cacheRead', 'cacheWrite', 'webSearch']),
    tokens: numericMap(p.tokens, ['input', 'output', 'cacheRead', 'cacheWrite']), models: [], helperCost: num(p.helperCost),
    helperCount: num(p.helperCount), median: num(p.median), turns: [], findings: [], rules: { hotspotTopShare: 0.2, hotspotMedianX: 2, hotspotMinShare: 0.1, helperShare: 0.1, coordinationMinCalls: 5, coordinationToolShare: 0.75, rereadShare: 0.5, rereadMinCalls: 10, carryTokens: 10000, prefixTokens: 40000, idleMs: 60000, slowCallMs: 60000 }, detailsOmitted: true,
    prWork: { opened: [], reviewRuns: [], reviewCost: 0 } }
}
