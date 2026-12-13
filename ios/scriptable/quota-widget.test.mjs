import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

const script = await readFile(new URL('./quota-widget.js', import.meta.url), 'utf8')
const functions = script.slice(script.indexOf('function knownCount('), script.indexOf('function sum('))

test('status shares the two-line masthead and uses a smaller Max suffix', () => {
  const titleCode = script.slice(script.indexOf('function widgetStatus('), script.indexOf('function widgetSurface('))
  const usageCode = script.slice(script.indexOf('function tokenParts('), script.indexOf('function calendarKey('))
  function stack(width, height) {
    return { children: [], width, height,
      addStack() { const child = stack(); this.children.push(child); return child },
      layoutVertically() { this.direction = 'vertical' },
      bottomAlignContent() { this.baseline = 'bottom' },
      setPadding() {},
      addSpacer(size) { this.children.push({ spacer: size }) },
    }
  }
  const { widgetMasthead, widgetStatus } = runInNewContext(usageCode + titleCode + '; ({ widgetMasthead, widgetStatus })', {
    palette: { accent: 'orange' },
    Font: new Proxy({}, { get: () => size => ({ size }) }),
    sum: values => values.reduce((sum, value) => sum + value, 0),
    slot(parent, width, height) {
      const row = stack(width, height)
      parent.children.push(row)
      return row
    },
    horizontal: parent => parent.addStack(),
    text(row, value, font) { const label = { value, font }; row.children.push(label); return label },
  })
  const stats = { agents: [{ input: 100, cached: 99 }],
    days: [0, 5_000_000, 2_560_000_000, 8, 4, 2, 300_000_000].map(tokens => ({ tokens })) }
  const cases = [
    ['today', '今日用量', 'TURNTABLE', 'Cache 99%', ''],
    ['quota', '套餐额度', 'DUAL CASSETTE DECK', '剩余', ''],
    ['trend', '7 天趋势', 'LP CRATE', 'Max 2.56', 'B'],
  ]
  for (const [card, title, name, label, suffix] of cases) {
    const root = stack()
    const status = widgetStatus(card, stats)
    assert.equal(status.label, label)
    assert.equal(status.unit, suffix)
    assert.equal(widgetMasthead(root, card, title, status, 'medium'), 22)
    assert.equal(root.children.length, 1)
    const [row] = root.children
    const [identity, flexible, dot, gap, readout, tail] = row.children
    assert.equal(identity.direction, 'vertical')
    assert.deepEqual(identity.children.flatMap(child => child.children.map(text => text.value)), [title, name])
    assert.equal(flexible.spacer, undefined)
    assert.equal(dot.backgroundColor, 'orange')
    assert.equal(dot.cornerRadius, 2)
    assert.equal(gap.spacer, 4)
    assert.equal(readout.baseline, 'bottom')
    assert.equal(readout.children[0].value, label)
    if (suffix) {
      const unit = readout.children[2].children[0]
      assert.equal(unit.value, suffix)
      assert(unit.font.size < readout.children[0].font.size)
    }
    assert.equal(tail?.spacer, card === 'quota' ? 10 : undefined)
  }
  assert.equal(widgetStatus('trend', null), null)
  assert.equal(widgetStatus('trend', { days: Array.from({ length: 7 }, () => ({ tokens: 0 })) }).label, 'Max 0')
})

test('automatic cards all put the same grain layer over the dynamic gradient', () => {
  const source = script.slice(script.indexOf('function widgetSurface('), script.indexOf('function vinylWidget('))
  const surface = runInNewContext(source + '; widgetSurface', {
    automatic: true, palette: { surface: 'surface' }, inset: 11,
    chassisStops: { light: [1, 2, 3], walnut: [4, 5, 6] }, systemDarkFinish: 'walnut',
    LinearGradient: class {}, Point: class {}, Color: { dynamic: (...stops) => stops },
    rgb: color => color,
    chassis: (width, height, art, usage, transparent) => ({ width, height, art, transparent }),
  })
  for (const art of ['record', null, null]) {
    const contents = { layoutVertically() {}, setPadding(...padding) { this.padding = padding } }
    const widget = { setPadding(...padding) { this.padding = padding }, addStack: () => contents }
    assert.equal(surface(widget, 152, 152, art, null), contents)
    assert.equal(widget.backgroundGradient.colors.length, 3)
    assert.deepEqual(widget.padding, [0, 0, 0, 0])
    assert.deepEqual(contents.padding, [11, 11, 11, 11])
    assert.equal(contents.backgroundImage.art, art)
    assert.equal(contents.backgroundImage.transparent, true)
  }
})

test('the medium cassette fits both 100% and the expired indicator inside the outline', () => {
  const code = script.slice(script.indexOf('function quotaExpired('), script.indexOf('function rule('))
  const quotaCell = runInNewContext(code + '; quotaCell', {
    palette: { cassetteWell: 'cassette' },
    Font: new Proxy({}, { get: () => size => size }),
    slot(parent, width, height) {
      const child = { width, height, children: [], setPadding() {}, addSpacer() {} }
      parent.children.push(child)
      return child
    },
    bar(parent, width) { parent.children.push({ width }) },
    text(parent, value, font) {
      const label = { value, font }
      parent.children.push(label)
      return label
    },
  })
  for (const [resetsAt, expectedLabel] of [[null, undefined], ['2026-11-20T08:00:00Z', '已过期']]) {
    const root = { children: [] }
    quotaCell(root, 106, 22, 15, { percent: 0, resetsAt }, Date.parse('2026-11-20T09:00:00Z'))
    const cassette = root.children[0].children[0]
    assert.equal(cassette.backgroundColor, 'cassette')
    assert.equal(cassette.children.reduce((sum, child) => sum + child.width, 0), cassette.width)
    const readout = cassette.children.at(-1)
    const percentage = readout.children[0]
    assert.equal(percentage.value, '100%')
    assert.equal(percentage.font, 12)
    assert(readout.width >= 4 * percentage.font * 0.7 + 8)
    assert.equal(percentage.minimumScaleFactor, 0.65)
    if (expectedLabel) assert.equal(cassette.children[1].children[0].value, expectedLabel)
  }
})

test('Antigravity groups recognize the same full period suffixes as Mac', () => {
  const source = script.slice(script.indexOf('function gravityRows('), script.indexOf('function bar('))
  const gravityRows = runInNewContext(source + '; gravityRows')
  const week = { label: 'Gemini · Plan window · weekly', percent: 0.8 }
  const short = { label: 'Gemini · Plan window · 5h', percent: 0.3 }
  const standalone = { label: 'Claude · Custom period', percent: 0.2 }
  const rows = gravityRows({ id: 'antigravity', windows: [week, standalone, short] })
  assert.equal(rows.length, 3)
  assert.equal(rows[0].rule, true)
  assert.equal(rows[1].group, 'Gemini')
  assert.equal(rows[1].week, week)
  assert.equal(rows[1].short, short)
  assert.equal(rows[2].group, 'Claude')
  assert.equal(rows[2].single, standalone)
  assert.equal(rows[2].label, undefined)
})

test('Antigravity model guides share the provider icon center and use two fixed slots', () => {
  const source = script.slice(script.indexOf('const quotaProviderAxis'), script.indexOf('function accountRows('))
  const identity = runInNewContext(source + '; identity', {
    palette: {},
    Font: { semiboldMonospacedSystemFont: size => size },
    slot(parent, width, height) {
      const child = { width, height, children: [], addSpacer(size) { this.children.push({ width: size }) } }
      parent.children.push(child)
      return child
    },
    icon(parent, name, size) { parent.children.push({ name, width: size }) },
    text(parent, value) { parent.children.push({ value }) },
  })
  for (const [width, height, large, size] of [[38, 14, false, 10], [48, 23, true, 15]]) {
    for (const [id, rowHeight] of [['codex', height], ['zcode', height], ['antigravity', 9]]) {
      const root = { children: [] }
      identity(root, { id }, rowHeight, width, large)
      const [provider] = root.children[0].children
      const index = provider.children.findIndex(glyph => glyph.name === id)
      const leading = provider.children.slice(0, index).reduce((sum, child) => sum + child.width, 0)
      assert.equal(leading + provider.children[index].width / 2, 11)
    }
    for (const group of ['Claude and GPT models', 'Gemini models', 'Gemini 4 Argon']) {
      const root = { children: [] }
      identity(root, { group }, height, width, large)
      const [rail] = root.children
      assert.deepEqual(rail.children.map(child => child.width), [10.5, 1, 3, size, 3, size, 0.5])
      assert.equal(rail.children[0].width + rail.children[1].width / 2, 11)
      assert.equal(rail.children[1].height, height)
      assert.equal(rail.children[3].children[0].width, size)
    }
  }
})

test('both usage totals share one baseline and use the smaller tok label', () => {
  const functions = script.slice(script.indexOf('function tokenParts('), script.indexOf('function hitRate('))
  const palette = { primary: 'number', secondary: 'caption', accent: 'accent' }
  const font = size => ({ size })
  const { tokenTotal } = runInNewContext(functions + '; ({ tokenTotal })', {
    palette,
    Font: { boldSystemFont: font, semiboldSystemFont: font, mediumSystemFont: font },
    horizontal(parent) {
      const row = { children: [], bottomAlignContent() { this.aligned = 'bottom' },
        addSpacer() {}, setPadding(...padding) { this.padding = padding } }
      parent.children.push(row)
      return row
    },
    text(parent, value, font) { parent.children.push({ value, font }) },
  })
  for (const [count, amount, unit] of [[272_000_000, '272', 'M'], [2_560_000_000, '2.56', 'B']]) {
    const root = { children: [] }
    tokenTotal(root, count, 'small')
    assert.equal(root.children.length, 1)
    const [line] = root.children
    assert.equal(line.aligned, 'bottom')
    const [number, suffix, caption] = line.children
    assert.equal(number.value, amount)
    assert.equal(suffix.children[0].value, unit)
    assert.equal(caption.children[0].value, 'tok')
    assert(caption.children[0].font.size < suffix.children[0].font.size)
    assert(caption.padding[2] > suffix.padding[2])
  }
})

test('system dark uses walnut in both the widget and its in-app preview', () => {
  const styles = script.slice(script.indexOf('const requestedFinish'), script.indexOf('const agentIds'))
  function colors(parameter, runsInWidget, systemDark) {
    class Color {
      constructor(hex) { this.hex = hex }
      static dynamic(light, dark) { return { light, dark } }
    }
    return runInNewContext(styles + '; ({ finish, palette })', {
      args: { widgetParameter: parameter }, config: { runsInWidget },
      Device: { isUsingDarkAppearance: () => systemDark }, Color,
    })
  }
  const widget = colors('', true, true)
  assert.equal(widget.palette.surface.dark.hex, '#271a12')
  assert.equal(widget.palette.surface.light.hex, '#ece8e0')
  assert.equal(colors('', false, true).finish, 'walnut')
  assert.equal(colors('', false, false).finish, 'light')
  assert.equal(colors('dark', false, true).finish, 'dark')
})
const agentIds = ['codex', 'zcode', 'antigravity']
const quotaAgentIds = ['codex', 'zcode']
const oldStamp = '2026-11-20T15:00:00.000Z'
const newStamp = '2026-11-20T16:00:00.000Z'
const newerStamp = '2026-11-20T17:00:00.000Z'

function fixture(updatedAt, total = 1) {
  return {
    version: 1, updatedAt,
    usage: {
      updatedAt, day: '2026-11-20',
      agents: agentIds.map(id => ({ id, tokens: total, input: total, cached: 0 })),
      days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 3 * total : 0 })),
    },
    quota: {
      updatedAt, agents: quotaAgentIds.map(id => ({ id, windows: [{ label: 'Weekly', percent: total / 10, resetsAt: null }] })),
    },
  }
}

test('accepts a complete official AGY quota or a fresh snapshot with only the required providers', () => {
  const accepts = runInNewContext(functions + '; isCompleteSnapshot', { agentIds, quotaAgentIds })
  const without = fixture(newStamp)
  const agy = { id: 'antigravity', windows: [
    { label: 'Gemini · Five Hour · 5h', percent: 0, resetsAt: null },
    { label: 'Gemini · Weekly · weekly', percent: 0.25, resetsAt: newerStamp },
    { label: 'Claude and GPT · Weekly · weekly', percent: 1, resetsAt: null },
  ] }
  const withAgy = structuredClone(without)
  withAgy.quota.agents.push(agy)
  assert(accepts(withAgy))
  assert(accepts(without))
  assert(!accepts({ ...withAgy, quota: { ...withAgy.quota, agents: [without.quota.agents[0], agy, agy] } }))
})


function client(settings, diskFiles = new Map()) {
  const pending = []
  const disk = {
    libraryDirectory: () => '/test',
    joinPath: (a, b) => a + '/' + b,
    listContents: () => [...diskFiles.keys()].map(path => path.slice('/test/'.length)),
    writeString: (path, value) => diskFiles.set(path, value),
    readString: path => diskFiles.get(path),
    remove: path => diskFiles.delete(path),
  }
  const urls = []
  class Request {
    constructor(url) { urls.push(url) }
    async loadJSON() {
      const result = await pending.shift()
      if (result instanceof Error) throw result
      this.response = { statusCode: result.code }
      return result.body
    }
  }
  const api = runInNewContext('(() => {' + functions + '; return { loadData, isCompleteSnapshot } })()',
    { agentIds, quotaAgentIds, settings, FileManager: { local: () => disk }, Request })
  return { api, pending, urls, diskFiles }
}
const settings = { endpoint: 'https://host.ts.net/codeburn-quota', accessKey: 'not-a-secret' }
const ok = body => ({ code: 200, body })

test('coherent shared widgets reject legacy and partial generations and retain last-known whole generation', async () => {
  const c = client(settings)
  assert(c.api.isCompleteSnapshot(fixture(oldStamp, 0)))
  assert.equal(c.api.isCompleteSnapshot({ ...fixture(oldStamp), updatedAt: undefined }), false)
  const missing = fixture(newStamp)
  missing.usage.agents[1].cached = null
  const old = fixture(oldStamp, 4)
  c.pending.push(ok(old), ok(missing), { code: 503, body: {} })
  assert.equal((await c.api.loadData('today')).data.agents[0].tokens, 4)
  const quota = await c.api.loadData('quota')
  assert.equal(quota.status, '显示缓存')
  assert.equal(quota.updatedAt, oldStamp)
  assert.equal(quota.data.agents[0].windows[0].percent, 0.4)
  const trend = await c.api.loadData('trend')
  assert.equal(trend.data.day, old.usage.day)
  assert.equal(trend.updatedAt, oldStamp)
  assert.equal(new Set(c.urls).size, 1)
  assert.equal(c.urls[0], 'https://host.ts.net/codeburn-snapshot')
})

test('older concurrent responses or same-stamp conflicts do not replace a newer complete snapshot', async () => {
  const c = client(settings)
  const other = client(settings, c.diskFiles)
  let respondOlder
  c.pending.push(new Promise(resolve => { respondOlder = resolve }))
  const slow = c.api.loadData('today')
  other.pending.push(ok(fixture(newStamp, 5)))
  assert.equal((await other.api.loadData('quota')).updatedAt, newStamp)
  respondOlder(ok(fixture(oldStamp, 3)))
  assert.equal((await slow).updatedAt, newStamp)
  c.pending.push(ok(fixture(newStamp, 8)))
  assert.equal((await c.api.loadData('today')).data.agents[0].tokens, 5)
  c.pending.push(ok(fixture(newerStamp, 9)))
  assert.equal((await c.api.loadData('today')).data.agents[0].tokens, 9)
  other.pending.push(new Error('offline'))
  assert.equal((await other.api.loadData('quota')).updatedAt, newerStamp)
})

test('unauthorized never falls back; different configured hosts do not share cache', async () => {
  const c = client({ ...settings, endpoint: 'https://a-b.ts.net/codeburn-quota' })
  const other = client({ ...settings, endpoint: 'https://a.b.ts.net/codeburn-quota' }, c.diskFiles)
  c.pending.push(ok(fixture(oldStamp)), { code: 401, body: {} })
  await c.api.loadData('quota')
  assert.equal((await c.api.loadData('quota')).data, null)
  other.pending.push(new Error('offline'))
  assert.equal((await other.api.loadData('today')).data, null)
})

test('Scriptable keeps the snapshot-selected bucket, numerical value and bar after reset', () => {
  const before = Date.parse('2026-11-21T00:59:59.000Z')
  const after = before + 1_000
  const resetsAt = new Date(after).toISOString()
  const exhausted = { label: 'Gemini · Five Hour', percent: 1, resetsAt }
  const roomy = { label: 'Gemini · Weekly', percent: 0.1, resetsAt: null }
  const quota = { updatedAt: new Date(before).toISOString(), agents: [
    { id: 'antigravity', windows: [roomy, exhausted] },
    { id: 'no-data', windows: [] },
  ] }
  const output = []
  const barValues = []
  const stack = { setPadding() {}, addSpacer() {} }
  const render = runInNewContext('(() => {'
    + script.slice(script.indexOf('function quotaExpired('), script.indexOf('function rule('))
    + script.slice(script.indexOf('function smallQuota('), script.indexOf('function todayPanel('))
    + '; return { quotaCell, smallQuota } })()', {
    slot: () => stack, horizontal: () => stack, identity() {}, bar: (_s, _w, _h, value) => barValues.push(value),
    text: (_s, value) => { output.push(value); return {} },
    palette: { secondary: 'secondary', primary: 'primary' },
    Font: { mediumSystemFont() {}, semiboldMonospacedSystemFont() {} },
  })
  render.smallQuota(stack, quota, before, 120)
  assert.deepEqual(output, ['5 小时', '0%', '额度暂不可用'])
  assert.deepEqual(barValues, [0])
  output.length = 0
  barValues.length = 0
  render.smallQuota(stack, quota, after, 120)
  assert.deepEqual(output, ['5 小时', '已过期', '0%', '额度暂不可用'])
  assert.deepEqual(barValues, [0])
  output.length = 0
  barValues.length = 0
  render.quotaCell(stack, 100, 16, 11, { ...exhausted, percent: 0.4 }, after)
  assert.deepEqual(output, ['已过期', '60%'])
  assert.deepEqual(barValues, [0.6])
})

test('parseWidgetParams keeps single-token finish compatibility and parses device/account filters', () => {
  const styles = script.slice(script.indexOf('const requestedFinish'), script.indexOf('const agentIds'))
  function parse(parameter) {
    class Color {
      constructor(hex) { this.hex = hex }
      static dynamic(light, dark) { return { light, dark } }
    }
    return runInNewContext(styles + '; ({ widgetParams, finish, requestedDevice, requestedAccount })', {
      args: { widgetParameter: parameter }, config: { runsInWidget: true },
      Device: { isUsingDarkAppearance: () => false }, Color,
    })
  }
  assert.deepEqual({ ...parse('dark').widgetParams }, { finish: 'dark', device: null, account: null })
  assert.deepEqual({ ...parse('walnut').widgetParams }, { finish: 'walnut', device: null, account: null })
  assert.deepEqual({ ...parse('finish=dark;device=mbp;account=work').widgetParams }, { finish: 'dark', device: 'mbp', account: 'work' })
  assert.deepEqual({ ...parse('device=home;account=all').widgetParams }, { finish: null, device: 'home', account: null })
  assert.deepEqual({ ...parse('account=personal').widgetParams }, { finish: null, device: null, account: 'personal' })
})

test('v2 snapshots pass validation and loadData appends device/account query params with isolated caches', async () => {
  const v2 = {
    version: 2,
    updatedAt: newStamp,
    devices: [{ id: 'dev-mbp', name: 'MacBook Pro', online: true, lastSyncAt: newStamp }],
    accounts: [{ id: 'acc-work', provider: 'codex', label: 'Work' }],
    usage: {
      updatedAt: newStamp,
      day: '2026-11-20',
      agents: agentIds.map(id => ({ id, tokens: id === 'codex' ? 1000 : 0, input: id === 'codex' ? 800 : 0, cached: id === 'codex' ? 400 : 0 })),
      days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 1000 : 0 })),
      records: [{ day: '2026-11-20', deviceId: 'dev-mbp', accountId: 'acc-work', agent: 'codex', tokens: 1000, input: 800, cached: 400 }],
    },
    quota: {
      updatedAt: newStamp,
      agents: quotaAgentIds.map(id => ({ id, windows: [{ label: 'Weekly', percent: 0.2, resetsAt: null }] })),
      entries: [{ agent: 'codex', accountId: 'acc-work', accountLabel: 'Work', deviceId: 'dev-mbp', updatedAt: newStamp, windows: [{ label: 'Weekly', percent: 0.2, resetsAt: null }] }],
    },
  }
  const diskFiles = new Map()
  const disk = {
    libraryDirectory: () => '/test',
    joinPath: (a, b) => a + '/' + b,
    listContents: () => [...diskFiles.keys()].map(path => path.slice('/test/'.length)),
    writeString: (path, value) => diskFiles.set(path, value),
    readString: path => diskFiles.get(path),
    remove: path => diskFiles.delete(path),
  }
  const urls = []
  class Request {
    constructor(url) { urls.push(url) }
    async loadJSON() {
      this.response = { statusCode: 200 }
      return v2
    }
  }
  const testSettings = { endpoint: 'https://hub.example.test/codeburn-quota', accessKey: 'not-a-secret' }
  const api = runInNewContext('(() => {' + functions + '; return { loadData, isCompleteSnapshot } })()', {
    agentIds, quotaAgentIds, settings: testSettings, requestedDevice: 'dev-mbp', requestedAccount: 'acc-work',
    FileManager: { local: () => disk }, Request,
  })
  assert.equal(api.isCompleteSnapshot(v2), true)
  const result = await api.loadData('today')
  assert.equal(urls[0], 'https://hub.example.test/codeburn-snapshot?device=dev-mbp&account=acc-work')
  assert.equal(result.filterBadge, 'MacBook Pro · Work')
  assert.equal(result.data.agents[0].tokens, 1000)
})

test('install-mac.mjs rejects --remote-hub when neither --access-key nor --key-file is provided', async () => {
  const { execFileSync } = await import('node:child_process')
  const { fileURLToPath } = await import('node:url')
  const installer = fileURLToPath(new URL('./install-mac.mjs', import.meta.url))
  let failed = false
  let stderr = ''
  try {
    execFileSync(process.execPath, [installer, '--remote-hub', 'https://hub.example.test'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    failed = true
    stderr = String(err.stderr || err.message || '')
  }
  assert.equal(failed, true)
  assert.match(stderr, /access-key|key-file/i)
})
