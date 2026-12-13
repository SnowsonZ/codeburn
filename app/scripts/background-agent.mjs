#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const LABEL = 'local.codeburn.work-background'
const xml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;')
export function makePlist(executable) {
  if (!path.isAbsolute(executable)) throw new Error('An absolute app executable path is required')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key><array><string>${xml(executable)}</string><string>--codeburn-background-agent</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
  <key>ProcessType</key><string>Background</string>
</dict></plist>\n`
}

export function atomicPlist(file, content) {
  try {
    const info = lstatSync(file)
    if (!info.isFile() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) throw new Error('Unsafe existing LaunchAgent plist')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`
  const fd = openSync(temporary, 'wx', 0o600)
  try { writeFileSync(fd, content); closeSync(fd); renameSync(temporary, file) }
  catch (error) { try { closeSync(fd) } catch {}; try { unlinkSync(temporary) } catch {}; throw error }
}

export async function installPrepared({ plist, content, domain, service, active, run, inspect, wait }) {
  let previous
  try {
    const info = lstatSync(plist)
    if (!info.isFile() || info.isSymbolicLink() || (process.getuid && info.uid !== process.getuid())) throw new Error('Unsafe existing LaunchAgent plist')
    previous = readFileSync(plist)
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (active) {
    const old = inspect()
    run(['bootout', service])
    try { await wait(old.pid, old.start) }
    catch (error) {
      // Give a slow shutdown one further bounded wait; never overlap jobs.
      try {
        await wait(old.pid, old.start)
        if (inspect().loaded) throw new Error('service is still loaded')
        if (!previous) throw new Error('previous plist is unavailable')
        run(['bootstrap', domain, plist])
      } catch (restoreError) {
        const detail = restoreError instanceof Error ? restoreError.message : 'unknown error'
        throw new Error(`Install failed after bootout; previous configuration retained; service state unconfirmed or not restored: ${detail}`)
      }
      throw new Error(`Install failed after bootout; previous service restored: ${error instanceof Error ? error.message : 'shutdown timeout'}`)
    }
  }
  try {
    atomicPlist(plist, content)
    run(['bootstrap', domain, plist])
  } catch (error) {
    let previousRestored = false
    try {
      if (previous) {
        atomicPlist(plist, previous)
        previousRestored = true
      } else {
        try { unlinkSync(plist) } catch (removeError) { if (removeError.code !== 'ENOENT') throw removeError }
      }
      const partial = inspect()
      if (partial.loaded) {
        run(['bootout', service])
        await wait(partial.pid, partial.start)
      }
      if (previous && active) run(['bootstrap', domain, plist])
    } catch (restoreError) {
      const detail = restoreError instanceof Error ? restoreError.message : 'unknown error'
      const state = previousRestored ? 'previous configuration preserved' : 'previous configuration could not be restored'
      throw new Error(`Install failed; ${state}; service could not be restored: ${detail}`)
    }
    throw error
  }
}

function processStart(pid) {
  try { return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim() || undefined }
  catch { return undefined }
}

function serviceInfo(service) {
  const result = spawnSync('/bin/launchctl', ['print', service], { encoding: 'utf8' })
  if (result.status !== 0) return { loaded: false }
  const match = /^\s*pid = (\d+)\s*$/m.exec(result.stdout)
  const pid = match ? Number(match[1]) : undefined
  return { loaded: true, pid, start: pid ? processStart(pid) : undefined }
}

export async function waitForStopped(service, pid, start, timeoutMs = 20_000, inspect = serviceInfo) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const current = inspect(service)
    let alive = false
    if (pid) {
      try { process.kill(pid, 0); alive = true } catch (error) { alive = error.code !== 'ESRCH' }
      if (alive && start) {
        const nowStart = processStart(pid)
        if (nowStart && nowStart !== start) alive = false
      }
    }
    if (!current.loaded && !alive) return
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for background service${pid ? ` PID ${pid}` : ''} to exit; configuration retained on disk, service state unconfirmed`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('The background service requires macOS')
  const [command, bundle] = process.argv.slice(2)
  const plist = path.join(homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`)
  const domain = `gui/${process.getuid()}`
  const service = `${domain}/${LABEL}`
  if (command === 'install') {
    if (!bundle || !path.isAbsolute(bundle)) throw new Error('Usage: background-agent.mjs install /absolute/path/CodeBurn.app')
    const info = path.join(bundle, 'Contents', 'Info.plist')
    const executableName = execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleExecutable', info], { encoding: 'utf8' }).trim()
    if (!executableName || path.basename(executableName) !== executableName) throw new Error('Invalid bundle executable')
    const executable = path.join(bundle, 'Contents', 'MacOS', executableName)
    if (!existsSync(executable)) throw new Error('App executable does not exist')
    // Verify the signed bundle and its actual worker entry before touching an existing service.
    execFileSync('/usr/bin/codesign', ['--verify', '--strict', bundle], { stdio: 'ignore' })
    const entry = path.join(bundle, 'Contents', 'Resources', 'app.asar', 'dist', 'electron', 'main.js')
    const probe = "const fs=require('node:fs');const p=process.argv[1];const s=fs.readFileSync(p,'utf8');if(!s.includes('--codeburn-background-agent')||!s.includes('bootstrapBackgroundAgent'))process.exit(2)"
    execFileSync(executable, ['-e', probe, entry], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'ignore', timeout: 15000 })
    const content = makePlist(executable)
    mkdirSync(path.dirname(plist), { recursive: true })
    const run = args => execFileSync('/bin/launchctl', args, { stdio: 'ignore' })
    const inspect = () => serviceInfo(service)
    const active = inspect().loaded
    await installPrepared({ plist, content, domain, service, active, run, inspect,
      wait: (pid, start) => waitForStopped(service, pid, start) })
    console.log(`Installed ${LABEL}`)
  } else if (command === 'uninstall') {
    const old = serviceInfo(service)
    if (old.loaded) {
      execFileSync('/bin/launchctl', ['bootout', service])
      await waitForStopped(service, old.pid, old.start)
    }
    try { unlinkSync(plist) } catch (error) { if (error.code !== 'ENOENT') throw error }
    console.log(`Removed ${LABEL}`)
  } else if (command === 'status') {
    const result = spawnSync('/bin/launchctl', ['print', service], { encoding: 'utf8' })
    console.log(`label = ${LABEL}`)
    if (result.status === 0) {
      for (const key of ['state', 'pid', 'last exit code']) {
        const line = result.stdout.split('\n').map(line => line.trim()).find(line => line.startsWith(`${key} = `))
        if (line) console.log(line)
      }
    } else console.log('state = not loaded')
    process.exitCode = result.status ?? 1
  } else throw new Error('Usage: background-agent.mjs install /absolute/path/CodeBurn.app | uninstall | status')
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
