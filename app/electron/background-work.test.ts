import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)

it('runs without a GUI, retries offline sync, refreshes quotas and writes remote v2 usage', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-background-work-'))
  try {
    const container = path.join(home, 'Library', 'Containers', 'local.codeburn.bigmodel.widgets', 'Data')
    const sessions = path.join(home, '.cache', 'codeburn', 'mirrors', 'remote', 'sessions')
    await mkdir(container, { recursive: true })
    await mkdir(sessions, { recursive: true })
    await writeFile(path.join(sessions, '2020-01.json'), '[]')
    const script = `
      const Module = require('node:module'), fs = require('node:fs'), path = require('node:path')
      const original = Module._load; let syncs = 0, quotaReads = 0, codexReads = 0, syncsAtRetry = 0
      const home = process.env.TEST_HOME
      const now = new Date(), day = [now.getFullYear(), now.getMonth()+1, now.getDate()].map(v => String(v).padStart(2,'0')).join('-')
      const window = { label: 'Weekly', percent: 0.3, resetsAt: null }
      const quota = provider => ({ provider, connection:'connected', primary:window, details:[], planLabel:null, footerLines:[] })
      Module._load = function(id, parent, main) {
        if (id === './cli' && parent.filename.endsWith('background-work.ts')) return {
          startHubWhyWorker: () => ({ stop() {}, running: () => true }),
          spawnCli: async args => {
            if (args[0] === '_widget-mirror-today') return { day, records:[{day,deviceId:'remote',accountId:'acct',agent:'codex',tokens:10,input:8,cached:3}] }
            if (args[args.indexOf('--provider')+1] === 'codex') {
              if (++codexReads === 1) return { stale: true, history:{daily:[]} }
              syncsAtRetry = syncs
            }
            return { history:{daily:[]} }
          },
          spawnCliAction: async () => { if (++syncs === 1) throw Error('offline'); return {ok:true} },
        }
        if (id === './bridge-handlers' && parent.filename.endsWith('background-work.ts')) return { hasConfiguredHubs: () => true }
        if (id === './quota/widget-refresh' && parent.filename.endsWith('background-work.ts')) return { createWidgetQuotaReader: () => async () => { quotaReads++; return [quota('codex'),quota('zcode')] } }
        if (id === './quota/antigravity-cli' && parent.filename.endsWith('background-work.ts')) return { fetchAntigravityCliQuota: async () => ({connection:'disconnected',details:[]}) }
        if (id === './quota/zcode' && parent.filename.endsWith('background-work.ts')) return { fetchZcodeQuota: async () => ({quota:quota('zcode')}) }
        return original.apply(this, arguments)
      }
      const { startBackgroundWork } = require('./electron/background-work.ts')
      const work = startBackgroundWork({ home, widgetAvailable:true, syncIntervalMs:40, widgetCadenceMs:50, immediateSync:true })
      const file = path.join(home,'Library','Containers','local.codeburn.bigmodel.widgets','Data','Library','Application Support','CodeBurn Widgets','snapshot.json')
      let attempts = 0
      const timer = setInterval(() => {
        let snapshot; try { snapshot=JSON.parse(fs.readFileSync(file,'utf8')) } catch {}
        if (snapshot && syncs >= 2 && quotaReads >= 1) {
          clearInterval(timer); work.stop()
          const remote = snapshot.usage.records.find(r => r.deviceId==='remote' && r.accountId==='acct' && r.tokens===10)
          process.stdout.write(JSON.stringify({version:snapshot.version,remote:!!remote,syncs,quotaReads,syncsAtRetry})); process.exit(0)
        }
        if (++attempts > 250) { clearInterval(timer); work.stop(); process.exit(2) }
      }, 20)
    `
    const result = await run(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_HOME: home }, timeout: 10000,
    })
    const resultJson = JSON.parse(result.stdout)
    expect(resultJson).toMatchObject({ version: 2, remote: true })
    expect(resultJson.syncs).toBeGreaterThanOrEqual(2)
    expect(resultJson.syncsAtRetry).toBeGreaterThanOrEqual(2)
    expect(resultJson.quotaReads).toBeGreaterThanOrEqual(1)
  } finally { await rm(home, { recursive: true, force: true }) }
}, 15000)

it('does not defer an urgent flush behind a foreground query in another process', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-urgent-'))
  const { createForegroundActivity } = await import('./foreground-activity')
  const foreground = createForegroundActivity(home)
  const end = foreground.begin()
  try {
    const script = `
      const Module = require('node:module'), original = Module._load; let calls = []
      Module._load = function(id, parent, main) {
        if (id === './cli' && parent.filename.endsWith('background-work.ts')) return {
          startHubWhyWorker: () => null, spawnCli: async () => ({}),
          spawnCliAction: async args => { calls.push(args); return {ok:true} },
        }
        if (id === './bridge-handlers' && parent.filename.endsWith('background-work.ts')) return { hasConfiguredHubs: () => false }
        if (id === './quota/antigravity-cli' && parent.filename.endsWith('background-work.ts')) return { fetchAntigravityCliQuota: async () => ({connection:'disconnected',details:[]}) }
        if (id === './quota/zcode' && parent.filename.endsWith('background-work.ts')) return { fetchZcodeQuota: async () => ({quota:{connection:'disconnected',details:[]}}) }
        return original.apply(this, arguments)
      }
      const { startBackgroundWork } = require('./electron/background-work.ts')
      const work = startBackgroundWork({home:process.env.TEST_HOME, stateDir:process.env.TEST_HOME, widgetAvailable:false, immediateSync:true})
      setTimeout(async () => { await work.flush(); work.stop(); process.stdout.write(JSON.stringify(calls)); }, 100)
    `
    const { stdout } = await run(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_HOME: home }, timeout: 5000,
    })
    expect(JSON.parse(stdout)).toEqual([['hub', 'sync', '--urgent', '--format', 'json']])
  } finally { end(); foreground.stop(); await rm(home, { recursive: true, force: true }) }
}, 8000)
