import { describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'

const CLI_ENTRY = ['--import', 'tsx', resolve(process.cwd(), 'src/cli.ts')]

const MULTI_DEVICE_COMMANDS = [
  'status',
  'report',
  'overview',
  'models',
  'sessions',
  'compare',
  'compare-periods',
  'yield',
  'spend',
  'optimize',
  'audit',
  'export',
]

describe('T2.3 CLI --device and --account flags', () => {
  it.each(MULTI_DEVICE_COMMANDS)('registers --device and --account on %s', cmd => {
    const help = execFileSync(process.execPath, [...CLI_ENTRY, cmd, '--help'], {
      encoding: 'utf-8',
    })
    expect(help, `${cmd} should advertise --device`).toContain('--device <spec>')
    expect(help, `${cmd} should advertise --account`).toContain('--account <spec>')
  })

  it('allows --device all and --account all orthogonally with --provider and --project', () => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-cli-flags-'))
    try {
      const out = execFileSync(
        process.execPath,
        [...CLI_ENTRY, 'status', '--format', 'menubar-json', '--device', 'all', '--account', 'all', '--provider', 'claude', '--no-optimize', '--no-timeline'],
        {
          encoding: 'utf-8',
          timeout: 30_000,
          env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn') },
        },
      )
      const parsed = JSON.parse(out) as { current?: { label?: string } }
      expect(parsed.current?.label).toBeTruthy()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('allows --scope combined orthogonally with --provider when Hub is configured', () => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-cli-hub-combined-'))
    try {
      const cfgDir = join(home, '.config', 'codeburn')
      mkdirSync(cfgDir, { recursive: true })
      writeFileSync(
        join(cfgDir, 'config.json'),
        JSON.stringify({ hubs: [{ id: 'home', name: 'Home', url: 'https://home.tailnet.ts.net' }] }),
      )
      const out = execFileSync(
        process.execPath,
        [...CLI_ENTRY, 'status', '--format', 'menubar-json', '--scope', 'combined', '--provider', 'claude', '--no-optimize', '--no-timeline'],
        {
          encoding: 'utf-8',
          timeout: 30_000,
          env: { ...process.env, HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, '.cache', 'codeburn') },
        },
      )
      const parsed = JSON.parse(out) as { current?: { label?: string } }
      expect(parsed.current?.label).toBeTruthy()
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
