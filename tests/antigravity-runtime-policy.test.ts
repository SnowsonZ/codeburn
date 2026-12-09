// All paths are source checks; no provider process, network or account is used.
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const source = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8')
function* nativeSources(dir: string): Generator<string> {
  for (const entry of readdirSync(new URL('../' + dir, import.meta.url), { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* nativeSources(path)
    else if (entry.name.endsWith('.swift')) yield path
  }
}

it('does not ship a native, desktop-private or repository CLI Antigravity quota adapter', () => {
  for (const path of [
    'app/electron/quota/antigravity.ts',
    'src/quota/antigravity.ts',
    'mac/Sources/CodeBurnMenubar/Data/AntigravitySubscriptionService.swift',
  ]) expect(existsSync(new URL('../' + path, import.meta.url))).toBe(false)
  for (const path of nativeSources('mac/Sources/CodeBurnMenubar')) {
    expect(source(path), path).not.toMatch(/AntigravitySubscriptionService|GetUserStatus|bootstrapAntigravity|refreshAntigravity|lastAntigravityRefresh/)
  }
  expect(source('src/quota/index.ts')).not.toMatch(/antigravity/i)
  expect(source('app/electron/quota/antigravity-cli.ts')).toContain("const USAGE_ARGS = ['usage', '--json']")
  expect(source('app/electron/main.ts')).toContain('pollAntigravity: fetchAntigravityCliQuota')
})

it('excludes both Antigravity and Gemini from the native quota dock', () => {
  const preferences = source('mac/Sources/CodeBurnMenubar/Data/CapacityDockPreferences.swift')
  const predicate = preferences.match(/^\s*static let supportedProviders\s*=\s*CapacityDockProvider\.allCases\.filter\s*\{([^}]+)\}/m)?.[1]?.trim()
  expect(predicate).toBeTruthy()
  const exclusions = predicate!.split('&&').map(clause => clause.trim().match(/^\$0\s*!=\s*\.([A-Za-z][A-Za-z0-9]*)$/)?.[1])
  expect(exclusions.sort()).toEqual(['antigravity', 'gemini'])
})

it('retains local history without shell/process or network fallback', () => {
  const provider = source('src/providers/antigravity.ts')
  expect(provider).toContain('parseSqliteGenMetadataCalls')
  expect(provider).toContain('parseStatusLineCalls')
  expect(provider).toContain('adoptPreviousVersionCascade')
  expect(provider).not.toMatch(/from ['"](?:node:)?(?:https?|child_process)['"]|GetCascadeTrajectoryGeneratorMetadata|GetUserStatus/)
  expect(source('src/antigravity-statusline.ts')).not.toMatch(/snapshotAntigravityStatusLinePayload/)
})
