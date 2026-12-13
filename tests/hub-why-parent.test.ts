import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'

it('ends the internal Why worker on parent EOF while the standalone command remains running', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-why-parent-'))
  const start = (internal: boolean) => spawn(process.execPath,
    ['--import', 'tsx', 'src/main.ts', 'hub', 'why-listen', ...(internal ? ['--parent-stdin'] : [])],
    { cwd: process.cwd(), env: { ...process.env, HOME: home }, stdio: ['pipe', 'ignore', 'ignore'] })
  const internal = start(true)
  const standalone = start(false)
  try {
    internal.stdin.end()
    standalone.stdin.end()
    const [code] = await Promise.race([once(internal, 'exit'), new Promise<never>((_, reject) => setTimeout(() => reject(new Error('worker did not exit')), 8000))])
    expect(code).toBe(0)
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(standalone.exitCode).toBeNull()
  } finally {
    internal.kill()
    standalone.kill()
    await rm(home, { recursive: true, force: true })
  }
}, 15000)
