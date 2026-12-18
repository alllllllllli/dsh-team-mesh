/**
 * 网络连接路线偏好（route prefs）：`GET|POST api/butler/route` 的数据层。
 *
 * 落盘：`<root>/route-prefs.json`
 *   {
 *     "schemaVersion": 1,
 *     "default": "auto",
 *     "devices": { "server": { "mode": "ssh" }, "mcloud": { "mode": "iroh" } }
 *   }
 *
 * 语义：
 *   - `mode` 取值 `auto | iroh | ssh | frp | adb`；`auto` = 不干预，沿用配置里的
 *     `transport` / `fallbackTransport` 自动选路（1.0.0 起的原行为）。
 *   - `devices[name]` 缺省或 `mode:"auto"` 都等价于「该设备没有偏好」；`default` 是非 auto
 *     时的全局偏好。`auto` 条目不会留在磁盘上（省得文件里堆一坨废话）。
 *   - 偏好只对**本插件承载层管理的设备**（`config.irohLink.peers` 里有同名 peer）生效；
 *     其它设备（例如 s5 的 adb 转发）是外部链路，只观测不切换 —— GET 里如实标
 *     `managed:false` / `actual.source:"external"`，不假装能改。
 *
 * 硬约束：
 *   1. 读永不抛错：文件不存在 / 损坏 / 不可读 → 回落 `{default:"auto",devices:{}}`，
 *      并如实给出 `source`（`missing|corrupt|unreadable`）与原因；读坏文件不删、不改。
 *   2. 写只发生在 `POST api/butler/route`：先校验（未知设备 / 未知 mode 一律拒绝），
 *      再原子写（`writeJsonAtomic`：同目录 tmp + rename），不会留半截文件。
 *   3. 本模块不 import 任何网络/子进程 API；选路排序（`buildModeChain`）是纯函数，可单测。
 */
import { join } from 'node:path'

import { readJsonFile, resolveStateRoot, sanitizeOrigin, writeJsonAtomic } from './iroh-link/host-adapter.js'

/* ─────────────────────────── 常量 ─────────────────────────── */

/** 偏好在 `<root>/` 下的文件名。 */
export const ROUTE_PREFS_FILE_NAME = 'route-prefs.json'
/** `POST api/butler/route` 的 child path（exact raw handler，挂 `ROUTE_PREFIX` 下）。 */
export const BUTLER_ROUTE_FILE = 'api/butler/route'
/** 合法的路线 mode；`auto` = 不干预。 */
export const ROUTE_MODES = Object.freeze(['auto', 'iroh', 'ssh', 'frp', 'adb'])
/** 缺省偏好：auto（与 1.0.0 的自动选路完全一致）。 */
export const ROUTE_DEFAULT_MODE = 'auto'
/** 偏好文件结构版本；以后改结构时用来拒绝/迁移旧文件。 */
export const ROUTE_PREFS_SCHEMA_VERSION = 1
/** 写请求体上限：三个设备 + 一个 default，4 KB 绰绰有余。 */
export const ROUTE_BODY_MAX_BYTES = 4096
/** 设备名 / 路线名的合法字符（写盘前必须过这条，避免把换行写进 JSON 键）。 */
const ROUTE_NAME_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/

/* ─────────────────────────── 路径 / 缺省值 ─────────────────────────── */

/** 偏好文件的绝对路径。 */
export function routePrefsPathOf(root) {
  return join(root, ROUTE_PREFS_FILE_NAME)
}

/** 缺省偏好（每个设备都走 auto）。 */
export function emptyRoutePrefs() {
  return { schemaVersion: ROUTE_PREFS_SCHEMA_VERSION, default: ROUTE_DEFAULT_MODE, devices: {} }
}

/** 把对象按 key 排序后重建，保证落盘/比较稳定。 */
function sortDevices(devices) {
  const sorted = {}
  for (const name of Object.keys(devices).sort()) sorted[name] = devices[name]
  return sorted
}

/* ─────────────────────────── 读取 / 归一化 ─────────────────────────── */

/**
 * 把任意输入收敛成内部偏好结构，绝不抛错。
 *
 * - 未知 mode / `auto` 条目丢弃；设备名不合法的键丢弃。
 * - 兼容 `devices[name]` 直接写字符串 mode 的旧/手写形态。
 *
 * @param {unknown} raw
 * @returns {{schemaVersion:number, default:string, devices:Record<string,{mode:string}>}}
 */
export function normalizeRoutePrefs(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const rawDefault = typeof source.default === 'string' ? source.default.trim() : ''
  const fallbackMode = ROUTE_MODES.includes(rawDefault) ? rawDefault : ROUTE_DEFAULT_MODE
  const devices = {}
  const rawDevices = source.devices && typeof source.devices === 'object' && !Array.isArray(source.devices)
    ? source.devices
    : {}
  for (const [name, value] of Object.entries(rawDevices)) {
    const key = String(name).trim()
    if (!ROUTE_NAME_PATTERN.test(key)) continue
    const mode = typeof value === 'string'
      ? value.trim()
      : (value && typeof value === 'object' && typeof value.mode === 'string' ? value.mode.trim() : '')
    if (!ROUTE_MODES.includes(mode) || mode === ROUTE_DEFAULT_MODE) continue
    devices[key] = { mode }
  }
  return {
    schemaVersion: ROUTE_PREFS_SCHEMA_VERSION,
    default: fallbackMode,
    devices: sortDevices(devices),
  }
}

/**
 * 读偏好文件。永不 reject：缺失/损坏/不可读都回落 auto，并如实报告来源。
 *
 * @param {object} [options]
 * @param {string} options.root 状态目录，由宿主指定
 * @param {object} [options.fsDeps] fs 注入（readFile）
 * @returns {Promise<{prefs:object, source:'file'|'missing'|'corrupt'|'unreadable', fallback:boolean, reason?:string}>}
 */
export async function readRoutePrefs(options = {}) {
  const root = resolveStateRoot(options)
  if (!root) return { prefs: emptyRoutePrefs(), source: 'unreadable', fallback: true, reason: '未指定状态目录 root' }
  const file = routePrefsPathOf(root)
  const read = await readJsonFile(file, options.fsDeps)
  if (read.ok === true) {
    return { prefs: normalizeRoutePrefs(read.value), source: 'file', fallback: false }
  }
  if (read.code === 'missing') {
    return {
      prefs: emptyRoutePrefs(),
      source: 'missing',
      fallback: true,
      reason: '还没有路线偏好文件：按 auto（自动选路）处理',
    }
  }
  if (read.code === 'corrupt') {
    return {
      prefs: emptyRoutePrefs(),
      source: 'corrupt',
      fallback: true,
      reason: '路线偏好文件不是合法 JSON：按 auto 处理（原文件保留，下次保存时覆盖）',
    }
  }
  return { prefs: emptyRoutePrefs(), source: 'unreadable', fallback: true, reason: read.reason }
}

/**
 * 原子写偏好文件（tmp + rename）。
 *
 * @param {unknown} prefs 任意偏好结构（内部会先归一化）
 * @param {object} [options]
 * @param {string} options.root 状态目录，由宿主指定
 * @param {object} [options.fsDeps]
 * @returns {Promise<{ok:true, path:string} | {ok:false, reason:string}>} 永不 reject
 */
export async function writeRoutePrefs(prefs, options = {}) {
  const root = resolveStateRoot(options)
  if (!root) return { ok: false, reason: '未指定状态目录 root' }
  const file = routePrefsPathOf(root)
  const written = await writeJsonAtomic(file, normalizeRoutePrefs(prefs), options.fsDeps)
  if (written.ok !== true) return { ok: false, reason: written.reason }
  return { ok: true, path: file }
}

/* ─────────────────────────── 校验 / 合并 ─────────────────────────── */

/** 稳定序列化：用于比较两份偏好是否等价。 */
function canonicalPrefs(prefs) {
  const normalized = normalizeRoutePrefs(prefs)
  return JSON.stringify(normalized)
}

/** 校验失败结果：稳定 code + 人话 reason，交给 HTTP 层选状态码。 */
function invalid(status, code, reason) {
  return { ok: false, status, code, reason }
}

/**
 * 校验 `POST api/butler/route` 的请求体。
 *
 * 只接受 `{ default?, devices? }`：
 *   - `default` 必须是 ROUTE_MODES 之一；
 *   - `devices` 的每个键必须是**已知设备**（来自运行时设备目录），值必须是
 *     `{ mode }` 或字符串 mode，且 mode 合法。
 *
 * @param {unknown} payload
 * @param {{knownDevices?: string[]}} [options]
 * @returns {{ok:true, patch:{default?:string, devices:Record<string,string>}} | {ok:false, status:number, code:string, reason:string}}
 */
export function validateRoutePrefsPayload(payload, options = {}) {
  const known = new Set()
  for (const name of Array.isArray(options.knownDevices) ? options.knownDevices : []) {
    if (typeof name === 'string' && name.trim() !== '') known.add(name.trim())
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return invalid(400, 'bad-body', '请求体必须是 JSON 对象')
  }
  for (const key of Object.keys(payload)) {
    if (key !== 'default' && key !== 'devices') {
      return invalid(400, 'unknown-field', '只接受 default / devices 两个字段')
    }
  }
  const patch = { devices: {} }
  if (Object.prototype.hasOwnProperty.call(payload, 'default')) {
    const mode = typeof payload.default === 'string' ? payload.default.trim() : ''
    if (!ROUTE_MODES.includes(mode)) {
      return invalid(400, 'unknown-mode', `未知默认路线：只接受 ${ROUTE_MODES.join(' / ')}`)
    }
    patch.default = mode
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'devices')) {
    const rawDevices = payload.devices
    if (rawDevices === null || typeof rawDevices !== 'object' || Array.isArray(rawDevices)) {
      return invalid(400, 'bad-body', 'devices 必须是 JSON 对象（设备名 → { mode }）')
    }
    for (const [rawName, value] of Object.entries(rawDevices)) {
      const name = String(rawName).trim()
      if (name === '' || !known.has(name)) {
        const knownText = [...known].join(', ') || '(无)'
        return invalid(400, 'unknown-device', `未知设备：${name.slice(0, 60) || '(空)'}（已知：${knownText}）`)
      }
      const mode = typeof value === 'string'
        ? value.trim()
        : (value && typeof value === 'object' && typeof value.mode === 'string' ? value.mode.trim() : '')
      if (!ROUTE_MODES.includes(mode)) {
        return invalid(400, 'unknown-mode', `设备 ${name} 的路线未知：只接受 ${ROUTE_MODES.join(' / ')}`)
      }
      patch.devices[name] = mode
    }
  }
  return { ok: true, patch }
}

/**
 * 把校验通过的 patch 合并进当前偏好。
 *
 * 合并语义：patch 里出现的设备覆盖/删除，未出现的保持；`default` 同理。
 * `mode:"auto"` 等于删除该设备偏好；结果为空 devices 时文件仍是合法结构。
 *
 * @param {unknown} current 当前偏好
 * @param {{default?:string, devices:Record<string,string>}} patch 已校验的 patch
 * @returns {{next:{schemaVersion:number,default:string,devices:object}, changed:boolean, touched:string[], defaultChanged:boolean}}
 */
export function mergeRoutePrefs(current, patch) {
  const base = normalizeRoutePrefs(current)
  const next = { schemaVersion: ROUTE_PREFS_SCHEMA_VERSION, default: base.default, devices: { ...base.devices } }
  const touched = new Set()
  let defaultChanged = false
  if (typeof patch.default === 'string' && patch.default !== next.default) {
    next.default = patch.default
    defaultChanged = true
  }
  for (const [name, mode] of Object.entries(patch.devices ?? {})) {
    const previous = next.devices[name]?.mode ?? ROUTE_DEFAULT_MODE
    if (mode === ROUTE_DEFAULT_MODE) {
      if (next.devices[name]) {
        delete next.devices[name]
        touched.add(name)
      }
      continue
    }
    if (previous !== mode) {
      next.devices[name] = { mode }
      touched.add(name)
    }
  }
  const normalized = normalizeRoutePrefs(next)
  const changed = canonicalPrefs(normalized) !== canonicalPrefs(base)
  return { next: normalized, changed, touched: [...touched].sort(), defaultChanged }
}

/**
 * 校验 + 合并一步到位（POST handler 用）。
 *
 * @param {unknown} current 当前偏好
 * @param {unknown} payload 请求体
 * @param {{knownDevices?: string[]}} [options]
 * @returns {{ok:true, next:object, changed:boolean, touched:string[], defaultChanged:boolean} | {ok:false, status:number, code:string, reason:string}}
 */
export function planRoutePrefsUpdate(current, payload, options = {}) {
  const validated = validateRoutePrefsPayload(payload, options)
  if (validated.ok !== true) return validated
  const merged = mergeRoutePrefs(current, validated.patch)
  return { ok: true, ...merged }
}

/* ─────────────────────────── 选路（纯函数） ─────────────────────────── */

/**
 * 计算某设备的**有效偏好**（设备级 > 全局默认 > auto）。
 *
 * @param {unknown} prefs 偏好结构
 * @param {string} device 设备名
 * @returns {{mode:string, source:'device'|'default'|'auto'}}
 */
export function effectiveRouteMode(prefs, device) {
  const normalized = normalizeRoutePrefs(prefs)
  const entry = typeof device === 'string' ? normalized.devices[device] : undefined
  if (entry && entry.mode) return { mode: entry.mode, source: 'device' }
  if (normalized.default !== ROUTE_DEFAULT_MODE) return { mode: normalized.default, source: 'default' }
  return { mode: ROUTE_DEFAULT_MODE, source: 'auto' }
}

/**
 * 按偏好给候选路线排序（纯函数，承载层与单测共用）。
 *
 * 规则：
 *   - `preferred:"auto"` → 原样返回配置的候选顺序（`[transport, fallbackTransport]`）；
 *   - `preferred` 是具体 mode 且可用 → 排在第一位，其余候选去重后跟在后面；
 *   - `preferred` 不可用（没有该承载实现 / 该 peer 缺少对应配置）→ **不丢掉配置候选**，
 *     只是在 `skipped` 里留下如实原因，让上层展示「偏好不可用、已回退」。
 *
 * 硬约束：无论偏好是什么，返回的 `chain` 都包含全部合法的配置候选 —— 偏好永远
 * 不能把设备彻底断掉。
 *
 * @param {object} [options]
 * @param {string} [options.preferred] 有效偏好 mode
 * @param {string[]} [options.baseModes] 配置候选（transport、fallbackTransport）
 * @param {(mode:string)=>{ok:boolean, reason?:string}} [options.usability] 可行性判定
 * @returns {{preferred:string, chain:string[], skipped:Array<{mode:string, reason:string}>}}
 */
export function buildModeChain(options = {}) {
  const base = []
  for (const raw of Array.isArray(options.baseModes) ? options.baseModes : []) {
    if (typeof raw !== 'string') continue
    const mode = raw.trim()
    if (mode === ROUTE_DEFAULT_MODE) continue
    if (!ROUTE_MODES.includes(mode)) continue
    if (!base.includes(mode)) base.push(mode)
  }
  let preferred = typeof options.preferred === 'string' ? options.preferred.trim() : ROUTE_DEFAULT_MODE
  if (!ROUTE_MODES.includes(preferred)) preferred = ROUTE_DEFAULT_MODE
  const skipped = []
  const head = []
  if (preferred !== ROUTE_DEFAULT_MODE) {
    let usable
    try {
      usable = typeof options.usability === 'function' ? options.usability(preferred) : { ok: true }
    } catch {
      usable = { ok: false, reason: '可用性检查失败' }
    }
    if (usable && usable.ok === true) {
      head.push(preferred)
    } else {
      const reason = usable && typeof usable.reason === 'string' && usable.reason !== ''
        ? usable.reason
        : '不可用'
      skipped.push({ mode: preferred, reason })
    }
  }
  return { preferred, chain: [...head, ...base.filter((mode) => !head.includes(mode))], skipped }
}

/* ─────────────────────────── GET 响应组装 ─────────────────────────── */

/**
 * 组装 `GET api/butler/route` 的响应体（纯函数：调用方把原始数据取好传进来）。
 *
 * 设备目录 = interconnect 的 peers（实时拓扑，含外部链路设备）
 *          ∪ `config.irohLink.peers` 的名字（载波配置）
 *          ∪ 载波状态里的 peers（万一前面两个都没读到）。
 *
 * 任何一处读不到都不抛错：字段如实为 null / `unknown`，原因进 `error` / `note`。
 *
 * @param {object} [input]
 * @param {{prefs:object, source:string, fallback:boolean, reason?:string}} [input.prefsResult]
 * @param {object|null} [input.carrierStatus] `IrohLinkService.status()` 或 null
 * @param {boolean} [input.carrierConfigured] `config.irohLink.enabled` 是否为 true
 * @param {string[]} [input.configuredDevices] 载波配置里的 peer 名
 * @param {unknown} [input.interconnect] `ctx.interconnect`（只调同步的 peers()）
 * @param {number} [input.now] 测试注入
 * @returns {object}
 */
export function buildButlerRoute(input = {}) {
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const prefsResult = input.prefsResult ?? { prefs: emptyRoutePrefs(), source: 'missing', fallback: true }
  const prefs = normalizeRoutePrefs(prefsResult.prefs)
  const carrierStatus = input.carrierStatus && typeof input.carrierStatus === 'object' ? input.carrierStatus : null
  const carrierConfigured = input.carrierConfigured === true
  const configuredSet = new Set()
  for (const name of Array.isArray(input.configuredDevices) ? input.configuredDevices : []) {
    if (typeof name === 'string' && name.trim() !== '') configuredSet.add(name.trim())
  }

  // interconnect：只认能同步读 peers() 的服务；失败如实记录、不抛。
  const interconnectPeers = []
  let interconnectAvailable = false
  let interconnectError = ''
  const interconnect = input.interconnect
  if (interconnect && typeof interconnect === 'object' && typeof interconnect.peers === 'function') {
    interconnectAvailable = true
    try {
      const rows = interconnect.peers()
      if (Array.isArray(rows)) {
        for (const row of rows) {
          if (row === null || typeof row !== 'object') continue
          const name = typeof row.instanceId === 'string' ? row.instanceId.trim() : ''
          if (name === '') continue
          interconnectPeers.push({
            name: name.slice(0, 80),
            origin: sanitizeOrigin(row.origin),
            link: row.link === 'up' ? 'up' : 'down',
          })
        }
      }
    } catch {
      interconnectError = '读取 interconnect peers 失败'
    }
  }

  const carrierPeers = Array.isArray(carrierStatus?.peers) ? carrierStatus.peers.filter((peer) => peer && typeof peer === 'object') : []
  const carrierByName = new Map()
  for (const peer of carrierPeers) {
    if (typeof peer.name === 'string' && peer.name !== '') carrierByName.set(peer.name, peer)
  }

  const names = []
  const pushName = (name) => {
    if (typeof name !== 'string') return
    const trimmed = name.trim()
    if (trimmed === '' || names.includes(trimmed)) return
    names.push(trimmed)
  }
  for (const peer of interconnectPeers) pushName(peer.name)
  for (const name of Array.isArray(input.configuredDevices) ? input.configuredDevices : []) pushName(name)
  for (const peer of carrierPeers) pushName(peer.name)

  const devices = names.map((name) => {
    const inter = interconnectPeers.find((peer) => peer.name === name) ?? null
    const carrier = carrierByName.get(name) ?? null
    const managed = carrier !== null
    const effective = effectiveRouteMode(prefs, name)
    const available = []
    if (managed) {
      available.push(ROUTE_DEFAULT_MODE)
      for (const mode of Array.isArray(carrier.availableModes) ? carrier.availableModes : []) {
        if (typeof mode === 'string' && ROUTE_MODES.includes(mode) && mode !== ROUTE_DEFAULT_MODE && !available.includes(mode)) {
          available.push(mode)
        }
      }
    } else {
      available.push(ROUTE_DEFAULT_MODE)
    }
    const actual = managed
      ? {
        mode: typeof carrier.transport === 'string' && carrier.transport !== '' ? carrier.transport : null,
        fallback: carrier.usingFallback === true,
        source: 'carrier',
      }
      : { mode: null, fallback: false, source: 'external' }
    const health = managed
      ? (typeof carrier.state === 'string' && carrier.state !== '' ? carrier.state : 'unknown')
      : (inter === null ? 'unknown' : (inter.link === 'up' ? 'up' : 'down'))
    // ponytail: 外部链路设备（当前只有 s5 的 adb 转发）保持 observe-only —— 本插件没有
    // adb transport，也没有 s5 的 adb 配置；硬塞一个切换按钮只会给出「点了没反应」的假
    // 能力。升级路径：新增 lib/iroh-link/transports/adb.js（`adb -s <serial> forward
    // tcp:<port> tcp:<remotePort>`，stop 时 `adb forward --remove`），给 irohLink.peers.s5
    // 配 adb 段并注册进 TRANSPORTS，这个 note 分支自然消失；在此之前 managed:false 是诚实的。
    let note = ''
    if (!managed) {
      if (configuredSet.has(name)) {
        note = carrierConfigured
          ? '载波层已配置该设备但当前没有承载状态（可能仍在启动或启动失败）：暂不可切换'
          : '载波层未启用（config.irohLink.enabled 未开）：只观测 interconnect 链路'
      } else {
        note = '外部链路（不由本插件承载）：只观测，路线偏好不会自动生效'
        if (effective.mode !== ROUTE_DEFAULT_MODE) note = `外部链路（不由本插件承载）：偏好 ${effective.mode} 不会自动生效`
      }
    }
    const routeReason = managed && typeof carrier.routeReason === 'string' && carrier.routeReason !== ''
      ? carrier.routeReason
      : null
    return {
      name,
      managed,
      preference: effective.mode,
      preferenceSource: effective.source,
      actual,
      health,
      link: inter === null ? null : inter.link,
      origin: inter === null ? null : inter.origin,
      latencyMs: managed && Number.isFinite(carrier.lastLatencyMs) && carrier.lastLatencyMs >= 0
        ? Math.round(carrier.lastLatencyMs)
        : null,
      availableModes: available,
      degradedReason: routeReason,
      lastError: managed && typeof carrier.lastError === 'string' && carrier.lastError !== '' ? carrier.lastError : null,
      note: note === '' ? undefined : note,
    }
  })

  const knownNames = new Set(names)
  const ignoredDevices = Object.keys(prefs.devices).filter((name) => !knownNames.has(name))
  const prefsSource = {
    source: typeof prefsResult.source === 'string' ? prefsResult.source : 'missing',
    fallback: prefsResult.fallback === true,
  }
  if (typeof prefsResult.reason === 'string' && prefsResult.reason !== '') prefsSource.reason = prefsResult.reason

  const body = {
    generatedAt: new Date(now).toISOString(),
    ok: true,
    prefs: { default: prefs.default, devices: prefs.devices },
    prefsSource,
    carrier: {
      configured: carrierConfigured,
      started: carrierStatus?.started === true,
      transport: carrierStatus?.transport ?? null,
      fallbackTransport: carrierStatus?.fallbackTransport ?? null,
    },
    interconnect: {
      available: interconnectAvailable,
      ...(interconnectError === '' ? {} : { error: interconnectError }),
    },
    devices,
    ignoredDevices,
  }
  return body
}

/**
 * 兜底响应：组装层出现意料之外的异常时用（形状与 {@link buildButlerRoute} 一致）。
 *
 * @param {string} reason 人话原因（不塞原始异常文本）
 * @param {number} [now] 时间戳
 * @returns {object}
 */
export function fallbackButlerRoute(reason, now) {
  const at = Number.isFinite(now) ? now : Date.now()
  return {
    generatedAt: new Date(at).toISOString(),
    ok: false,
    prefs: { default: ROUTE_DEFAULT_MODE, devices: {} },
    prefsSource: { source: 'missing', fallback: true, reason: String(reason ?? '路线读取失败') },
    carrier: { configured: false, started: false, transport: null, fallbackTransport: null },
    interconnect: { available: false },
    devices: [],
    ignoredDevices: [],
    error: { code: 'route-read-failed', message: '路线快照生成失败（详见 DSH 宿主日志）' },
  }
}
