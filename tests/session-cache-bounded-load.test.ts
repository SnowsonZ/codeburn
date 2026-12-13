// A ranged load holds the cached files its range cannot report on as stubs.
// These pin what that must never cost: a save leaves the pieces of stubs
// alone, a single-line v9 shard re-lays out into pieces, and a wider request
// in the same process loads the members it now needs.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { existsSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  CACHE_VERSION,
  cacheStubs,
  clearLoadCacheMemo,
  shardMemoStats,
  evictShardMemo,
  computeEnvFingerprint,
  loadCache,
  markCacheDirty,
  monthScopeForRange,
  saveCache,
  sessionCacheDir,
  type CachedFile,
  type SessionCache,
} from '../src/session-cache.js'

let TMP_DIR: string

beforeEach(async () => {
  TMP_DIR = join(tmpdir(), `codeburn-bounded-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
  process.env['CODEBURN_CACHE_DIR'] = TMP_DIR
  await mkdir(TMP_DIR, { recursive: true })
  clearLoadCacheMemo()
})

afterEach(async () => {
  if (existsSync(TMP_DIR)) await rm(TMP_DIR, { recursive: true })
})

function fileAt(day: string, key: string, extraTurns = 0): CachedFile {
  const turn = (i: number): CachedFile['turns'][number] => {
    const timestamp = `2026-05-${day}T1${i}:00:00.000Z`
    return {
      timestamp,
      sessionId: key,
      userMessage: 'go',
      calls: [{
        provider: 'claude',
        model: 'claude-sonnet-4-20250514',
        usage: { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0, cacheCreationOneHourTokens: 0 },
        costUSD: 0.01,
        speed: 'standard',
        timestamp,
        tools: [],
        bashCommands: [],
        skills: [],
        subagentTypes: [],
        deduplicationKey: `${key}-${i}`,
      }],
    }
  }
  return { fingerprint: { dev: 1, ino: key.length, mtimeMs: 3, sizeBytes: 4 }, lastCompleteLineOffset: 9, mcpInventory: [], turns: Array.from({ length: 1 + extraTurns }, (_, i) => turn(i)) }
}

const day20 = monthScopeForRange(new Date('2026-05-20T00:00:00.000Z'), new Date('2026-05-20T23:59:59.999Z'))

async function publish(files: Record<string, CachedFile>): Promise<void> {
  const cache: SessionCache = { version: CACHE_VERSION, complete: true, providers: { claude: { envFingerprint: computeEnvFingerprint('claude'), files } } }
  markCacheDirty(cache, 'claude')
  expect(await saveCache(cache)).toBe(true)
  clearLoadCacheMemo()
}

async function pieceOf(day: string): Promise<{ name: string; text: string }> {
  const dir = sessionCacheDir()
  const envelope = JSON.parse(await readFile(join(dir, 'envelope.json'), 'utf-8'))
  const index = JSON.parse(await readFile(join(dir, envelope.providers.claude.index), 'utf-8'))
  const name = index.pieces[`2026-05-${day}`] as string
  return { name, text: await readFile(join(dir, name), 'utf-8') }
}

describe('bounded ranged load', () => {
  it('never publishes the partial result of a cancelled range load', async () => {
    await publish({ '/x': fileAt('20', 'x'), '/y': fileAt('02', 'y') })
    const controller = new AbortController()
    const read = loadCache({ ...day20, signal: controller.signal }, true)
    controller.abort()
    await expect(read).rejects.toMatchObject({ name: 'AbortError' })
    const next = await loadCache(day20)
    expect(next.providers.claude!.files['/x']).toEqual(fileAt('20', 'x'))
    expect(cacheStubs(next, 'claude')?.has('/y')).toBe(true)
  })

  it('keeps dedup keys for a recently touched Codex file with old calls, without loading the transcript', async () => {
    const old = fileAt('20', 'old')
    old.fingerprint.mtimeMs = Date.parse('2026-12-05T00:00:00Z')
    const cache: SessionCache = { version: CACHE_VERSION, complete: true, providers: {
      codex: { envFingerprint: computeEnvFingerprint('codex'), files: { '/old': old } },
    } }
    markCacheDirty(cache, 'codex')
    await saveCache(cache)
    clearLoadCacheMemo()
    const narrow = await loadCache(monthScopeForRange(new Date('2026-12-01'), new Date('2026-12-10')))
    expect(narrow.providers.codex!.files).toEqual({})
    expect(cacheStubs(narrow, 'codex')?.get('/old')?.keys).toEqual([['old-0']])
    expect((await loadCache()).providers.codex!.files['/old']).toEqual(old)
  })

  it('keeps untouched providers on disk while a scoped refresh publishes its own changes', async () => {
    await publish({ '/p/x.jsonl': fileAt('20', 'x') })
    const piece = await pieceOf('20')
    const scoped = await loadCache({ ...day20, provider: 'hermes' }, true)
    expect(scoped.providers.claude!.files).toEqual({})
    scoped.providers.hermes = { envFingerprint: computeEnvFingerprint('hermes'), files: { '/p/y': fileAt('20', 'y') } }
    markCacheDirty(scoped, 'hermes')
    expect(await saveCache(scoped)).toBe(true)
    expect(await pieceOf('20')).toEqual(piece)
    const full = await loadCache(day20)
    expect(full.providers.claude!.files['/p/x.jsonl']).toEqual(fileAt('20', 'x'))
    expect(full.providers.hermes!.files['/p/y']).toEqual(fileAt('20', 'y'))
  })

  it('reuses ranged members across scopes without sharing mutable objects', async () => {
    await publish({ '/p/x.jsonl': fileAt('20', 'x') })
    const first = await loadCache(day20)
    expect(shardMemoStats().entries).toBeGreaterThan(0)
    first.providers.claude!.files['/p/x.jsonl']!.turns[0]!.userMessage = 'changed'
    const secondScope = monthScopeForRange(new Date('2026-04-19T00:00:00Z'), new Date('2026-05-21T23:59:59Z'))
    const second = await loadCache(secondScope)
    expect(second.providers.claude!.files['/p/x.jsonl']!.turns[0]!.userMessage).toBe('go')
    expect(shardMemoStats().bytes).toBeGreaterThan(0)
    const piece = await pieceOf('20')
    await writeFile(join(sessionCacheDir(), piece.name), '{broken')
    const thirdScope = monthScopeForRange(new Date('2026-03-19T00:00:00Z'), new Date('2026-05-21T23:59:59Z'))
    const third = await loadCache(thirdScope)
    expect(third.providers.claude!.files['/p/x.jsonl']).toBeUndefined()
    evictShardMemo(Date.now(), 0)
    expect(shardMemoStats()).toEqual({ entries: 0, bytes: 0 })
  })

  it('rewrites only the pieces that changed, and keeps full-load order', async () => {
    await publish({ '/p/x.jsonl': fileAt('20', 'x'), '/p/y.jsonl': fileAt('02', 'y'), '/p/w.jsonl': fileAt('03', 'w') })
    const y = await pieceOf('02')
    const w = await pieceOf('03')
    const x = await pieceOf('20')
    expect(x.text.startsWith('{\n')).toBe(true)
    expect(JSON.parse(x.text)).toEqual({ '/p/x.jsonl': fileAt('20', 'x') })

    const cache = await loadCache(day20)
    const section = cache.providers['claude']!
    expect(Object.keys(section.files)).toEqual(['/p/x.jsonl'])
    expect([...cacheStubs(cache, 'claude')!.keys()]).toEqual(['/p/y.jsonl', '/p/w.jsonl'])

    // What a re-parse does: delete, then install; plus one new file.
    delete section.files['/p/x.jsonl']
    section.files['/p/x.jsonl'] = fileAt('20', 'x', 1)
    section.files['/p/z.jsonl'] = fileAt('21', 'z')
    markCacheDirty(cache, 'claude', '/p/x.jsonl')
    markCacheDirty(cache, 'claude', '/p/z.jsonl')
    expect(await saveCache(cache)).toBe(true)

    // The stubs' pieces are not touched at all.
    expect(await pieceOf('02')).toEqual(y)
    expect(await pieceOf('03')).toEqual(w)
    const after = await pieceOf('20')
    expect(after.name).not.toBe(x.name)
    expect(JSON.parse(after.text)).toEqual({ '/p/x.jsonl': fileAt('20', 'x', 1) })

    // Dirty but unchanged: the published piece is kept.
    markCacheDirty(cache, 'claude', '/p/x.jsonl')
    expect(await saveCache(cache)).toBe(true)
    expect((await pieceOf('20')).name).toBe(after.name)

    // A full load would hold the re-parsed file after the loaded ones.
    clearLoadCacheMemo()
    const full = await loadCache()
    expect(Object.keys(full.providers['claude']!.files)).toEqual(['/p/y.jsonl', '/p/w.jsonl', '/p/x.jsonl', '/p/z.jsonl'])
    expect(full.providers['claude']!.files['/p/x.jsonl']).toEqual(fileAt('20', 'x', 1))
  })

  it('a parse load reads only the gone files of a section under an old parse version, and a save keeps the rest', async () => {
    const present = join(TMP_DIR, 'present.jsonl')
    await writeFile(present, '')
    const stale: SessionCache = { version: CACHE_VERSION, complete: true, providers: { claude: { envFingerprint: 'old-parse-version', files: { [present]: fileAt('20', 'p'), '/p/gone.jsonl': fileAt('21', 'g') } } } }
    markCacheDirty(stale, 'claude')
    expect(await saveCache(stale)).toBe(true)
    clearLoadCacheMemo()
    const before = await pieceOf('20')

    const cache = await loadCache(undefined, true)
    expect(Object.keys(cache.providers['claude']!.files)).toEqual(['/p/gone.jsonl'])
    markCacheDirty(cache, 'claude', '/p/gone.jsonl')
    expect(await saveCache(cache)).toBe(true)
    expect(await pieceOf('20')).toEqual(before)
  })

  it('re-lays a single-line v9 shard out and still loads stubs from its pieces', async () => {
    const files = { '/p/x.jsonl': fileAt('20', 'x'), '/p/y.jsonl': fileAt('02', 'y') }
    const v9 = join(TMP_DIR, 'session-cache.v9')
    await mkdir(v9, { recursive: true })
    await writeFile(join(v9, 'claude.2026-05.0123456789abcdef.json'), JSON.stringify(files))
    await writeFile(join(v9, 'envelope.json'), JSON.stringify({
      version: 9, complete: true, nonce: 'legacy',
      providers: { claude: { envFingerprint: computeEnvFingerprint('claude'), complete: true, shards: { '2026-05': { name: 'claude.2026-05.0123456789abcdef.json', until: '2026-05' } } } },
    }))

    const cache = await loadCache(day20)
    expect(existsSync(v9)).toBe(false)
    expect(Object.keys(cache.providers['claude']!.files)).toEqual(['/p/x.jsonl'])
    expect([...cacheStubs(cache, 'claude')!.keys()]).toEqual(['/p/y.jsonl'])
    expect(JSON.parse((await pieceOf('02')).text)).toEqual({ '/p/y.jsonl': fileAt('02', 'y') })

    // A wider request in this process loads the stub from its piece.
    const wider = await loadCache(monthScopeForRange(new Date('2026-05-01T00:00:00.000Z'), new Date('2026-05-20T23:59:59.999Z')))
    expect(wider).toBe(cache)
    expect(cacheStubs(cache, 'claude')!.size).toBe(0)
    expect(cache.providers['claude']!.files).toEqual(files)
  })

  it('reads the same members as a full load for every range', async () => {
    const files = { '/p/a.jsonl': fileAt('01', 'a'), '/p/b.jsonl': fileAt('15', 'b', 2), '/p/c.jsonl': fileAt('20', 'c') }
    await publish(files)
    for (const [from, to] of [['01', '01'], ['15', '15'], ['02', '14'], ['01', '31']]) {
      clearLoadCacheMemo()
      const cache = await loadCache(monthScopeForRange(new Date(`2026-05-${from}T00:00:00.000Z`), new Date(`2026-05-${to}T23:59:59.999Z`)))
      const held = { ...cache.providers['claude']!.files }
      for (const [path, stub] of cacheStubs(cache, 'claude') ?? []) {
        expect(stub.keys).toEqual(files[path as keyof typeof files].turns.map(t => t.calls.map(c => c.deduplicationKey)))
        expect(stub.fingerprint).toEqual(files[path as keyof typeof files].fingerprint)
        held[path] = files[path as keyof typeof files]
      }
      expect(held).toEqual(files)
    }
  })
})
