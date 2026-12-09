import { readFileSync } from 'node:fs'

import { Command } from 'commander'
import { describe, expect, it, vi } from 'vitest'

const cliSource = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
const windowsSource = readFileSync(new URL('../windows/src-tauri/src/cli.rs', import.meta.url), 'utf8')
const required = '--require-no-gemini-code-assist'

// Exercise the same Commander command/option semantics as the old and current
// quota command, with the action replaced so even a regression cannot talk to
// any provider. Read the mandatory argv and option lists from source.
function quotaParser(optionFlags: string[], action: () => void): Command {
  const root = new Command()
    .exitOverride()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
  const quota = root.command('quota')
  for (const flag of optionFlags) quota.option(flag)
  quota.action(action)
  return root
}

describe('Windows quota CLI compatibility guard', () => {
  const quotaCommand = cliSource.split(".command('quota')")[1]!.split('.action(')[0]!
  const windowsQuota = windowsSource.slice(windowsSource.indexOf('pub async fn fetch_quota('), windowsSource.indexOf('pub async fn export_to('))
  const flags = Array.from(quotaCommand.matchAll(/\.option\('([^']+)'/g), match => match[1]!)
  const argv = Array.from(windowsQuota.match(/vec!\[([^\]]+)\]/)![1]!.matchAll(/"([^"]+)"/g), match => match[1]!)

  it('does not dispatch on a legacy CLI and never retries without the marker', () => {
    const legacyAction = vi.fn()
    expect(argv).toContain(required)
    expect(windowsQuota.match(/\.run_capture_with_env\(/g)).toHaveLength(1)
    expect(windowsQuota).toContain('DockQuota::CliOutdated')
    expect(() => quotaParser(flags.filter(flag => flag !== required), legacyAction).parse(argv, { from: 'user' }))
      .toThrow('unknown option')
    expect(legacyAction).not.toHaveBeenCalled()
  })

  it('accepts the capability marker in both ordinary and Claude-profile mode', () => {
    const action = vi.fn()
    quotaParser(flags, action).parse(argv, { from: 'user' })
    quotaParser(flags, action).parse([...argv, '--claude-profiles'], { from: 'user' })
    expect(action).toHaveBeenCalledTimes(2)
  })
})
