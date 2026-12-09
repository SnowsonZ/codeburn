import { useContext, useState } from 'react'
import { LocaleContext } from '../i18n'
import { formatUsdWithCurrency } from '../lib/format'
import type { MenubarPayload } from '../lib/types'

export type CombinedSection = 'overview' | 'spend' | 'models' | 'compare' | 'periods'
export function isCombinedSection(section: string): section is CombinedSection {
  return section === 'overview' || section === 'spend' || section === 'models' || section === 'compare' || section === 'periods'
}

function allTokens(row: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }): number | undefined {
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = row
  if (inputTokens == null || outputTokens == null || cacheReadTokens == null || cacheWriteTokens == null) return undefined
  return inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
}

export function exportCombinedSummary(value: MenubarPayload): string | null {
  const report = value.combinedReport
  if (!report?.usageReport || !value.combined) return null
  return JSON.stringify({
    window: report.usageReport.window,
    coverage: report.usageReport.coverage,
    totals: value.combined.combined,
    devices: value.combined.perDevice.map(({ name, local, availability, observedAt, cost, calls, totalTokens }) =>
      ({ name, local, availability, observedAt, ...(availability === 'unavailable' ? {} : { cost, calls, totalTokens }) })),
    daily: report.history.daily,
    models: report.current.topModels,
    tools: report.current.providerDetails,
  }, null, 2)
}

function downloadSummary(value: MenubarPayload): void {
  const file = exportCombinedSummary(value)
  if (!file) return
  const url = URL.createObjectURL(new Blob([file], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = `codeburn-combined-${value.combinedReport?.usageReport?.window.to}.json`
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

type Message = (cn: string, en: string) => string
const budgetKey = 'codeburn.combined.dailyBudget'
type CombinedBudget = { kind: 'usd' | 'tokens'; cap: number }

function readCombinedBudget(): CombinedBudget | null {
  try {
    const raw = JSON.parse(localStorage.getItem(budgetKey) ?? 'null')
    if ((raw?.kind === 'usd' || raw?.kind === 'tokens') && Number.isFinite(raw.cap) && raw.cap > 0) return raw
  } catch { /* no usable combined budget */ }
  return null
}

function CombinedBudgetPanel({ report, money, msg }: { report: MenubarPayload; money: (n: number) => string; msg: Message }) {
  const [budget, setBudget] = useState(readCombinedBudget)
  const contract = report.usageReport!
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: contract.window.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(contract.window.asOf))
  const today = ['year', 'month', 'day'].map(type => parts.find(p => p.type === type)?.value).join('-')
  const row = report.history.daily.find(day => day.date === today)
  const comparable = contract.coverage === 'available' && contract.window.provider === 'all' && contract.window.from <= today && today <= contract.window.to
  const used = budget?.kind === 'usd' ? row?.cost ?? 0 : row ? allTokens(row) : 0
  return <section className="ov-card ov-card-inner">
    <h3>{msg('合并每日预算', 'Combined daily budget')}</h3>
    <p>{msg('与本机预算分开，只在全部工具和设备数据齐全时判断。', 'Separate from the local budget. Evaluated only with all tools and complete device coverage.')}</p>
    <form onSubmit={event => {
      event.preventDefault()
      const form = new FormData(event.currentTarget)
      const cap = Number(form.get('cap')), kind = form.get('kind') === 'tokens' ? 'tokens' : 'usd'
      const next = Number.isFinite(cap) && cap > 0 ? { kind, cap } as const : null
      try { if (next) localStorage.setItem(budgetKey, JSON.stringify(next)); else localStorage.removeItem(budgetKey) } catch { return }
      setBudget(next)
    }}>
      <label>{msg('单位', 'Unit')} <select name="kind" defaultValue={budget?.kind ?? 'usd'}><option value="usd">USD</option><option value="tokens">Tokens</option></select></label>{' '}
      <label>{msg('每日上限', 'Daily limit')} <input name="cap" type="number" min="0" step="any" defaultValue={budget?.cap} /></label>{' '}
      <button type="submit">{msg('保存', 'Save')}</button>
    </form>
    {budget && <p role="status">{comparable && used !== undefined
      ? `${used >= budget.cap ? `${msg('达到上限', 'Limit reached')} · ` : ''}${budget.kind === 'usd' ? money(used) : used.toLocaleString()} / ${budget.kind === 'usd' ? money(budget.cap) : budget.cap.toLocaleString()}`
      : msg('当前窗口不适合比较预算。', 'This window cannot be compared against the budget.')}</p>}
  </section>
}

function ModelComparison({ report, money, msg }: { report: MenubarPayload; money: (n: number) => string; msg: Message }) {
  const rows = report.current.topModels
  const [left, setLeft] = useState(''), [right, setRight] = useState('')
  const a = rows.find(m => m.name === left) ?? rows[0], b = rows.find(m => m.name === right) ?? rows[1]
  if (!a || !b) return <p>{msg('当前没有两种模型可比较。', 'Fewer than two models are available to compare.')}</p>
  return <section className="ov-card ov-card-inner" aria-label={msg('比较合并模型', 'Compare combined models')}>
    <div style={{ display: 'flex', gap: 16 }}>
      {[{ selected: a, set: setLeft }, { selected: b, set: setRight }].map(({ selected, set }, i) =>
        <div key={i}>
          <label>{msg('模型', 'Model')} {i + 1}{' '}<select value={selected.name} onChange={e => set(e.target.value)}>{rows.map(row => <option key={row.name}>{row.name}</option>)}</select></label>
          <p>{money(selected.cost)} · {selected.calls.toLocaleString()} {msg('次调用', 'calls')} · {allTokens(selected)?.toLocaleString() ?? '—'} Tokens</p>
        </div>)}
    </div>
    {report.usageReport?.coverage === 'partial' && <p>{msg('覆盖不全，模型数值只代表已计入设备。', 'Coverage is partial; figures are only for included devices.')}</p>}
  </section>
}

function PeriodComparison({ report, money, msg }: { report: MenubarPayload; money: (n: number) => string; msg: Message }) {
  const { from, to } = report.usageReport!.window
  const [left, setLeft] = useState({ from, to: from }), [right, setRight] = useState({ from: to, to })
  const compare = [left, right].every(v => v.from >= from && v.to <= to && v.from <= v.to)
  const summaries = [left, right].map(v => report.history.daily.filter(d => d.date >= v.from && d.date <= v.to)
    .reduce((sum, d) => ({ cost: sum.cost + d.cost, calls: sum.calls + d.calls, tokens: sum.tokens + (allTokens(d) ?? 0) }), { cost: 0, calls: 0, tokens: 0 }))
  return <section className="ov-card ov-card-inner" aria-label={msg('比较合并周期', 'Compare combined periods')}>
    <p>{msg('两段都来自上方同一份快照，只在所选范围内比较。', 'Both ranges use this same snapshot and must fall inside the selected window.')}</p>
    {[{ value: left, set: setLeft }, { value: right, set: setRight }].map(({ value, set }, i) =>
      <div key={i}>
        <label>{msg('起始', 'From')} {i + 1}{' '}<input type="date" min={from} max={to} value={value.from} onChange={e => set({ ...value, from: e.target.value })} /></label>{' '}
        <label>{msg('结束', 'To')} {i + 1}{' '}<input type="date" min={from} max={to} value={value.to} onChange={e => set({ ...value, to: e.target.value })} /></label>
        {compare && report.usageReport?.coverage === 'available' && <p>{money(summaries[i]!.cost)} · {summaries[i]!.calls.toLocaleString()} {msg('次调用', 'calls')} · {summaries[i]!.tokens.toLocaleString()} Tokens</p>}
      </div>)}
    {!compare || report.usageReport?.coverage !== 'available' ? <p role="status">{msg('范围不符或设备覆盖不全，暂不能比较。', 'Ranges are invalid or device coverage is incomplete; comparison unavailable.')}</p> : null}
  </section>
}

export function CombinedUsageContent({ section, value, loading }: {
  section: CombinedSection; value: MenubarPayload | null; loading: boolean
}) {
  const { locale } = useContext(LocaleContext)
  const zh = locale.startsWith('zh')
  const msg = (cn: string, en: string) => zh ? cn : en
  const data = value?.combinedReport
  const report = data?.usageReport
  const summary = value?.combined
  if (!data || !value || !report || !summary) return <div className="ov-card ov-card-inner" role="status">{loading
    ? msg('正在读取跨设备用量…', 'Loading usage across devices…')
    : msg('没有可用的合并用量。本机数据未当作合并结果。', 'Combined usage unavailable. Local data has not been substituted.')}</div>
  const { window } = report
  const current = data.current
  const money = (n: number) => formatUsdWithCurrency(n, data.currency ?? { code: 'USD', symbol: '$', rate: 1 })
  const number = (n: number | undefined) => n === undefined ? '—' : n.toLocaleString(locale)
  const max = Math.max(1, ...data.history.daily.map(d => d.cost))
  const title = section === 'models' ? msg('合并 · 模型', 'Combined · Models')
    : section === 'spend' ? msg('合并 · 支出', 'Combined · Spend')
    : section === 'compare' || section === 'periods' ? msg('合并 · 对比', 'Combined · Compare') : msg('合并 · 概览', 'Combined · Overview')
  const oneCurrentMonth = window.from.slice(0, 7) === window.to.slice(0, 7) && window.from.endsWith('-01')
    && window.to === new Date(window.asOf).toLocaleDateString('en-CA', { timeZone: window.timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
  const elapsedDays = Number(window.to.slice(-2))
  const daysInMonth = new Date(Date.UTC(Number(window.to.slice(0, 4)), Number(window.to.slice(5, 7)), 0)).getUTCDate()
  const mayForecast = oneCurrentMonth && report.coverage === 'available' && elapsedDays > 0
  const coverageNames = { fresh: msg('已更新', 'Current'), cached: msg('使用缓存', 'Cached'), partial: msg('数据不完整', 'Partial'), unavailable: msg('不可用', 'Unavailable') }
  return <div className="ov-dashboard" aria-label={title}>
    <section className="ov-card ov-card-inner">
      <h2>{title}</h2>
      <div>{window.from} – {window.to} · {window.timeZone} · {window.provider === 'all' ? msg('全部工具', 'All tools') : window.provider}</div>
      <div data-testid="combined-total"><strong>{money(current.cost)}</strong> · {number(current.calls)} {msg('次调用', 'calls')} · {number(allTokens(current))} Tokens</div>
      <div role="status">{summary.combined.includedCount ?? summary.combined.reachableCount}/{summary.combined.deviceCount} {msg('台设备计入', 'devices included')}
        {report.coverage === 'partial' ? ` · ${msg('覆盖不完整，不代表全量', 'Partial coverage, not a complete total')}` : ''}</div>
      {mayForecast && section !== 'models' && <p>{msg('月累计', 'Month to date')}: {money(current.cost)} · {msg('按当前均值估算月底', 'Projected month-end at current rate')}: {money(current.cost / elapsedDays * daysInMonth)}</p>}
      <div>{msg('截至', 'As of')} <time dateTime={window.asOf}>{new Date(window.asOf).toLocaleString(locale, { timeZone: window.timeZone })}</time></div>
      <ul>{summary.perDevice.map(device => <li key={device.id}>
        {device.name} · {coverageNames[device.availability ?? (device.error ? 'unavailable' : 'fresh')]}
        {device.availability === 'unavailable' || device.error ? ` · ${device.error ?? ''}` : ` · ${number(device.totalTokens)} Tokens`}
        {device.availability === 'cached' && device.observedAt ? <> · <time dateTime={device.observedAt}>{new Date(device.observedAt).toLocaleString(locale, { timeZone: window.timeZone })}</time></> : null}
      </li>)}</ul>
      {section === 'spend' && <button type="button" onClick={() => downloadSummary(value)}>{msg('导出合并摘要', 'Export combined summary')}</button>}
    </section>
    {section === 'spend' && <CombinedBudgetPanel report={data} money={money} msg={msg} />}
    {section === 'compare' && <ModelComparison report={data} money={money} msg={msg} />}
    {section === 'periods' && <PeriodComparison key={`${window.from}:${window.to}`} report={data} money={money} msg={msg} />}
    {(section === 'overview' || section === 'spend') && <section className="ov-card ov-card-inner" aria-label={msg('合并日支出', 'Combined daily spend')}>
      <h3>{msg('日支出', 'Daily spend')}</h3>
      {section === 'overview' && data.history.daily.length > 1 && <div aria-label={msg('近 90 个有用量日期的活动热力图', 'Activity heatmap of up to 90 reported dates')} role="img"
        style={{ display: 'flex', gap: 3, flexWrap: 'wrap', maxWidth: '38em', marginBlock: '0.5em' }}>
        {data.history.daily.slice(-90).map(d => <span key={d.date} title={`${d.date}: ${d.calls}`}
          style={{ width: 10, height: 10, borderRadius: 2, background: 'currentColor', opacity: 0.14 + 0.72 * Math.log1p(d.calls) / Math.max(1, Math.log1p(current.calls)) }}/>) }
      </div>}
      {data.history.daily.length === 0 ? <p>{msg('没有记录', 'No reported usage')}</p> : <ul style={{ listStyle: 'none', padding: 0 }}>
        {data.history.daily.map(day => <li key={day.date} style={{ display: 'grid', gridTemplateColumns: '7em 1fr auto', gap: '0.8em', alignItems: 'center' }}>
          <time>{day.date}</time><meter aria-label={day.date} min={0} max={max} value={day.cost} /><span>{money(day.cost)} · {number(allTokens(day))} Tokens</span>
        </li>)}
      </ul>}
    </section>}
    <section className="ov-card ov-card-inner" aria-label={msg('合并模型用量', 'Combined model usage')}>
      <h3>{msg('模型', 'Models')}</h3>
      <table><thead><tr><th scope="col">{msg('模型', 'Model')}</th><th scope="col">{msg('支出', 'Cost')}</th><th scope="col">{msg('调用', 'Calls')}</th><th scope="col">Tokens</th></tr></thead>
        <tbody>{current.topModels.map(model => <tr key={model.name}><th scope="row">{model.name}</th><td>{money(model.cost)}</td><td>{number(model.calls)}</td><td>{number(allTokens(model))}</td></tr>)}</tbody></table>
    </section>
    {(section === 'overview' || section === 'spend') && <section className="ov-card ov-card-inner">
      <h3>{msg('工具与活动', 'Tools and activity')}</h3>
      <ul>{(current.providerDetails ?? []).map(p => <li key={p.id}>{p.label} · {money(p.cost)} · {number(p.calls)} {msg('次调用', 'calls')}</li>)}</ul>
      <ul>{current.topActivities.map(p => <li key={p.rawCategory ?? p.name}>{p.name} · {money(p.cost)}</li>)}</ul>
      <p>{msg('项目、会话和额度不按设备合计。', 'Projects, sessions and account limits are not added across devices.')}</p>
    </section>}
  </div>
}
