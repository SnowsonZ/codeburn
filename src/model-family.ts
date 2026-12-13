import type { AccountRef } from './types.js'
import type { DailyEntry, DayStatsSlice } from './daily-cache.js'

// Match model names only. Provider, credential and route do not identify a family.
// Both modelRowKey display labels and qualified model IDs occur in stored reports.
const families: [string, RegExp][] = [
  ['GPT', /^(?:gpt|chatgpt)(?=$|[ ._-]|\d)|^codex(?:[ _-]|$)/],
  ['Claude', /^(?:claude|opus|sonnet|haiku|fable)(?:[ ._-]|\d|$)/],
  ['Gemini', /^gemini(?:[ ._-]|\d|$)/],
  ['GLM', /^glm(?:[ ._-]|\d|$)/],
  ['MiniMax', /^minimax(?:[ ._-]|\d|$)/],
  ['Kimi', /^(?:kimi(?:[ ._-]|\d|$)|k28-agent-preview$)/],
  ['DeepSeek', /^deepseek(?:[ ._-]|\d|$)/],
  ['Qwen', /^qwen(?:[ ._-]|\d|$)/],
  ['Step', /^step(?:[ ._-]|\d|$)/],
  ['Muse', /^muse(?:[ ._-]|\d|$)/],
  ['Grok', /^grok(?:[ ._-]|\d|$)/],
  ['Llama', /^(?:meta-)?llama(?:[ ._-]|\d|$)/],
]
export function modelFamily(name: string): AccountRef {
  const base = name.replace(/ \([^()]+\)$/, '').split('/').pop()!.trim()
  const key = base.toLowerCase().replace(/^(?:model_|(?:us\.|eu\.|global\.)?anthropic\.|openai:|google:)/, '')
  const label = families.find(([, pattern]) => pattern.test(key))?.[0] ??
    (!key || /^(?:unknown|<synthetic>|unattributed|other)$/i.test(key) ? 'Unknown' : base)
  return { id: 'family:' + encodeURIComponent(label.toLowerCase()), label, provider: 'model' }
}

// Historical reports can outlive their sessions. Build a temporary filter index
// from each tool's model split, leaving the stored account ledger untouched.
export function groupModelDay(day: DailyEntry, merge: (a: DayStatsSlice | undefined, b: DayStatsSlice) => DayStatsSlice): DailyEntry {
  const byAccount: Record<string, DayStatsSlice> = {}
  const fields = ['calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'cost', 'savingsUSD'] as const
  function add(target: DayStatsSlice, source: DayStatsSlice) {
    for (const k of fields) target[k] = (target[k] ?? 0) + (source[k] ?? 0)
  }
  for (const [tool, total] of Object.entries(day.providers)) {
    const parts = new Map<string, DayStatsSlice>()
    const remaining: DayStatsSlice = { calls: 0, cost: 0, savingsUSD: 0 }
    add(remaining, total)
    for (const [name, stats] of Object.entries(total.models ?? {})) {
      const { id } = modelFamily(name)
      const part: DayStatsSlice = parts.get(id) ?? { calls: 0, cost: 0, savingsUSD: 0 }
      add(part, stats)
      const models = part.models ??= Object.create(null)
      models[name] = stats
      parts.set(id, part)
      for (const k of fields) remaining[k] = remaining[k]! - stats[k]
    }
    // Older partial records must never inflate usage or leak an account ID.
    if (fields.some(k => remaining[k]! < -1e-7)) parts.clear()
    if (!parts.size) parts.set('family:unknown', total)
    else if (fields.some(k => remaining[k]! > 1e-7)) {
      const rest = parts.get('family:unknown') ?? { calls: 0, cost: 0, savingsUSD: 0 }
      for (const k of fields) remaining[k] = Math.max(0, remaining[k]!)
      add(rest, remaining)
      parts.set('family:unknown', rest)
    }
    for (const [id, part] of parts) {
      const prior = byAccount[id]
      const slice = parts.size === 1 ? total : part
      byAccount[id] = { ...merge(prior, slice), providers: { ...prior?.providers, [tool]: slice } }
    }
  }
  return { ...day, byAccount }
}
