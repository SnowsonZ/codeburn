import { createHash } from 'node:crypto'
import { chmodSync, closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { inferSessionProvider } from '../session-output.js'
import { isSqliteAvailable } from '../sqlite.js'
import type { SyncedSessionRecord } from './types.js'

// The database contains only hashed identities, timestamps and byte locations.
// Source JSON remains authoritative; the index may be deleted at any time.
const requireSqlite = createRequire(import.meta.url)
type Shard = { name: string; stamp: string }
type Location = {
  shard: string
  ordinal: number
  identity: string
  provider: string
  start: number
  length: number
  first: number | null
  last: number | null
}
class CorruptIndexError extends Error {}

function checksumRows(rows: Iterable<Location>): string {
  const digest = createHash('sha256')
  for (const row of rows) {
    digest.update(JSON.stringify([row.ordinal, row.identity, row.provider, row.start, row.length, row.first, row.last]))
    digest.update('\n')
  }
  return digest.digest('hex')
}

function stamp(path: string): string {
  const s = statSync(path)
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
}

// Find top-level JSON array elements in bytes; braces inside strings are ignored.
function elements(buf: Buffer): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let inString = false
  let escaped = false
  let depth = 0
  let start = -1
  let array = false
  let closed = false
  const whitespace = (c: number) => c === 32 || c === 10 || c === 13 || c === 9
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i]!
    if (inString) {
      if (escaped) escaped = false
      else if (c === 92) escaped = true
      else if (c === 34) inString = false
      continue
    }
    if (c === 34) { inString = true; continue }
    if (!array) {
      if (c === 91) { array = true; continue }
      if (whitespace(c)) continue
      throw new Error('Invalid shard')
    }
    if (closed) {
      if (!whitespace(c)) throw new Error('Invalid shard')
      continue
    }
    if (c === 123 || c === 91) {
      if (depth++ === 0) start = i
      continue
    }
    if (c === 125 || c === 93) {
      if (depth === 0 && c === 93) { closed = true; continue }
      if (--depth < 0) throw new Error('Invalid shard')
      if (depth === 0) {
        ranges.push([start, i + 1 - start])
        start = -1
      }
      continue
    }
    if (depth === 0 && c !== 44 && !whitespace(c)) throw new Error('Invalid shard')
  }
  if (!closed || depth || inString) throw new Error('Invalid shard')
  // JSON.parse checks separators, scalar elements and the entire structure.
  return ranges
}

/** Return null whenever the index cannot safely answer; callers use the legacy reader. */
export function indexedMirrorRecords(
  root: string,
  device: string,
  names: string[],
  endMonth: string | null,
  startMs: number,
  endMs: number,
  knownRows?: Map<string, SyncedSessionRecord[]>,
  provider?: string,
): SyncedSessionRecord[] | null {
  if (!isSqliteAvailable()) return null
  const dir = join(root, device, 'sessions')
  let db: import('node:sqlite').DatabaseSync | undefined
  try {
    const shards: Shard[] = names.map(name => ({ name, stamp: stamp(join(dir, name)) }))
    const DatabaseSync = (requireSqlite('node:sqlite') as typeof import('node:sqlite')).DatabaseSync
    const dbPath = join(root, '.session-locations-v4.sqlite')
    db = new DatabaseSync(dbPath)
    chmodSync(dbPath, 0o600)
    db.exec(`
      PRAGMA busy_timeout = 100;
      CREATE TABLE IF NOT EXISTS shards (
        device TEXT NOT NULL,
        name TEXT NOT NULL,
        stamp TEXT NOT NULL,
        count INTEGER NOT NULL,
        checksum TEXT NOT NULL,
        PRIMARY KEY (device, name)
      );
      CREATE TABLE IF NOT EXISTS locations (
        device TEXT NOT NULL,
        shard TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        identity TEXT NOT NULL,
        provider TEXT NOT NULL,
        start INTEGER NOT NULL,
        length INTEGER NOT NULL,
        first REAL,
        last REAL,
        PRIMARY KEY (device, shard, ordinal)
      );
      CREATE INDEX IF NOT EXISTS location_device ON locations(device, shard);
    `)
    const priorShards = db.prepare('SELECT name, stamp FROM shards WHERE device = ?')
      .all(device) as Array<{ name: string; stamp: string }>
    const old = new Map(priorShards.map(row => [row.name, row.stamp]))
    const current = new Set(shards.map(s => s.name))
    const changed = shards.filter(s => old.get(s.name) !== s.stamp)
    const removed = [...old.keys()].filter(name => !current.has(name))
    if (changed.length || removed.length) {
      // Parse outside the write transaction; recheck all source fingerprints before publishing.
      const updates = changed.map(shard => {
        const bytes = readFileSync(join(dir, shard.name))
        const known = knownRows?.get(shard.name)
        if (known && !bytes.equals(Buffer.from(JSON.stringify(known, null, 2) + '\n'))) throw new Error('Published shard changed')
        const parsed: unknown = known ?? JSON.parse(bytes.toString('utf8'))
        if (!Array.isArray(parsed)) throw new Error('Invalid shard')
        const ranges = elements(bytes)
        if (ranges.length !== parsed.length) throw new Error('Invalid shard records')
        const rows = parsed.map((record: SyncedSessionRecord, ordinal): Location => {
          const identity = createHash('sha256').update(`${inferSessionProvider(record)}\0${record.sessionId}`).digest('hex')
          // A mixed session can change its inferred provider after clipping.
          // Keep every variant of such identities until the final range filter.
          const inferred = inferSessionProvider(record)
          const mixed = record.turns?.some(turn => turn.assistantCalls.some(call => call.provider !== inferred))
          const first = Date.parse(record.firstTimestamp)
          const last = Date.parse(record.lastTimestamp)
          return {
            shard: shard.name,
            ordinal,
            identity,
            provider: mixed ? '' : createHash('sha256').update(inferred).digest('hex'),
            start: ranges[ordinal]![0],
            length: ranges[ordinal]![1],
            first: Number.isFinite(first) ? first : null,
            last: Number.isFinite(last) ? last : null,
          }
        })
        return { shard, rows }
      })
      if (shards.some(s => stamp(join(dir, s.name)) !== s.stamp)) throw new Error('Shard changed')
      db.exec('BEGIN IMMEDIATE')
      try {
        const delRows = db.prepare('DELETE FROM locations WHERE device=? AND shard=?')
        const delShard = db.prepare('DELETE FROM shards WHERE device=? AND name=?')
        const insertShard = db.prepare('INSERT OR REPLACE INTO shards VALUES(?,?,?,?,?)')
        const insertRow = db.prepare('INSERT INTO locations VALUES(?,?,?,?,?,?,?,?,?)')
        for (const name of [...removed, ...changed.map(s => s.name)]) {
          delRows.run(device, name)
          delShard.run(device, name)
        }
        for (const { shard, rows } of updates) {
          insertShard.run(device, shard.name, shard.stamp, rows.length, checksumRows(rows))
          for (const row of rows) insertRow.run(device, row.shard, row.ordinal, row.identity, row.provider, row.start, row.length, row.first, row.last)
        }
        if (shards.some(s => stamp(join(dir, s.name)) !== s.stamp)) throw new Error('Shard changed')
        db.exec('COMMIT')
      } catch (err) { db.exec('ROLLBACK'); throw err }
    }
    db.exec('BEGIN')
    const published = db.prepare(`
      SELECT name, stamp, count, checksum FROM shards WHERE device = ?
    `).all(device) as Array<{ name: string; stamp: string; count: number; checksum: string }>
    if (published.length !== shards.length) throw new CorruptIndexError('Missing shard index')
    const listRows = db.prepare(`
      SELECT shard, ordinal, identity, provider, start, length, first, last
      FROM locations WHERE device = ? AND shard = ? ORDER BY ordinal
    `)
    for (const row of published) {
      const source = shards.find(shard => shard.name === row.name && shard.stamp === row.stamp)
      if (!source) throw new Error('Index changed')
      const locations = listRows.all(device, row.name) as Location[]
      const size = statSync(join(dir, row.name)).size
      const invalid = locations.some((location, ordinal) =>
        location.ordinal !== ordinal || !Number.isSafeInteger(location.start) ||
        !Number.isSafeInteger(location.length) || location.start < 1 || location.length < 2 ||
        location.start + location.length > size || !/^[a-f0-9]{64}$/.test(location.identity) ||
        (location.first !== null && !Number.isFinite(location.first)) ||
        (location.last !== null && !Number.isFinite(location.last)),
      )
      if (row.count !== locations.length || invalid || checksumRows(locations) !== row.checksum) {
        throw new CorruptIndexError('Invalid shard index')
      }
    }
    // SQL finds all overlapping identities first; then every variant of each
    // identity is fetched so the original cross-month merge remains authoritative.
    const providerHash = provider ? createHash('sha256').update(provider).digest('hex') : null
    const selected = db.prepare(`
      WITH eligible AS (
        SELECT * FROM locations WHERE device = ? AND (? IS NULL OR shard <= ?)
      ), candidates AS (
        SELECT identity FROM eligible GROUP BY identity
        HAVING (? IS NULL OR MAX(provider = ? OR provider = '') = 1)
          AND (SUM(CASE WHEN first IS NULL OR last IS NULL THEN 1 ELSE 0 END) > 0
            OR (MIN(first) <= ? AND MAX(last) >= ?))
      )
      SELECT shard, ordinal, identity, provider, start, length, first, last FROM eligible
      WHERE identity IN (SELECT identity FROM candidates)
    `).all(device, endMonth ? `${endMonth}.json` : null, endMonth ? `${endMonth}.json` : null, providerHash, providerHash, endMs, startMs) as Location[]
    const order = new Map(names.map((name, i) => [name, i]))
    selected.sort((a, b) => order.get(a.shard)! - order.get(b.shard)! || a.ordinal - b.ordinal)
    const result: SyncedSessionRecord[] = []
    let fd: number | undefined, name = ''
    try {
      for (const row of selected) {
        if (row.shard !== name) {
          if (fd !== undefined) closeSync(fd)
          fd = openSync(join(dir, row.shard), 'r')
          name = row.shard
        }
        const bytes = Buffer.alloc(row.length)
        if (readSync(fd!, bytes, 0, row.length, row.start) !== row.length) throw new Error('Short shard read')
        const record = JSON.parse(bytes.toString('utf8')) as SyncedSessionRecord
        const identity = createHash('sha256').update(`${inferSessionProvider(record)}\0${record.sessionId}`).digest('hex')
        if (identity !== row.identity) throw new CorruptIndexError('Index location mismatch')
        result.push(record)
      }
    } finally { if (fd !== undefined) closeSync(fd) }
    if (shards.some(s => stamp(join(dir, s.name)) !== s.stamp)) throw new Error('Shard changed')
    const finalNames = readdirSync(dir).filter(name => /^\d{4}-\d{2}\.json$/.test(name)).sort()
    if (JSON.stringify(finalNames) !== JSON.stringify([...names].sort())) throw new Error('Shard set changed')
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db && error instanceof CorruptIndexError) {
      // Roll back the read snapshot before retiring this device's index. Another
      // process can safely rebuild it from the authoritative shards next time.
      try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
      try {
        db.exec('BEGIN IMMEDIATE')
        db.prepare('DELETE FROM locations WHERE device = ?').run(device)
        db.prepare('DELETE FROM shards WHERE device = ?').run(device)
        db.exec('COMMIT')
      } catch {
        try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
      }
    }
    return null
  } finally { db?.close() }
}
