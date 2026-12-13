import { applyAccounts, hasHermesBillingMappings } from './account-resolver.js'
import type { CodeburnConfig } from './config.js'
import { reconcileProviderAccountDays, type DailyEntry } from './daily-cache.js'
import { aggregateProjectsIntoDays } from './day-aggregator.js'
import { isSessionHydrationComplete, parseAllSessions } from './parser.js'

/** Read-side projection only; never rewrites the sealed cache. */
export async function projectHermesAccountDays(days: DailyEntry[], config: CodeburnConfig, deviceId: string, deviceName?: string): Promise<DailyEntry[]> {
  if (!hasHermesBillingMappings(config) || !days.some(day => Object.hasOwn(day.providers, 'hermes'))) return days
  const oldest = days.map(d => d.date).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort()[0]
  if (!oldest) return days
  const [year, month, day] = oldest.split('-').map(Number) as [number, number, number]
  const projects = await parseAllSessions({ start: new Date(year, month - 1, day), end: new Date() }, 'hermes', { includeAggregateOnly: true })
  if (!isSessionHydrationComplete()) return days
  const attributed = await applyAccounts(projects, { deviceId, deviceName, config, observe: false })
  return reconcileProviderAccountDays(days, aggregateProjectsIntoDays(attributed), 'hermes')
}
