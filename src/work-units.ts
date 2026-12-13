/**
 * Deterministic local work-unit resolver (CB-2, slice 1 of the CodeBurn
 * main/Teams boundary spec). Groups parsed sessions carrying the #1140
 * provider-recorded `lineage` field into work units: one observed root session
 * plus its directly evidenced delegated children.
 *
 * Rules (spec sections 1 and 3, MAIN-01/MAIN-02):
 * - Only provider-recorded lineage is honored. A session without lineage is its
 *   own standalone unit (role `unknown`, never guessed).
 * - One-sided evidence folds: a child that names an in-range parent folds under
 *   it even when the parent recorded nothing itself.
 * - Fail closed: a parent id that matches no session in range leaves the child
 *   ungrouped for that view; a cycle or self-reference is broken and every
 *   participant is marked `unknown`; a duplicate (device, provider, id) is
 *   ambiguous and never folds either way.
 * - No inference from time adjacency, shared projects, or directory layout.
 * - Deterministic: the same input set yields byte-identical output regardless
 *   of input order.
 *
 * No wire/sync changes and no daily-cache changes live here.
 */

import { deriveTraceId } from './sync/otlp.js'
import type { SessionLineage } from './types.js'

export type WorkUnitRole = 'root' | 'child' | 'unknown'

/// Device and provider scope lineage linkage; missing device denotes the
/// untagged local dataset and never matches a tagged device.
export type WorkUnitSession = {
  sessionId: string
  provider: string
  device?: { id: string }
  lineage?: SessionLineage
}

export type WorkUnit = {
  /// Untagged data uses sync's deriveTraceId(rootSessionId); tagged data uses
  /// the device-scoped key so identical ids on different devices stay distinct.
  workUnitId: string
  rootSessionId: string
  /// Sorted member children (transitive descendants fold under the top root).
  childSessionIds: string[]
  /// Role per member session id, root included. Standalone units carry their
  /// single member as `unknown` unless the provider recorded it as a root.
  roles: Record<string, WorkUnitRole>
}

export type WorkUnitResolution = {
  /// Every input session belongs to exactly one unit. Sorted by workUnitId.
  units: WorkUnit[]
  /// workUnitSessionKey(provider, sessionId, deviceId) -> workUnitId.
  /// Ambiguous duplicate records are deliberately absent.
  bySession: Map<string, string>
}

// NUL delimiter: it cannot appear in a provider name or session id, so keys
// never collide (mirrors the by-PR linkage keying in sessions-report.ts).
const KEY_SEP = String.fromCharCode(0)

export function workUnitSessionKey(provider: string, sessionId: string, deviceId?: string): string {
  return `${provider}${KEY_SEP}${sessionId}${deviceId ? `${KEY_SEP}${deviceId}` : ''}`
}

const keyOf = (session: WorkUnitSession): string => workUnitSessionKey(session.provider, session.sessionId, session.device?.id)

/// A session is a child edge only when the provider durably recorded both the
/// child role and the parent id. Any other shape (root, missing parent id, a
/// future non-`provider-recorded` evidence class) contributes no edge.
function isRecordedChild(session: WorkUnitSession): boolean {
  return session.lineage?.evidence === 'provider-recorded'
    && session.lineage.role === 'child'
    && typeof session.lineage.parentSessionId === 'string'
    && session.lineage.parentSessionId.length > 0
}

export function resolveWorkUnits(sessions: WorkUnitSession[]): WorkUnitResolution {
  // Canonical processing order: provider+id, then lineage content as a
  // tie-break so duplicate-id records order identically under any input order.
  const sorted = [...sessions].sort((a, b) =>
    keyOf(a).localeCompare(keyOf(b))
    || JSON.stringify(a.lineage ?? null).localeCompare(JSON.stringify(b.lineage ?? null)))

  const byKey = new Map<string, WorkUnitSession>()
  const ambiguous = new Set<string>()
  for (const session of sorted) {
    const key = keyOf(session)
    if (byKey.has(key)) ambiguous.add(key)
    else byKey.set(key, session)
  }

  // Walk a child's parent chain to the topmost in-range ancestor. Returns null
  // (fail closed) on a missing or ambiguous parent link, a cycle, or a
  // self-reference; the child then stays ungrouped for this view.
  const resolveRoot = (start: WorkUnitSession): string | null => {
    const visited = new Set<string>()
    let current = start
    while (isRecordedChild(current)) {
      const currentKey = keyOf(current)
      if (visited.has(currentKey)) return null
      visited.add(currentKey)
      const parentKey = workUnitSessionKey(current.provider, current.lineage!.parentSessionId!, current.device?.id)
      if (ambiguous.has(parentKey)) return null
      const parent = byKey.get(parentKey)
      if (!parent) return null
      current = parent
    }
    return keyOf(current)
  }

  // Children fold under their resolved root, keyed by the root's session key.
  // A record with an ambiguous (provider, id) key never folds and never roots
  // a fold: two conflicting records share the id, so neither can be trusted.
  const childrenByRootKey = new Map<string, WorkUnitSession[]>()
  const foldedRecords = new Set<WorkUnitSession>()
  for (const session of sorted) {
    const key = keyOf(session)
    if (ambiguous.has(key) || !isRecordedChild(session)) continue
    const rootKey = resolveRoot(session)
    if (!rootKey || rootKey === key) continue
    const list = childrenByRootKey.get(rootKey)
    if (list) list.push(session)
    else childrenByRootKey.set(rootKey, [session])
    foldedRecords.add(session)
  }

  const units: WorkUnit[] = []
  const bySession = new Map<string, string>()
  for (const session of sorted) {
    if (foldedRecords.has(session)) continue // emitted with its root's unit
    const key = keyOf(session)
    const children = (childrenByRootKey.get(key) ?? [])
      .map(child => child.sessionId)
      .sort()
    const role: WorkUnitRole =
      children.length > 0 ? 'root'
      : session.lineage?.evidence === 'provider-recorded' && session.lineage.role === 'root' ? 'root'
      : 'unknown'
    const roles: Record<string, WorkUnitRole> = { [session.sessionId]: role }
    for (const childId of children) roles[childId] = 'child'
    const unit: WorkUnit = {
      workUnitId: deriveTraceId(session.device?.id ? key : session.sessionId),
      rootSessionId: session.sessionId,
      childSessionIds: children,
      roles,
    }
    units.push(unit)
    // Ambiguous duplicate records share one key; registering it would point
    // both records at one arbitrary unit, so presentation leaves them alone.
    if (!ambiguous.has(key)) {
      bySession.set(key, unit.workUnitId)
      for (const child of childrenByRootKey.get(key) ?? []) {
        bySession.set(keyOf(child), unit.workUnitId)
      }
    }
  }

  units.sort((a, b) => a.workUnitId.localeCompare(b.workUnitId))
  return { units, bySession }
}
