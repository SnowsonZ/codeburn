import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { beginColdHydration } from '../src/session-cache.js'

describe('desktop bounded hydration wait', () => {
  it('reports timeout without stealing a live hydration lock', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'desktop-hydration-'))
    const old = process.env['CODEBURN_CACHE_DIR']
    process.env['CODEBURN_CACHE_DIR'] = dir
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    try {
      await new Promise<void>((resolve, reject) => { holder.once('spawn', resolve); holder.once('error', reject) })
      await mkdir(dir, { recursive: true })
      const path = join(dir, 'hydrating.lock')
      const body = JSON.stringify({ pid: holder.pid, at: Date.now() })
      await writeFile(path, body)
      const started = Date.now()
      const handle = await beginColdHydration(true, 100)
      expect(handle.waited).toBe(true)
      expect(handle.timedOut).toBe(true)
      expect(Date.now() - started).toBeLessThan(3000)
      expect(await readFile(path, 'utf8')).toBe(body)
      await handle.release()
      expect(await readFile(path, 'utf8')).toBe(body)
    } finally {
      holder.kill('SIGKILL')
      if (old === undefined) delete process.env['CODEBURN_CACHE_DIR']
      else process.env['CODEBURN_CACHE_DIR'] = old
      await rm(dir, { recursive: true, force: true })
    }
  })
})
