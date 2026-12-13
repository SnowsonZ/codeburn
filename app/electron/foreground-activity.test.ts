import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { createForegroundActivity, isForegroundActive, waitForForeground } from './foreground-activity'

it('coordinates a separate process, bounds deferral, and expires after the foreground ends', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codeburn-foreground-'))
  const foreground = createForegroundActivity(dir)
  const end = foreground.begin()
  try {
    expect(isForegroundActive(dir)).toBe(true)
    const script = `const { waitForForeground } = require('./electron/foreground-activity.ts');
      const begin = Date.now(); waitForForeground(process.env.TEST_STATE, new AbortController().signal, 750)
      .then(() => process.stdout.write(String(Date.now() - begin)))`
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_STATE: dir }, timeout: 5000,
    })
    const elapsed = Number(stdout)
    expect(elapsed).toBeGreaterThanOrEqual(700)
    expect(elapsed).toBeLessThan(2500)
    expect(isForegroundActive(dir)).toBe(true)
    end()
    await new Promise(resolve => setTimeout(resolve, 1600))
    expect(isForegroundActive(dir)).toBe(false)
    const start = Date.now()
    await waitForForeground(dir, new AbortController().signal)
    expect(Date.now() - start).toBeLessThan(500)
  } finally { end(); foreground.stop(); rmSync(dir, { recursive: true, force: true }) }
}, 8000)

it('cancels a deferred background start immediately', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codeburn-foreground-'))
  const foreground = createForegroundActivity(dir)
  const end = foreground.begin()
  try {
    const controller = new AbortController()
    const waiting = waitForForeground(dir, controller.signal)
    controller.abort(new Error('cancelled'))
    await expect(waiting).rejects.toThrow('cancelled')
  } finally { end(); foreground.stop(); rmSync(dir, { recursive: true, force: true }) }
})
