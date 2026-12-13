import { Command } from 'commander'
import { hostname } from 'os'

import { readConfig } from '../config.js'
import { loadPricing } from '../models.js'
import { registerWithHub } from './auth-store.js'
import { installHubLaunchAgent, uninstallHubLaunchAgent } from './deploy-templates.js'
import { MirrorStore } from './mirror-store.js'
import { DEFAULT_HUB_HOST, DEFAULT_HUB_PORT, HubServer } from './server.js'

export function registerHubCommands(program: Command): void {
  const hubCmd = program
    .command('hub')
    .description('Run or manage the multi-device CodeBurn Hub')
    .option('--port <number>', 'Port to listen on', v => parseInt(v, 10), DEFAULT_HUB_PORT)
    .option('--host <host>', 'Host address to bind', DEFAULT_HUB_HOST)
    .option('--data-dir <dir>', 'Hub data directory for mirrors and tokens')
    .option('--widget-key-file <path>', 'Path to 64-hex widget access key file')
    .action(async (opts: { port: number; host: string; dataDir?: string; widgetKeyFile?: string }) => {
      const server = new HubServer({
        port: opts.port,
        host: opts.host,
        dataDir: opts.dataDir,
        widgetKeyFile: opts.widgetKeyFile,
      })
      const addr = await server.start()
      process.stdout.write(`codeburn hub listening on ${addr.url}\n`)
      process.stdout.write(`  Data dir: ${server.dataDir}\n`)
      process.stdout.write(`  Pairing key file: ${server.pairingKeyFile}\n`)
      process.stdout.write(`  Fingerprint: ${server.getIdentity().fingerprint}\n`)
      await new Promise<void>(resolve => {
        const shutdown = () => {
          void server.stop().finally(() => resolve())
        }
        process.once('SIGINT', shutdown)
        process.once('SIGTERM', shutdown)
      })
    })

  hubCmd
    .command('register <url>')
    .description('Register this device with a CodeBurn Hub')
    .option('--id <id>', 'Hub identifier')
    .option('--name <name>', 'Friendly hub name')
    .option('--device-name <name>', 'Friendly name for this device')
    .option('--pairing-key <key>', 'Home Hub pairing key or one-time pairing code')
    .option('--pairing-key-file <path>', 'Path to Home Hub pairing key file')
    .option('--device-id <id>', 'Existing device ID to re-pair')
    .option('--re-pair', 'Authorize re-pairing an existing device ID with a new identity fingerprint')
    .option('--format <format>', 'Output format: text, json', 'text')
    .action(async (url: string, opts: { id?: string; name?: string; deviceName?: string; pairingKey?: string; pairingKeyFile?: string; rePair?: boolean; deviceId?: string; format?: string }) => {
      try {
        const result = await registerWithHub(url, {
          hubId: opts.id,
          hubName: opts.name,
          deviceName: opts.deviceName,
          pairingKey: opts.pairingKey || process.env.CODEBURN_HUB_PAIRING_KEY,
          deviceId: opts.deviceId,
          pairingKeyFile: opts.pairingKeyFile,
          rePair: Boolean(opts.rePair),
        })
        if (opts.format === 'json') {
          console.log(JSON.stringify(result, null, 2))
          return
        }
        console.log(`\n  Registered with hub "${result.hubId}" (${result.url})`)
        console.log(`  Device ID: ${result.deviceId}\n`)
      } catch (err) {
        console.error(`\n  codeburn hub register: ${err instanceof Error ? err.message : String(err)}\n`)
        process.exitCode = 1
      }
    })

  hubCmd.command('why-listen').description('Serve safe Why diagnostics over authenticated Hub polling')
    .option('--parent-stdin', 'Exit when the parent closes stdin')
    .action(async (opts: { parentStdin?: boolean }) => {
      if (opts.parentStdin) {
        process.stdin.once('end', () => process.exit(0))
        process.stdin.resume()
      }
      const { runWhyWorker } = await import('./client.js')
      await runWhyWorker()
    })

  hubCmd
    .command('status')
    .description('Show configured hubs and local mirrored devices')
    .option('--format <format>', 'Output format: text, json', 'text')
    .action(async (opts: { format?: string }) => {
      const config = await readConfig()
      const store = new MirrorStore()
      const meta = await store.readDevicesMeta()
      const payload = {
        deviceName: config.deviceName || hostname(),
        hubs: config.hubs ?? [],
        mirroredDevices: Object.values(meta.devices),
        cursors: meta.cursors,
      }
      if (opts.format === 'json') {
        console.log(JSON.stringify(payload, null, 2))
        return
      }
      console.log(`\n  Device: ${payload.deviceName}`)
      console.log(`  Hubs (${payload.hubs.length}):`)
      for (const h of payload.hubs) {
        console.log(`    - ${h.name} (${h.id}): ${h.url}`)
      }
      console.log(`  Mirrored devices (${payload.mirroredDevices.length}):`)
      for (const d of payload.mirroredDevices) {
        console.log(`    - ${d.name} (${d.id}) lastSync=${d.lastSyncAt ?? 'never'}`)
      }
      console.log('')
    })

  hubCmd
    .command('sync')
    .description('Run an incremental push + pull sync with the configured Hub')
    .option('--force', 'Ignore stored cursors and perform a full resync')
    .option('--history-from <date>', 'Backfill session details from this local date (YYYY-MM-DD), inclusive')
    .option('--urgent', 'Skip auxiliary collectors for a bounded shutdown sync')
    .option('--format <format>', 'Output format: text, json', 'text')
    .action(async (opts: { force?: boolean; urgent?: boolean; historyFrom?: string; format?: string }) => {
      const { syncOnce } = await import('./client.js')
      // The desktop bounds both periodic and shutdown sync; live pricing is
      // refreshed by status, while sync consumes the disk cache or snapshot.
      await loadPricing({ allowNetwork: false })
      let antigravityQuota: unknown
      try { antigravityQuota = JSON.parse(process.env.CODEBURN_HUB_ANTIGRAVITY ?? 'null') } catch { /* ignore malformed optional sample */ }
      let zcodeQuota: unknown
      try { zcodeQuota = JSON.parse(process.env.CODEBURN_HUB_ZCODE ?? 'null') } catch { /* ignore malformed optional sample */ }
      const result = await syncOnce({ force: Boolean(opts.force), urgent: Boolean(opts.urgent), historyFrom: opts.historyFrom, antigravityQuota, zcodeQuota })
      if (opts.format === 'json') {
        console.log(JSON.stringify(result, null, 2))
        if (!result.ok) process.exitCode = 1
        return
      }
      if (result.skipped) {
        console.log('\n  No Hub configured. Run `codeburn hub register <url>` first.\n')
        return
      }
      if (!result.ok) {
        console.error(`\n  Hub sync failed: ${result.error ?? 'unknown error'}\n`)
        process.exitCode = 1
        return
      }
      console.log(`\n  Synced with hub "${result.hubId}": pushed ${result.pushedSessions} session(s), pulled ${result.pulledBundles} device bundle(s).\n`)
    })

  hubCmd
    .command('install-service')
    .description('Install macOS LaunchAgent for home Hub hosting')
    .option('--port <number>', 'Port to listen on', v => parseInt(v, 10), DEFAULT_HUB_PORT)
    .option('--data-dir <dir>', 'Hub data directory')
    .option('--widget-key-file <path>', 'Widget access key file path')
    .action(async (opts: { port: number; dataDir?: string; widgetKeyFile?: string }) => {
      try {
        const res = await installHubLaunchAgent({
          port: opts.port,
          dataDir: opts.dataDir,
          widgetKeyFile: opts.widgetKeyFile,
        })
        const tsCmd = res.tailscaleBin ?? 'tailscale'
        const serveArgs = ['serve', '--bg', '--https=443', `http://${DEFAULT_HUB_HOST}:${res.port}`].join(' ')
        console.log(`\n  Installed LaunchAgent: ${res.plistPath}`)
        console.log(`  Expose over private HTTPS: ${tsCmd} ${serveArgs}`)
        console.log('  Tip: Enable "Prevent automatic sleeping when the display is off" in macOS Energy settings.\n')
      } catch (err) {
        console.error(`\n  codeburn hub install-service: ${err instanceof Error ? err.message : String(err)}\n`)
        process.exitCode = 1
      }
    })

  hubCmd
    .command('uninstall-service')
    .description('Unload and remove the macOS LaunchAgent')
    .action(async () => {
      try {
        const res = await uninstallHubLaunchAgent()
        console.log(res.removed
          ? `\n  Removed LaunchAgent: ${res.plistPath}\n`
          : `\n  LaunchAgent was not installed (${res.plistPath}).\n`)
      } catch (err) {
        console.error(`\n  codeburn hub uninstall-service: ${err instanceof Error ? err.message : String(err)}\n`)
        process.exitCode = 1
      }
    })
}
