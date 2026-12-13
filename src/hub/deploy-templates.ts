import { execFileSync, spawnSync } from 'child_process'
import { existsSync } from 'fs'
import { mkdir, unlink, writeFile } from 'fs/promises'
import { homedir } from 'os'
import { join } from 'path'
import { setTimeout as delay } from 'timers/promises'

import { DEFAULT_HUB_PORT } from './server.js'

export const HUB_LAUNCH_AGENT_LABEL = 'local.codeburn.hub'

export type LaunchAgentOptions = {
  port?: number
  dataDir?: string
  widgetKeyFile?: string
  nodePath?: string
  cliEntryPath?: string
  logDir?: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

/**
 * Resolve Node executable path without hardcoding Apple Silicon `/opt/homebrew/bin/*`.
 * Honors `CODEBURN_HUB_NODE` override first, then `process.execPath`.
 */
export function resolveHubNodePath(override?: string): string {
  return override?.trim() || process.env['CODEBURN_HUB_NODE']?.trim() || process.execPath
}

/**
 * Probe `tailscale` binary across Intel Homebrew (`/usr/local/bin`),
 * Apple Silicon Homebrew (`/opt/homebrew/bin`), macOS App bundle, and `PATH`.
 */
export function detectTailscaleBinary(): string | null {
  const candidates = [
    '/usr/local/bin/tailscale',
    '/opt/homebrew/bin/tailscale',
    '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  const which = spawnSync('/usr/bin/which', ['tailscale'], { encoding: 'utf-8' })
  if (which.status === 0 && which.stdout.trim()) {
    return which.stdout.trim()
  }
  return null
}

export function launchAgentPlistPath(homeDir = homedir()): string {
  return join(homeDir, 'Library', 'LaunchAgents', `${HUB_LAUNCH_AGENT_LABEL}.plist`)
}

export function buildHubLaunchAgentPlist(opts: LaunchAgentOptions = {}): string {
  const port = opts.port ?? DEFAULT_HUB_PORT
  const nodeBin = resolveHubNodePath(opts.nodePath)
  const cliEntry = opts.cliEntryPath ?? process.argv[1] ?? join(process.cwd(), 'dist', 'cli.js')
  const args = [nodeBin, cliEntry, 'hub', '--port', String(port)]
  if (opts.dataDir) args.push('--data-dir', opts.dataDir)
  if (opts.widgetKeyFile) args.push('--widget-key-file', opts.widgetKeyFile)

  const logDir = opts.logDir ?? join(homedir(), 'Library', 'Logs', 'CodeBurn')
  const stdoutLog = join(logDir, 'hub.stdout.log')
  const stderrLog = join(logDir, 'hub.stderr.log')

  const xmlString = (v: string) => `<string>${escapeXml(v)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(HUB_LAUNCH_AGENT_LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${args.map(xmlString).join('\n    ')}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  ${xmlString(stdoutLog)}
  <key>StandardErrorPath</key>
  ${xmlString(stderrLog)}
</dict>
</plist>
`
}

export async function installHubLaunchAgent(opts: LaunchAgentOptions = {}): Promise<{
  plistPath: string
  tailscaleBin: string | null
  port: number
}> {
  if (process.platform !== 'darwin') {
    throw new Error('install-service currently supports macOS LaunchAgent only')
  }
  const port = opts.port ?? DEFAULT_HUB_PORT
  const agentsDir = join(homedir(), 'Library', 'LaunchAgents')
  const logDir = opts.logDir ?? join(homedir(), 'Library', 'Logs', 'CodeBurn')
  await mkdir(agentsDir, { recursive: true })
  await mkdir(logDir, { recursive: true, mode: 0o700 })

  const plistPath = launchAgentPlistPath()
  const plist = buildHubLaunchAgentPlist({ ...opts, port, logDir })
  await writeFile(plistPath, plist, { mode: 0o600 })

  const uid = process.getuid ? process.getuid() : 0
  const domain = `gui/${uid}`
  const service = `${domain}/${HUB_LAUNCH_AGENT_LABEL}`
  const isLoaded = () => spawnSync('/bin/launchctl', ['print', service]).status === 0

  if (isLoaded()) {
    execFileSync('/bin/launchctl', ['bootout', service], { stdio: 'inherit' })
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && isLoaded()) {
      await delay(100)
    }
  }
  execFileSync('/bin/launchctl', ['bootstrap', domain, plistPath], { stdio: 'inherit' })

  return {
    plistPath,
    tailscaleBin: detectTailscaleBinary(),
    port,
  }
}

export async function uninstallHubLaunchAgent(): Promise<{ removed: boolean; plistPath: string }> {
  if (process.platform !== 'darwin') {
    throw new Error('uninstall-service currently supports macOS LaunchAgent only')
  }
  const plistPath = launchAgentPlistPath()
  const uid = process.getuid ? process.getuid() : 0
  const service = `gui/${uid}/${HUB_LAUNCH_AGENT_LABEL}`
  const isLoaded = spawnSync('/bin/launchctl', ['print', service]).status === 0
  if (isLoaded) {
    execFileSync('/bin/launchctl', ['bootout', service], { stdio: 'inherit' })
  }
  let removed = false
  try {
    await unlink(plistPath)
    removed = true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  }
  return { removed, plistPath }
}
