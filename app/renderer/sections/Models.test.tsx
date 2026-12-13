// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AuditRow, ModelReportRow } from '../lib/types'
import { Models } from './Models'
import { reportMemoKey } from '../lib/reportMemoKey'
import { primePolledMemo } from '../hooks/usePolled'

const { getModels, getAudit } = vi.hoisted(() => ({
  getModels: vi.fn<(period: string, provider: string, byTask: boolean) => Promise<ModelReportRow[]>>(),
  getAudit: vi.fn<(period: string, provider: string) => Promise<AuditRow[]>>(),
}))
vi.mock('../lib/ipc', async orig => {
  const actual = await orig<typeof import('../lib/ipc')>()
  return { ...actual, codeburn: { getModels, getAudit } }
})

const rows: ModelReportRow[] = [
  {
    provider: 'anthropic',
    providerDisplayName: 'Anthropic',
    model: 'claude-opus-4.8',
    modelDisplayName: 'Claude Opus 4.8',
    rawModels: ['claude-opus-4.8'],
    category: null,
    topCategory: 'coding',
    topCategoryShare: 0.71,
    inputTokens: 152_600_000,
    outputTokens: 9_640_000,
    cacheWriteTokens: 16_000_000,
    cacheReadTokens: 119_400_000,
    totalTokens: 297_640_000,
    calls: 4812,
    costUSD: 331.2,
    savingsUSD: 86.4,
    savingsBaselineModel: 'Claude Opus 4.8',
    credits: null,
  },
  {
    provider: 'codex',
    providerDisplayName: 'Codex',
    model: 'gpt-5.5-codex',
    modelDisplayName: 'GPT-5.5 Codex',
    rawModels: ['gpt-5.5-codex'],
    category: null,
    topCategory: 'debugging',
    topCategoryShare: 0.42,
    inputTokens: 86_900_000,
    outputTokens: 7_520_000,
    cacheWriteTokens: 3_200_000,
    cacheReadTokens: 45_100_000,
    totalTokens: 142_720_000,
    calls: 2704,
    costUSD: 137.9,
    savingsUSD: 35.1,
    savingsBaselineModel: 'GPT-5.5 Codex',
    credits: 173,
  },
  {
    provider: 'local',
    providerDisplayName: 'Local',
    model: 'llama-local',
    modelDisplayName: 'Llama Local',
    rawModels: ['llama-local'],
    category: null,
    inputTokens: 750_000,
    outputTokens: 400_000,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 1_150_000,
    calls: 82,
    costUSD: 0,
    savingsUSD: 12.34,
    savingsBaselineModel: 'Claude Opus 4.8',
    credits: null,
  },
  {
    provider: 'custom',
    providerDisplayName: 'Custom',
    model: 'my-proxy-model',
    modelDisplayName: 'my-proxy-model',
    rawModels: ['my-proxy-model'],
    category: null,
    inputTokens: 4_800_000,
    outputTokens: 400_000,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 5_200_000,
    calls: 176,
    costUSD: 0,
    savingsUSD: 0,
    savingsBaselineModel: '',
    credits: null,
  },
]

const byTaskRows: ModelReportRow[] = [
  {
    ...rows[0],
    category: 'coding',
    calls: 3400,
    inputTokens: 100_000_000,
    outputTokens: 6_100_000,
    cacheReadTokens: 88_000_000,
    totalTokens: 210_100_000,
    costUSD: 244.12,
    savingsUSD: 61.22,
  },
  {
    ...rows[0],
    category: 'delegation',
    calls: 120,
    inputTokens: 8_000_000,
    outputTokens: 500_000,
    cacheReadTokens: 6_000_000,
    totalTokens: 14_500_000,
    costUSD: 20.88,
    savingsUSD: 5.18,
  },
]

const auditRows: AuditRow[] = [
  {
    provider: 'anthropic',
    providerDisplayName: 'Anthropic',
    model: 'claude-opus-4.8',
    modelDisplayName: 'Claude Opus 4.8',
    calls: 1200,
    raw: { inputTokens: 50_000_000, outputTokens: 3_100_000, reasoningTokens: 900_000, cacheCreationInputTokens: 8_000_000, cacheReadInputTokens: 40_000_000, cachedInputTokens: 0, webSearchRequests: 0 },
    displayed: { inputTokens: 50_000_000, outputTokens: 4_000_000, cacheWriteTokens: 8_000_000, cacheReadTokens: 40_000_000 },
    rates: { inputCostPerToken: 0.000003, outputCostPerToken: 0.000015, cacheWriteCostPerToken: 0.00000375, cacheReadCostPerToken: 0.0000003, webSearchCostPerRequest: 0.01, fastMultiplier: 1 },
    cost: { input: 150, output: 60, cacheWrite: 30, cacheRead: 12, webSearch: 0, recomputedTotalUSD: 252 },
    attributedCostUSD: 252,
  },
  {
    provider: 'custom',
    providerDisplayName: 'Custom',
    model: 'my-proxy-model',
    modelDisplayName: 'my-proxy-model',
    calls: 90,
    raw: { inputTokens: 4_800_000, outputTokens: 400_000, reasoningTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, webSearchRequests: 0 },
    displayed: { inputTokens: 4_800_000, outputTokens: 400_000, cacheWriteTokens: 0, cacheReadTokens: 0 },
    rates: null,
    cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, webSearch: 0, recomputedTotalUSD: 0 },
    attributedCostUSD: 0,
  },
]

describe('Models', () => {
  it('compares Fast and standard usage and itemizes the audit without adding the premium twice', async () => {
    const speedBreakdown = {
      fast: { calls: 5, tokens: 2200, costUSD: 20, premiumUSD: 10 },
      standard: { calls: 4, tokens: 5000, costUSD: 13 },
    }
    getModels.mockResolvedValue([{ ...rows[0]!, speedBreakdown, costUSD: 33, calls: 9 }])
    getAudit.mockResolvedValue([{ ...auditRows[0]!, speedBreakdown, attributedCostUSD: 33, calls: 9,
      cost: { input: 2, output: 5, cacheRead: 15, cacheWrite: 1, webSearch: 0, fastPremium: 10, recomputedTotalUSD: 33 } }])
    render(<Models period="week" provider="all" />)
    fireEvent.click(await screen.findByRole('button', { name: /Usage by mode for Claude/ }))
    const comparison = screen.getByRole('group', { name: 'Usage by mode' })
    expect(comparison).toHaveTextContent('Standard')
    expect(comparison).toHaveTextContent('2.2K')
    expect(comparison).toHaveTextContent('$20.00')
    expect(comparison).toHaveTextContent('$13.00')
    fireEvent.click(screen.getByRole('tab', { name: 'Audit' }))
    fireEvent.click(await screen.findByRole('button', { name: /Cost breakdown for Claude/ }))
    const detail = screen.getByRole('group', { name: 'Cost breakdown' })
    expect(within(detail).getByText('$15.00')).toBeInTheDocument()
    expect(within(detail).getByText('$10.00')).toBeInTheDocument()
    expect(within(detail).getByText('$33.00')).toBeInTheDocument()
  })

  it('distinguishes missing pricing, partial pricing and a real zero', async () => {
    getModels.mockResolvedValue([
      { ...rows[3]!, speedBreakdown: { standard: { calls: 90, tokens: 5200000, costUSD: 0, unpricedCalls: 90 } } },
      { ...rows[1]!, speedBreakdown: { fast: { calls: 1, tokens: 400, costUSD: 0, unpricedCalls: 1, premiumUSD: null },
        standard: { calls: 9, costUSD: 137.9, tokens: 2000 } } },
      { ...rows[0]!, costUSD: 0, savingsUSD: 0, speedBreakdown: { standard: { calls: 1, tokens: 400, costUSD: 0 } } },
    ])
    render(<Models period="week" provider="all" />)
    await screen.findByText('my-proxy-model')
    expect(screen.getAllByText('Pending pricing')).toHaveLength(2)
    expect(screen.getByText('$137.90')).toBeInTheDocument()
    expect(screen.getByText('Claude Opus 4.8').closest('tr')).toHaveTextContent('$0.00')
    expect(screen.getByText('my-proxy-model').closest('tr')).not.toHaveTextContent('$0.00')
  })

  it('shows a same-scope overview preview while independently loading the model report', async () => {
    let finish!: (rows: ModelReportRow[]) => void
    getModels.mockReturnValue(new Promise(resolve => { finish = resolve }))
    const key = reportMemoKey('models', 'week', 'all', null, 'false')
    render(<Models period="week" provider="all" overviewModels={{ key, rows: [rows[0]!], capturedAt: Date.now() }} />)
    expect(screen.getByText('Overview snapshot · model report not yet available')).toBeInTheDocument()
    expect(screen.getByText('Claude Opus 4.8')).toBeInTheDocument()
    expect(getModels).toHaveBeenCalledWith('week', 'all', false)
    await act(async () => { finish([rows[1]!]) })
    expect(screen.queryByText('Overview snapshot · model report not yet available')).toBeNull()
    expect(screen.getByText('GPT-5.5 Codex')).toBeInTheDocument()
  })

  it('never displays a preview for a different model scope', () => {
    getModels.mockReturnValue(new Promise(() => {}))
    const key = reportMemoKey('models', 'week', 'all', null, 'false')
    render(<Models period="30days" provider="all" overviewModels={{ key, rows: [rows[0]!], capturedAt: Date.now() }} />)
    expect(screen.queryByText('Claude Opus 4.8')).toBeNull()
    expect(screen.queryByText('Overview snapshot · model report not yet available')).toBeNull()
  })

  it('uses a newer overview preview instead of an older same-key model cache', () => {
    const key = reportMemoKey('models', 'week', 'all', null, 'false')
    const oldClock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 60_000)
    primePolledMemo(key, [rows[1]!])
    oldClock.mockRestore()
    getModels.mockReturnValue(new Promise(() => {}))
    render(<Models period="week" provider="all" overviewModels={{ key, rows: [rows[0]!], capturedAt: Date.now() }} />)
    expect(screen.getByText('Claude Opus 4.8')).toBeInTheDocument()
    expect(screen.queryByText('GPT-5.5 Codex')).toBeNull()
    expect(screen.getByText('Overview snapshot · model report not yet available')).toBeInTheDocument()
  })

  it('keeps a newer same-key model cache ahead of an overview preview', () => {
    const key = reportMemoKey('models', 'week', 'all', null, 'false')
    primePolledMemo(key, [rows[1]!])
    getModels.mockReturnValue(new Promise(() => {}))
    render(<Models period="week" provider="all" overviewModels={{ key, rows: [rows[0]!], capturedAt: Date.now() - 1000 }} />)
    expect(screen.getByText('GPT-5.5 Codex')).toBeInTheDocument()
    expect(screen.queryByText('Claude Opus 4.8')).toBeNull()
  })

  beforeEach(() => {
    getModels.mockReset()
    getAudit.mockReset()
  })

  it('renders priced model rows with series dots, costs, and savings', async () => {
    getModels.mockResolvedValue(rows)

    const { container } = render(<Models period="30days" provider="all" />)

    expect(await screen.findByText('Claude Opus 4.8')).toBeInTheDocument()
    expect(screen.getByText('4,812')).toBeInTheDocument()
    expect(screen.getByText('152.6M')).toBeInTheDocument()
    expect(screen.getByText('9.6M')).toBeInTheDocument()
    expect(screen.getByText('119.4M')).toBeInTheDocument()
    expect(screen.getByText('$331.20')).toBeInTheDocument()
    expect(screen.getByText('$86.40')).toHaveClass('pos')
    expect(screen.getByText('GPT-5.5 Codex')).toBeInTheDocument()
    expect(screen.getByText('$137.90')).toBeInTheDocument()
    expect(screen.getByText('$35.10')).toHaveClass('pos')

    const dots = [...container.querySelectorAll('.mdot')]
    expect(dots[0]).toHaveAttribute('style', expect.stringContaining('var(--s-flagship)'))
    expect(dots[1]).toHaveAttribute('style', expect.stringContaining('var(--s-balanced)'))
  })

  it('names the provider on each model row so duplicate model names stay distinguishable', async () => {
    const dupRows: ModelReportRow[] = [
      { ...rows[0], provider: 'minimax', providerDisplayName: 'MiniMax', model: 'minimax-m3', modelDisplayName: 'MiniMax M3' },
      { ...rows[1], provider: 'openrouter', providerDisplayName: 'OpenRouter', model: 'minimax-m3', modelDisplayName: 'MiniMax M3' },
    ]
    getModels.mockResolvedValue(dupRows)

    render(<Models period="30days" provider="all" />)

    // Same display name, two rows — each tagged with its own provider.
    expect(await screen.findAllByText('MiniMax M3')).toHaveLength(2)
    expect(screen.getByText('MiniMax')).toBeInTheDocument()
    expect(screen.getByText('OpenRouter')).toBeInTheDocument()
  })

  it('names the provider on each by-task model group', async () => {
    getModels.mockResolvedValueOnce([rows[0]]).mockResolvedValueOnce(byTaskRows)

    render(<Models period="week" provider="all" />)

    expect(await screen.findByText('Claude Opus 4.8')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'By task' }))

    expect(await screen.findByText('coding')).toBeInTheDocument()
    expect(screen.getByText('Anthropic')).toBeInTheDocument()
  })

  it('renders codex rows with credits and real cost as priced', async () => {
    getModels.mockResolvedValue([rows[1]])

    render(<Models period="30days" provider="all" />)

    expect(await screen.findByText('GPT-5.5 Codex')).not.toHaveClass('dim')
    expect(screen.getByText('$137.90')).not.toHaveClass('dim')
    expect(screen.getByText('$35.10')).toHaveClass('pos')
    expect(screen.queryByText('add alias ›')).not.toBeInTheDocument()
  })

  it('renders local saved-only rows as priced with real savings', async () => {
    getModels.mockResolvedValue([rows[2]])

    render(<Models period="30days" provider="all" />)

    expect(await screen.findByText('Llama Local')).not.toHaveClass('dim')
    expect(screen.getByText('750K')).toBeInTheDocument()
    expect(screen.getByText('400K')).toBeInTheDocument()
    expect(screen.getByText('$0.00')).not.toHaveClass('dim')
    expect(screen.getByText('$12.34')).toHaveClass('pos')
    expect(screen.queryByText('add alias ›')).not.toBeInTheDocument()
  })

  it('renders unpriced proxy rows as dim with alias affordance, keeping observed tokens visible', async () => {
    getModels.mockResolvedValue([rows[3]])

    render(<Models period="30days" provider="all" />)

    expect(await screen.findByText('my-proxy-model')).toHaveClass('dim')
    expect(screen.getByText('add alias ›')).toHaveClass('alias')
    // Tokens are observed usage, not a pricing artifact: they render even
    // though the model has no pricing entry. Cache read shows its known zero.
    expect(screen.getByText('4.8M')).toBeInTheDocument()
    expect(screen.getByText('400K')).toBeInTheDocument()
    expect(screen.getByText('0')).toBeInTheDocument()
    expect(screen.getByText('4.8M')).not.toHaveClass('dim')
    // Only cost and saved collapse to dashes.
    expect(screen.getAllByText('—')).toHaveLength(2)
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument()
  })

  it('refetches with byTask=true and renders the task category', async () => {
    getModels.mockResolvedValueOnce(rows).mockResolvedValueOnce(byTaskRows)

    render(<Models period="week" provider="anthropic" />)

    expect(await screen.findByText('Claude Opus 4.8')).toBeInTheDocument()
    expect(getModels).toHaveBeenCalledWith('week', 'anthropic', false)

    fireEvent.click(screen.getByRole('tab', { name: 'By task' }))

    await waitFor(() => expect(getModels).toHaveBeenCalledWith('week', 'anthropic', true))
    expect(await screen.findByText('coding')).toBeInTheDocument()
    expect(screen.getByText('delegation')).toBeInTheDocument()
    expect(screen.getByText('3,520')).toBeInTheDocument()
    expect(screen.getByText('$265.00')).toBeInTheDocument()
    expect(screen.getByText('$66.40')).toBeInTheDocument()
    expect(screen.getByText('$244.12')).toBeInTheDocument()
    expect(screen.getAllByText('Claude Opus 4.8')).toHaveLength(1)
    expect(document.querySelectorAll('.model-task-group')).toHaveLength(1)
    expect(document.querySelectorAll('.model-task-row')).toHaveLength(2)
  })

  it('renders the audit lens with raw vs normalized token columns and missing prices', async () => {
    getModels.mockResolvedValue(rows)
    getAudit.mockResolvedValue(auditRows)

    render(<Models period="30days" provider="all" />)

    expect(await screen.findByText('Claude Opus 4.8')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Audit' }))

    expect(await screen.findByText('my-proxy-model')).toBeInTheDocument()
    expect(getAudit).toHaveBeenCalledWith('30days', 'all')
    // Raw output (3.1M) and normalized output (4M = output + reasoning) both show.
    expect(screen.getByText('3.1M')).toBeInTheDocument()
    expect(screen.getByText('900K')).toBeInTheDocument()
    expect(screen.getByText('4M')).toBeInTheDocument()
    expect(screen.getByText('$252.00')).toBeInTheDocument()
    expect(screen.getByText('Pending pricing')).toBeInTheDocument()
    expect(screen.queryByText('$0.00')).toBeNull()
  })

  it('marks fully and partly estimated rows with ~ from the CLI estimated portion, and leaves exact rows plain', async () => {
    const base = rows[0]!
    getModels.mockResolvedValue([
      { ...base, provider: 'cursor', providerDisplayName: 'Cursor', model: 'cursor-auto', modelDisplayName: 'Cursor (auto)', costUSD: 579.13, savingsUSD: 0, estimatedCostUSD: 579.13 },
      { ...base, provider: 'kimi-code', providerDisplayName: 'Kimi Code', model: 'kimi-k3', modelDisplayName: 'Kimi K3', costUSD: 177.51, savingsUSD: 0, estimatedCostUSD: 20 },
      { ...base, provider: 'codex', providerDisplayName: 'Codex', model: 'gpt-5.6-terra', modelDisplayName: 'GPT-5.6 Terra', costUSD: 1.44, savingsUSD: 0, estimatedCostUSD: 0.004 },
      { ...base, savingsUSD: 0, estimatedCostUSD: 0 },
      { ...base, provider: 'codex', providerDisplayName: 'Codex', model: 'gpt-5.5', modelDisplayName: 'GPT-5.5', costUSD: 0.0002, savingsUSD: 0, estimatedCostUSD: 0.0002 },
    ])

    render(<Models period="30days" provider="all" />)

    const full = await screen.findByText('~$579.13')
    expect(screen.getByText('~$177.51')).toBeInTheDocument()
    expect(screen.getByText('$1.44')).toBeInTheDocument()
    expect(screen.getByText('$331.20')).toBeInTheDocument()
    expect(screen.queryByText('~$1.44')).toBeNull()
    expect(screen.queryByText('~$331.20')).toBeNull()
    const costCells = [...document.querySelectorAll('[data-usd]')].map(el => el.textContent)
    expect(costCells).toContain('$0.00')
    expect(costCells).not.toContain('~$0.00')

    fireEvent.mouseEnter(full)
    expect(await screen.findByText('~ estimated cost (priced from estimated tokens)')).toBeInTheDocument()
  })

  it('shows the audit empty state when there is nothing to audit', async () => {
    getModels.mockResolvedValue(rows)
    getAudit.mockResolvedValue([])

    render(<Models period="week" provider="all" />)

    expect(await screen.findByText('Claude Opus 4.8')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: 'Audit' }))

    expect(await screen.findByText('No model usage to audit in this range yet.')).toBeInTheDocument()
  })
})
