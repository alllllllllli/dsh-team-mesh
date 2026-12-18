#!/usr/bin/env node
/**
 * test/route_prefs.test.mjs —— 1.2.0 网络连接路线偏好（`api/butler/route`）单测。
 *
 * 覆盖四块（全部 assert）：
 *   1. 偏好读写：缺失/损坏/不可读回落 auto；合法文件解析；原子写（无 .tmp 残留）；
 *   2. 写入校验：未知设备 / 未知 mode / 未知字段拒绝；合并语义（auto 删除条目）；
 *   3. 选路排序（纯函数 buildModeChain）：偏好排第一、不可用进 skipped、候选不丢；
 *   4. 承载层按偏好选路 + 偏好不可用时自动回退（不把设备断掉）+ POST 后热应用。
 *
 * 只跑本地：不连 interconnect、不起隧道、不碰任何在用实例与真实端口。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  ROUTE_PREFS_FILE_NAME, buildButlerRoute, buildModeChain, effectiveRouteMode, fallbackButlerRoute,
  mergeRoutePrefs, normalizeRoutePrefs, planRoutePrefsUpdate, readRoutePrefs, routePrefsPathOf,
  validateRoutePrefsPayload, writeRoutePrefs,
} from '../src/route-prefs.js'
import { IrohLinkService, normalizeIrohLinkConfig } from '../src/iroh-link/index.js'

const TMP_PREFIX = path.join(os.tmpdir(), 'panel-route-prefs-')

async function tempRoot() {
  return mkdtemp(TMP_PREFIX)
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

/* ─────────────────────────── 1. 偏好读写 ─────────────────────────── */

test('偏好读取：文件不存在 → 回落 auto，source=missing，不建文件', async () => {
  const root = await tempRoot()
  try {
    const result = await readRoutePrefs({ root })
    assert.deepEqual(result.prefs, { schemaVersion: 1, default: 'auto', devices: {} })
    assert.equal(result.source, 'missing')
    assert.equal(result.fallback, true)
    assert.match(result.reason, /auto/)
    await assert.rejects(readFile(routePrefsPathOf(root), 'utf8'), /ENOENT/, '读操作不能顺手建文件')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('偏好读取：损坏 JSON → 回落 auto、保留原文件、不抛错', async () => {
  const root = await tempRoot()
  const file = routePrefsPathOf(root)
  try {
    await writeFile(file, '{ not json', 'utf8')
    const result = await readRoutePrefs({ root })
    assert.equal(result.source, 'corrupt')
    assert.equal(result.fallback, true)
    assert.equal(result.prefs.default, 'auto')
    assert.deepEqual(result.prefs.devices, {})
    assert.equal(await readFile(file, 'utf8'), '{ not json', '损坏文件必须原样保留')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('偏好读取：不可读（EACCES 之类）→ 回落 auto，source=unreadable', async () => {
  const failure = Object.assign(new Error('denied'), { code: 'EACCES' })
  const result = await readRoutePrefs({
    root: path.join(os.tmpdir(), 'whatever'),
    fsDeps: {
      readFile: async () => {
        throw failure
      },
    },
  })
  assert.equal(result.source, 'unreadable')
  assert.equal(result.fallback, true)
  assert.equal(result.prefs.default, 'auto')
})

test('偏好归一化：未知 mode 丢弃、auto 条目丢弃、字符串形态兼容、键排序稳定', () => {
  const prefs = normalizeRoutePrefs({
    default: 'ssh',
    devices: {
      server: { mode: 'ssh' },
      mcloud: 'iroh',
      cloud: { mode: 'adb' },
      s5: { mode: 'teleport' },
      'bad name': { mode: 'ssh' },
    },
  })
  assert.equal(prefs.default, 'ssh')
  assert.deepEqual(prefs.devices, {
    cloud: { mode: 'adb' },
    mcloud: { mode: 'iroh' },
    server: { mode: 'ssh' },
  })
  assert.deepEqual(Object.keys(prefs.devices), ['cloud', 'mcloud', 'server'])
  // 未知 default 回落 auto；非对象输入也安全。
  assert.equal(normalizeRoutePrefs({ default: 'bogus' }).default, 'auto')
  assert.deepEqual(normalizeRoutePrefs(null).devices, {})
})

test('偏好原子写 + 读回：目录自动建、内容合法、没有 .tmp 残留', async () => {
  const root = path.join(await tempRoot(), 'nested', 'state')
  try {
    const written = await writeRoutePrefs({ default: 'auto', devices: { server: { mode: 'ssh' } } }, { root })
    assert.equal(written.ok, true)
    assert.equal(written.path, routePrefsPathOf(root))
    const names = await readdir(root)
    assert.deepEqual(names, [ROUTE_PREFS_FILE_NAME], '同目录只留最终文件，tmp 已 rename')
    const parsed = JSON.parse(await readFile(written.path, 'utf8'))
    assert.deepEqual(parsed, { schemaVersion: 1, default: 'auto', devices: { server: { mode: 'ssh' } } })
    const readBack = await readRoutePrefs({ root })
    assert.equal(readBack.source, 'file')
    assert.equal(readBack.fallback, false)
    assert.deepEqual(readBack.prefs, parsed)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/* ─────────────────────────── 2. 写入校验 / 合并 ─────────────────────────── */

test('写入校验：未知设备 / 未知 mode / 未知字段 / 非对象 → 4xx 结构化拒绝', () => {
  const knownDevices = ['server', 'cloud', 'mcloud']
  const unknownDevice = validateRoutePrefsPayload({ devices: { s5: { mode: 'adb' } } }, { knownDevices })
  assert.equal(unknownDevice.ok, false)
  assert.equal(unknownDevice.status, 400)
  assert.equal(unknownDevice.code, 'unknown-device')
  assert.match(unknownDevice.reason, /s5/)

  const unknownMode = validateRoutePrefsPayload({ devices: { server: { mode: 'teleport' } } }, { knownDevices })
  assert.equal(unknownMode.ok, false)
  assert.equal(unknownMode.status, 400)
  assert.equal(unknownMode.code, 'unknown-mode')

  const unknownDefault = validateRoutePrefsPayload({ default: 'teleport' }, { knownDevices })
  assert.equal(unknownDefault.code, 'unknown-mode')

  const unknownField = validateRoutePrefsPayload({ server: 'ssh' }, { knownDevices })
  assert.equal(unknownField.code, 'unknown-field')

  const badBody = validateRoutePrefsPayload([{ devices: {} }], { knownDevices })
  assert.equal(badBody.code, 'bad-body')

  const ok = validateRoutePrefsPayload({ default: 'ssh', devices: { server: { mode: 'iroh' }, mcloud: 'adb' } }, { knownDevices })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.patch, { default: 'ssh', devices: { server: 'iroh', mcloud: 'adb' } })
})

test('写入合并：只改提到的设备、auto 删除条目、无变化时 changed=false', () => {
  const current = { default: 'auto', devices: { server: { mode: 'ssh' }, mcloud: { mode: 'iroh' } } }
  const planned = planRoutePrefsUpdate(current, { devices: { server: { mode: 'frp' } } }, { knownDevices: ['server', 'mcloud'] })
  assert.equal(planned.ok, true)
  assert.equal(planned.changed, true)
  assert.deepEqual(planned.touched, ['server'])
  assert.deepEqual(planned.next.devices, { mcloud: { mode: 'iroh' }, server: { mode: 'frp' } })

  const removed = planRoutePrefsUpdate(planned.next, { devices: { server: { mode: 'auto' } } }, { knownDevices: ['server', 'mcloud'] })
  assert.deepEqual(removed.next.devices, { mcloud: { mode: 'iroh' } })
  assert.deepEqual(removed.touched, ['server'])

  const noop = planRoutePrefsUpdate(removed.next, { devices: { mcloud: { mode: 'iroh' } } }, { knownDevices: ['mcloud'] })
  assert.equal(noop.changed, false)
  assert.deepEqual(noop.touched, [])

  const merged = mergeRoutePrefs({ default: 'auto' }, { default: 'ssh', devices: {} })
  assert.equal(merged.next.default, 'ssh')
  assert.equal(merged.defaultChanged, true)
})

test('有效偏好：设备级 > 全局默认 > auto', () => {
  const prefs = { default: 'ssh', devices: { mcloud: { mode: 'iroh' } } }
  assert.deepEqual(effectiveRouteMode(prefs, 'mcloud'), { mode: 'iroh', source: 'device' })
  assert.deepEqual(effectiveRouteMode(prefs, 'server'), { mode: 'ssh', source: 'default' })
  assert.deepEqual(effectiveRouteMode({ default: 'auto' }, 'server'), { mode: 'auto', source: 'auto' })
  assert.deepEqual(effectiveRouteMode(prefs, 'unknown-device'), { mode: 'ssh', source: 'default' })
})

/* ─────────────────────────── 3. 选路排序（纯函数） ─────────────────────────── */

test('选路排序：auto 原样返回配置候选，偏好排第一且去重', () => {
  const auto = buildModeChain({ preferred: 'auto', baseModes: ['iroh', 'ssh'] })
  assert.deepEqual(auto.chain, ['iroh', 'ssh'])
  assert.deepEqual(auto.skipped, [])

  const preferSsh = buildModeChain({ preferred: 'ssh', baseModes: ['iroh', 'ssh'] })
  assert.equal(preferSsh.preferred, 'ssh')
  assert.deepEqual(preferSsh.chain, ['ssh', 'iroh'], '偏好排第一，配置候选不丢')

  const preferIroh = buildModeChain({ preferred: 'iroh', baseModes: ['iroh', 'ssh'] })
  assert.deepEqual(preferIroh.chain, ['iroh', 'ssh'], '偏好=主承载时不产生重复')

  const noFallback = buildModeChain({ preferred: 'frp', baseModes: ['iroh'] })
  assert.deepEqual(noFallback.chain, ['frp', 'iroh'])

  const bogus = buildModeChain({ preferred: 'teleport', baseModes: ['iroh', 'ssh'] })
  assert.equal(bogus.preferred, 'auto', '未知偏好回落 auto，不猜')
  assert.deepEqual(bogus.chain, ['iroh', 'ssh'])
})

test('选路排序：偏好不可用 → 进 skipped 给原因，但配置候选一个不丢', () => {
  const result = buildModeChain({
    preferred: 'adb',
    baseModes: ['iroh', 'ssh'],
    usability: (mode) => (mode === 'adb' ? { ok: false, reason: '本机没有该承载实现' } : { ok: true }),
  })
  assert.equal(result.preferred, 'adb')
  assert.deepEqual(result.chain, ['iroh', 'ssh'], '偏好不可用时仍保留全部配置候选')
  assert.deepEqual(result.skipped, [{ mode: 'adb', reason: '本机没有该承载实现' }])

  const throwing = buildModeChain({
    preferred: 'ssh',
    baseModes: ['iroh'],
    usability: () => {
      throw new Error('boom')
    },
  })
  assert.deepEqual(throwing.chain, ['iroh'])
  assert.equal(throwing.skipped.length, 1)
})

/* ─────────────────────────── 4. 承载层：选路 + 回退 + 热应用 ─────────────────────────── */

class FakeTransport extends EventEmitter {
  static instances = []
  constructor({ peer, config, deps }) {
    super()
    this.id = 'iroh'
    this.peer = peer
    this.config = config
    this.deps = deps
    this.child = null
    FakeTransport.instances.push(this)
  }

  get localEndpoint() {
    return `127.0.0.1:${this.peer.listenPort ?? this.peer.localPort}`
  }

  isRunning() {
    return this.child !== null
  }

  async start() {
    this.child = { pid: 900 }
  }

  stop() {
    if (!this.child) return
    this.child = null
    this.emit('exit', { code: null, signal: 'SIGTERM' })
  }

  status() {
    return { id: this.id, pid: this.child?.pid ?? null, state: this.child ? 'running' : 'stopped', ticket: null, ticketSource: '' }
  }
}

class FakeSsh extends FakeTransport {
  constructor(opts) {
    super(opts)
    this.id = 'ssh'
  }
}

class FakeFrp extends FakeTransport {
  async start() {
    throw new Error('mock frp 启动失败')
  }
}

class FakeAdb extends FakeTransport {
  constructor(opts) {
    super(opts)
    this.id = 'adb'
  }
}

const REGISTRY = { iroh: FakeTransport, ssh: FakeSsh, frp: FakeFrp }

function manualTimers() {
  const pending = []
  return {
    pending,
    setTimeoutFn(fn, ms) {
      const handle = { fn, ms, unref() {} }
      pending.push(handle)
      return handle
    },
    clearTimeoutFn(handle) {
      const index = pending.indexOf(handle)
      if (index >= 0) pending.splice(index, 1)
    },
    setIntervalFn() {
      return { unref() {} }
    },
    clearIntervalFn() {},
    async runNext() {
      const handle = pending.shift()
      assert.ok(handle, 'expected a pending timer')
      handle.fn()
      await flush()
      return handle.ms
    },
  }
}

function buildConfig(peerOverrides = {}, extra = {}) {
  return normalizeIrohLinkConfig({
    enabled: true,
    transport: 'iroh',
    fallbackTransport: 'ssh',
    credFile: 'C:/fake/.credentials.yaml',
    identityFile: 'C:/fake/identity.hex',
    probeIntervalMs: 5000,
    restartBaseMs: 1000,
    restartMaxMs: 8000,
    peers: {
      mcloud: {
        localPort: 13086,
        ticket: `endpoint${'a'.repeat(120)}`,
        sshCommand: ['ssh.exe', '-N', '-L', '127.0.0.1:{port}:127.0.0.1:53329', 'u@h'],
        ...peerOverrides,
      },
    },
    ...extra,
  })
}

function memoryFs() {
  const files = new Map([
    ['C:/fake/identity.hex', `${'c'.repeat(64)}\n`],
    ['C:/fake/.credentials.yaml', 'DSH_INTERCONNECT_TOKEN: test-token-do-not-print\n'],
  ])
  return {
    readFileSync(file) {
      if (!files.has(file)) throw new Error(`ENOENT ${file}`)
      return files.get(file)
    },
    writeFileSync(file, data) {
      files.set(file, data)
    },
    mkdirSync() {},
  }
}

function buildService({ config, routePrefs, readPrefs, probeFn } = {}) {
  const timers = manualTimers()
  FakeTransport.instances = []
  const fronts = []
  let nextPort = 13090
  const service = new IrohLinkService({
    config: config ?? buildConfig(),
    logger: null,
    transports: REGISTRY,
    fsImpl: memoryFs(),
    routePrefs,
    readPrefs,
    probeFn: probeFn ?? (async () => ({ upgraded: true, statusCode: 101, error: null })),
    createFront: ({ localPort }) => {
      const front = {
        localPort,
        endpoint: `127.0.0.1:${localPort}`,
        target: null,
        listen: async () => {},
        setTarget(port) {
          front.target = port
        },
        close() {},
      }
      fronts.push(front)
      return front
    },
    allocatePortFn: async () => {
      nextPort += 1
      return nextPort
    },
    ...timers,
  })
  return { service, timers, fronts }
}

async function startedService(options) {
  const built = buildService(options)
  await built.service.start()
  await flush()
  return built
}

test('承载选路：偏好 ssh → ssh 排第一作为首选（不是回退）', async () => {
  const { service, timers } = await startedService({
    routePrefs: { devices: { mcloud: { mode: 'ssh' } } },
  })
  try {
    await timers.runNext() // 首次探活
    const peer = service.status().peers[0]
    assert.equal(peer.transport, 'ssh')
    assert.equal(peer.usingFallback, false, '偏好本身就是首选，不算回退')
    assert.equal(peer.preferredMode, 'ssh')
    assert.deepEqual(peer.modeChain, ['ssh', 'iroh'])
    assert.equal(peer.routeReason, null)
    assert.deepEqual(peer.availableModes.sort(), ['iroh', 'ssh'])
    assert.equal(peer.state, 'up')
    assert.equal(typeof peer.lastLatencyMs, 'number', '探活成功要带真实延迟')
  } finally {
    service.stop()
  }
})

test('承载选路：偏好 adb（无该实现）→ 自动回退到配置主承载，原因如实带回', async () => {
  const { service, timers } = await startedService({
    routePrefs: { devices: { mcloud: { mode: 'adb' } } },
  })
  try {
    await timers.runNext()
    const peer = service.status().peers[0]
    assert.equal(peer.transport, 'iroh', '偏好不可用不能把设备断掉')
    assert.equal(peer.usingFallback, false)
    assert.equal(peer.preferredMode, 'adb')
    assert.match(peer.routeReason, /adb 不可用/)
    assert.equal(peer.state, 'up')
  } finally {
    service.stop()
  }
})

test('承载选路：偏好 frp 但启动失败 → 继续沿候选回退，设备不中断', async () => {
  const config = buildConfig({ frp: { remoteHost: 'tunnel.example', remotePort: 12345 } })
  const { service, timers } = await startedService({
    config,
    routePrefs: { devices: { mcloud: { mode: 'frp' } } },
  })
  try {
    await timers.runNext()
    const peer = service.status().peers[0]
    assert.equal(peer.preferredMode, 'frp')
    assert.deepEqual(peer.modeChain, ['frp', 'iroh', 'ssh'])
    assert.equal(peer.transport, 'iroh', 'frp 启动失败 → 候选里的下一条（iroh）')
    assert.equal(peer.usingFallback, true)
    assert.match(peer.routeReason, /frp 启动失败/)
    assert.equal(peer.state, 'up')
    assert.ok(FakeTransport.instances.some((instance) => instance instanceof FakeFrp))
    assert.ok(FakeTransport.instances.some((instance) => instance.id === 'iroh'))
  } finally {
    service.stop()
  }
})

test('承载选路：偏好文件热更新（模拟 POST 保存）→ applyRoutePrefs 按新偏好重连', async () => {
  let current = { devices: {} }
  const readPrefs = async () => current
  const { service, timers } = await startedService({ readPrefs })
  try {
    await timers.runNext()
    assert.equal(service.status().peers[0].transport, 'iroh')

    current = { devices: { mcloud: { mode: 'ssh' } } }
    const applied = await service.applyRoutePrefs(['mcloud'])
    await flush()
    assert.deepEqual(applied, ['mcloud'])
    const peer = service.status().peers[0]
    assert.equal(peer.transport, 'ssh')
    assert.equal(peer.preferredMode, 'ssh')
    assert.equal(peer.usingFallback, false)

    // 已经在首选路线上：再保存一次不该白断链路（不重复重连）。
    const instancesBefore = FakeTransport.instances.length
    const appliedAgain = await service.applyRoutePrefs(['mcloud'])
    assert.deepEqual(appliedAgain, [])
    assert.equal(FakeTransport.instances.length, instancesBefore)

    // 空数组 = 明确「没有设备受影响」：一个也不动（null/缺省才是全部）。
    const appliedEmpty = await service.applyRoutePrefs([])
    assert.deepEqual(appliedEmpty, [])
    assert.equal(FakeTransport.instances.length, instancesBefore)
  } finally {
    service.stop()
  }
})

/* ─────────────────────────── 5. GET 快照组装 ─────────────────────────── */

test('GET 快照：托管设备 + 外部设备（s5）字段齐全，外部设备如实标 managed:false', () => {
  const body = buildButlerRoute({
    now: Date.UTC(2026, 10, 29, 1, 0, 0),
    prefsResult: {
      prefs: { default: 'auto', devices: { mcloud: { mode: 'ssh' } } },
      source: 'file',
      fallback: false,
    },
    carrierConfigured: true,
    configuredDevices: ['mcloud', 'server'],
    carrierStatus: {
      started: true,
      transport: 'iroh',
      fallbackTransport: 'ssh',
      peers: [
        {
          name: 'mcloud',
          transport: 'ssh',
          usingFallback: false,
          state: 'up',
          lastLatencyMs: 42,
          lastError: null,
          routeReason: null,
          preferredMode: 'ssh',
          modeChain: ['ssh', 'iroh'],
          availableModes: ['iroh', 'ssh'],
        },
      ],
    },
    interconnect: {
      peers: () => [
        { instanceId: 'mcloud', origin: 'http://u:p@127.0.0.1:13086/path?token=x', link: 'up' },
        { instanceId: 's5', origin: '127.0.0.1:13082', link: 'down' },
      ],
    },
  })
  assert.equal(body.ok, true)
  assert.equal(body.generatedAt, '2026-11-29T01:00:00.000Z')
  assert.equal(body.prefs.default, 'auto')
  assert.equal(body.prefsSource.source, 'file')
  assert.equal(body.carrier.started, true)
  assert.deepEqual(body.devices.map((device) => device.name), ['mcloud', 's5', 'server'], 'interconnect 顺序 + 载波配置补充')

  const mcloud = body.devices.find((device) => device.name === 'mcloud')
  assert.equal(mcloud.managed, true)
  assert.equal(mcloud.preference, 'ssh')
  assert.equal(mcloud.preferenceSource, 'device')
  assert.deepEqual(mcloud.actual, { mode: 'ssh', fallback: false, source: 'carrier' })
  assert.equal(mcloud.health, 'up')
  assert.equal(mcloud.latencyMs, 42)
  assert.deepEqual(mcloud.availableModes, ['auto', 'iroh', 'ssh'])
  assert.equal(mcloud.origin, '127.0.0.1:13086', 'origin 必须脱敏（不带 userinfo/path/query）')
  assert.equal(mcloud.degradedReason, null)

  const s5 = body.devices.find((device) => device.name === 's5')
  assert.equal(s5.managed, false, 's5 的 adb 链路不归本插件承载：不能假装能切')
  assert.deepEqual(s5.actual, { mode: null, fallback: false, source: 'external' })
  assert.equal(s5.health, 'down')
  assert.equal(s5.link, 'down')
  assert.deepEqual(s5.availableModes, ['auto'])
  assert.match(s5.note, /外部链路/)
  assert.equal(s5.latencyMs, null, '外部链路没有探活，不能编延迟')

  const server = body.devices.find((device) => device.name === 'server')
  assert.equal(server.generatedAt, undefined)
  assert.equal(server.managed, false, '载波 status 里没有 server → 外部链路')
})

test('GET 快照：interconnect/载波都不可用时也返回稳定结构，不抛错', () => {
  const body = buildButlerRoute({
    now: 1,
    carrierConfigured: false,
    configuredDevices: [],
    interconnect: {
      peers() {
        throw new Error('boom')
      },
    },
  })
  assert.equal(body.ok, true)
  assert.deepEqual(body.devices, [])
  assert.equal(body.interconnect.available, true)
  assert.equal(body.interconnect.error, '读取 interconnect peers 失败')
  assert.equal(body.prefsSource.fallback, true)

  const fallback = fallbackButlerRoute('组装炸了', 1)
  assert.equal(fallback.ok, false)
  assert.equal(fallback.error.code, 'route-read-failed')
  assert.equal(fallback.generatedAt, new Date(1).toISOString())
  assert.deepEqual(fallback.devices, [])
})

test('GET 快照：偏好里已不在目录中的设备列入 ignoredDevices（不静默吞掉）', () => {
  const body = buildButlerRoute({
    prefsResult: { prefs: { devices: { ghost: { mode: 'ssh' } } }, source: 'file', fallback: false },
    interconnect: { peers: () => [{ instanceId: 'server', origin: '127.0.0.1:13080', link: 'up' }] },
  })
  assert.deepEqual(body.ignoredDevices, ['ghost'])
  assert.equal(body.devices.length, 1)
})
