// @vitest-environment jsdom
import { describe, expect, it } from 'vitest'
import { render, screen, within } from '@testing-library/react'
import { CombinedUsageContent, exportCombinedSummary } from './CombinedUsage'
import type { MenubarPayload } from '../lib/types'

const payload = {
  current: { cost: 1000, topProjects: [{ name: 'Private local project' }] },
  combinedReport: {
    current: { cost: 5, calls: 3, inputTokens: 30, outputTokens: 20, cacheReadTokens: 15, cacheWriteTokens: 5,
      topModels: [{ name: 'Fixture model', calls: 3, cost: 5, inputTokens: 30, outputTokens: 20, cacheReadTokens: 15, cacheWriteTokens: 5 }], topActivities: [], providerDetails: [] },
    history: { daily: [{ date: '2026-01-08', cost: 5, inputTokens: 30, outputTokens: 20, cacheReadTokens: 15, cacheWriteTokens: 5 }] },
    usageReport: { window: { from: '2026-01-08', to: '2026-01-08', provider: 'all', timeZone: 'Asia/Taipei', asOf: '2026-01-08T15:50:00.000Z' }, coverage: 'partial' },
  },
  combined: {
    combined: { deviceCount: 2, reachableCount: 1, includedCount: 1, totalTokens: 70 },
    perDevice: [{ id: 'local', name: 'Local', availability: 'fresh', totalTokens: 70 }, { id: 'remote', name: 'Remote', availability: 'unavailable', totalTokens: 0 }],
  },
} as unknown as MenubarPayload

describe('combined report surfaces', () => {
  it.each(['overview', 'spend', 'models'] as const)('%s renders only canonical aggregate data', section => {
    render(<CombinedUsageContent section={section} value={payload} loading={false} />)
    expect(screen.getByTestId('combined-total')).toHaveTextContent('$5.00')
    expect(screen.getByTestId('combined-total')).toHaveTextContent('70 Tokens')
    expect(screen.getByText('1/2 devices included · Partial coverage, not a complete total')).toBeVisible()
    expect(within(screen.getByRole('table')).getByText('Fixture model')).toBeVisible()
    expect(screen.queryByText('Private local project')).not.toBeInTheDocument()
    expect(screen.queryByText('$1,000.00')).not.toBeInTheDocument()
    expect(screen.queryByText('Remote · Unavailable · 0 Tokens')).not.toBeInTheDocument()
  })

  it('labels missing exact data instead of falling back to local and omits an unavailable device’s numeric export', () => {
    render(<CombinedUsageContent section="overview" value={{ ...payload, combinedReport: undefined }} loading={false} />)
    expect(screen.getByRole('status')).toHaveTextContent('Local data has not been substituted')
    const exported = JSON.parse(exportCombinedSummary(payload)!)
    expect(exported.devices[1]).not.toHaveProperty('totalTokens')
    expect(JSON.stringify(exported)).not.toContain('Private local project')
  })
})
