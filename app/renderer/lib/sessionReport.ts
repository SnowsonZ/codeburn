import { codeburn } from './ipc'
import type { DateRange, DeviceAccountScope, Period, SessionRow } from './types'

export type SessionReportState = 'complete' | 'incomplete' | 'unknown'
type AnnotatedRows = SessionRow[] & { stale?: boolean; reportState?: SessionReportState }

/** Desktop status is additive: older hosts retain their existing array API. */
export async function fetchSessionReport(period: Period, provider: string, range?: DateRange, background?: boolean, scope?: DeviceAccountScope): Promise<SessionRow[]> {
  if (codeburn.getSessionsWithStatus) {
    const result = await codeburn.getSessionsWithStatus(period, provider, range, background, scope)
    if (!Array.isArray(result?.rows)) throw { kind: 'bad-json', message: 'Invalid sessions report' }
    const rows = [...result.rows] as AnnotatedRows
    const state: SessionReportState = result.reportComplete === true ? 'complete' : result.reportComplete === false ? 'incomplete' : 'unknown'
    Object.defineProperty(rows, 'reportState', { value: state })
    if (background) Object.defineProperty(rows, 'fromPrefetch', { value: true })
    if (state !== 'complete') Object.defineProperty(rows, 'stale', { value: true })
    return rows
  }
  if (scope) return codeburn.getSessions(period, provider, range, background, scope)
  if (background) return codeburn.getSessions(period, provider, range, background)
  return range ? codeburn.getSessions(period, provider, range) : codeburn.getSessions(period, provider)
}

export function sessionReportState(rows: SessionRow[] | null | undefined): SessionReportState | undefined {
  return (rows as AnnotatedRows | null | undefined)?.reportState
}
