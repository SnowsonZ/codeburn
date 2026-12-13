import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'

const source = `
  const { widgetDiagnostic } = require('./electron/widget-diagnostic.ts')
  process.stdout.write('ready\\n')
  process.stdin.once('data', () => {
    widgetDiagnostic({ stage: 'startup', result: 'started' })
    setTimeout(() => {
      if (process.env.TEST_WIDGET_CRASH === '1') throw new Error('unrelated failure')
      process.stdout.write('alive\\n')
    }, 100)
  })
`

async function runDiagnostic(closePipe: boolean, crash = false) {
  const child = spawn(process.execPath, ['--import', 'tsx', '-e', source], {
    cwd: process.cwd(), stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, TEST_WIDGET_CRASH: crash ? '1' : '0' },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  await once(child.stdout, 'data')
  if (closePipe) child.stderr.destroy()
  child.stdin.end('go')
  const [code, signal] = await once(child, 'close')
  return { code, signal, stdout, stderr }
}

describe('widget diagnostic output', () => {
  it('continues running after its stderr reader closes', async () => {
    const result = await runDiagnostic(true)
    expect(result.code).toBe(0)
    expect(result.signal).toBeNull()
    expect(result.stdout).toContain('alive')
  })

  it('emits diagnostics when stderr is open', async () => {
    const result = await runDiagnostic(false)
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('{"stage":"startup","result":"started"}')
    expect(result.stdout).toContain('alive')
  })

  it('does not suppress unrelated exceptions', async () => {
    const result = await runDiagnostic(false, true)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('unrelated failure')
  })
})
