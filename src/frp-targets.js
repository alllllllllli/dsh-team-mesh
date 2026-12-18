/**
 * frp 公网目标覆盖（设置页可写）：`GET|POST api/butler/frp` 的数据层。
 *
 * 为什么不直接改 cordis.patch.yml：承载层已经有「只写状态目录」的先例
 * （`route-prefs.json`），改写用户配置风险大。覆盖只存设置页填的 peer：
 *
 *   落盘：`<root>/frp-targets.json`
 *   {
 *     "schemaVersion": 1,
 *     "targets": {
 *       "server": { "remoteHost": "xxx.sakurafrp.cc", "remotePort": 12345, "mode": "tcp" }
 *     }
 *   }
 *
 * 语义：
 *   - 只有**覆盖**才写在这里；某 peer 没有条目 = 用 `cordis.patch.yml` 里的 `peer.frp`。
 *   - 覆盖优先于配置；`POST` 传 `null` 删除覆盖，回落到配置。
 *   - 承载层每次激活前重取本文件（`readFrpTargets` 注入 IrohLinkService），保存后
 *     不重启 DSH 即可重连生效；DSH 重启后文件仍在，覆盖继续生效。
 *
 * 硬约束：
 *   1. 读永不抛错：缺失/损坏/不可读 → 空覆盖，并如实给出 `source` 与原因；读坏不删、不改。
 *   2. 写只发生在 `POST api/butler/frp`：先校验（未知设备 / 非法 host/port/mode 一律拒绝），
 *      再原子写（`writeJsonAtomic`：同目录 tmp + rename），不留半截文件。
 *   3. 本模块不 import 任何网络/子进程 API；校验/合并/快照组装都是纯函数，可单测。
 */
import { join } from 'node:path'

import { readJsonFile, resolveStateRoot, writeJsonAtomic } from './iroh-link/host-adapter.js'
import { FRP_HOST_PATTERN, FRP_MODES, normalizeFrpTarget } from './iroh-link/shared.js'

/* ─────────────────────────── 常量 ─────────────────────────── */

/** 覆盖文件在 `<root>/` 下的文件名。 */
export const FRP_TARGETS_FILE_NAME = 'frp-targets.json'
/** `GET|POST api/butler/frp` 的 child path（exact raw handler，挂 `ROUTE_PREFIX` 下）。 */
export const BUTLER_FRP_FILE = 'api/butler/frp'
/** 覆盖文件结构版本。 */
export const FRP_TARGETS_SCHEMA_VERSION = 1
/** 写请求体上限：几个 peer + host/port/mode，4 KB 绰绰有余。 */
export const FRP_BODY_MAX_BYTES = 4096
/** 设备名合法字符（与 route-prefs 一致，避免换行写进 JSON 键）。 */
const PEER_NAME_PATTERN = /^[A-Za-z0-9._:-]{1,80}$/
const TARGET_FIELDS = ['remoteHost', 'remotePort', 'mode', 'caFile']

/* ─────────────────────────── 路径 / 缺省值 ─────────────────────────── */

/** 覆盖文件的绝对路径。 */
export function frpTargetsPathOf(root) {
  return join(root, FRP_TARGETS_FILE_NAME)
}

/** 空覆盖。 */
export function emptyFrpTargets() {
  return { schemaVersion: FRP_TARGETS_SCHEMA_VERSION, targets: {} }
}

function sortTargets(targets) {
  const sorted = {}
  for (const name of Object.keys(targets).sort()) sorted[name] = targets[name]
  return sorted
}

/** 把单个目标收敛成落盘形状（非法值 → null，不抛错）。 */
function normalizeOverride(raw) {
  const target = normalizeFrpTarget(raw)
  if (!target.remoteHost || !FRP_HOST_PATTERN.test(target.remoteHost)) return null
  if (!Number.isInteger(target.remotePort) || target.remotePort < 1 || target.remotePort > 65535) return null
  const out = { remoteHost: target.remoteHost, remotePort: target.remotePort, mode: target.mode }
  if (target.caFile) out.caFile = target.caFile
  return out
}

/* ─────────────────────────── 读取 / 归一化 ─────────────────────────── */

/**
 * 把纯 targets 映射收敛成合法覆盖表（非法条目静默丢弃，不抛错）。
 * 承载层注入的 reader 返回这个形状。
 *
 * @param {unknown} raw
 * @returns {Record<string, {remoteHost:string, remotePort:number, mode:string}>}
 */
export function normalizeFrpTargetMap(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const targets = {}
  for (const [rawName, value] of Object.entries(source)) {
    const name = String(rawName).trim()
    if (!PEER_NAME_PATTERN.test(name)) continue
    const target = normalizeOverride(value)
    if (target !== null) targets[name] = target
  }
  return sortTargets(targets)
}

/**
 * 把任意文件内容收敛成覆盖结构，绝不抛错。
 *
 * @param {unknown} raw
 * @returns {{schemaVersion:number, targets:Record<string, {remoteHost:string, remotePort:number, mode:string}>}}
 */
export function normalizeFrpTargets(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    schemaVersion: FRP_TARGETS_SCHEMA_VERSION,
    targets: normalizeFrpTargetMap(source.targets),
  }
}

/**
 * 读覆盖文件。永不 reject：缺失/损坏/不可读都回落空覆盖，并如实报告来源。
 *
 * @param {object} [options]
 * @param {string} options.root 状态目录，由宿主指定
 * @param {object} [options.fsDeps] fs 注入（readFile）
 * @returns {Promise<{targets:object, source:'file'|'missing'|'corrupt'|'unreadable', fallback:boolean, reason?:string}>}
 */
export async function readFrpTargets(options = {}) {
  const root = resolveStateRoot(options)
  if (!root) return { targets: {}, source: 'unreadable', fallback: true, reason: '未指定状态目录 root' }
  const file = frpTargetsPathOf(root)
  const read = await readJsonFile(file, options.fsDeps)
  if (read.ok === true) {
    const normalized = normalizeFrpTargets(read.value)
    return { targets: normalized.targets, source: 'file', fallback: false }
  }
  if (read.code === 'missing') {
    return {
      targets: {},
      source: 'missing',
      fallback: true,
      reason: '还没有 frp 目标覆盖文件：全部使用 cordis.patch.yml 里的配置',
    }
  }
  if (read.code === 'corrupt') {
    return {
      targets: {},
      source: 'corrupt',
      fallback: true,
      reason: 'frp 目标覆盖文件不是合法 JSON：按无覆盖处理（原文件保留，下次保存时覆盖）',
    }
  }
  return { targets: {}, source: 'unreadable', fallback: true, reason: read.reason }
}

/**
 * 原子写覆盖文件（tmp + rename）。
 *
 * @param {unknown} targets 纯 targets 映射或完整文件结构（内部会归一化）
 * @param {object} options
 * @param {string} options.root 状态目录，由宿主指定
 * @returns {Promise<{ok:true, path:string} | {ok:false, reason:string}>} 永不 reject
 */
export async function writeFrpTargets(targets, options = {}) {
  const root = resolveStateRoot(options)
  if (!root) return { ok: false, reason: '未指定状态目录 root' }
  const file = frpTargetsPathOf(root)
  // 同时接受「完整文件结构 {targets}」与「纯映射」两种调用方式。
  const shaped = targets && typeof targets === 'object' && targets.targets && typeof targets.targets === 'object'
    ? targets
    : { targets }
  const written = await writeJsonAtomic(file, normalizeFrpTargets(shaped), options.fsDeps)
  if (written.ok !== true) return { ok: false, reason: written.reason }
  return { ok: true, path: file }
}

/* ─────────────────────────── 校验 / 合并 ─────────────────────────── */

function invalid(status, code, reason) {
  return { ok: false, status, code, reason }
}

/** 校验并整理单个目标输入：`null` 或空目标 = 删除覆盖。 */
function parseTargetInput(value, name) {
  if (value === null) return { ok: true, target: null }
  if (typeof value !== 'object' || Array.isArray(value)) {
    return invalid(400, 'bad-body', `设备 ${name} 的目标必须是对象或 null（null = 清除覆盖）`)
  }
  for (const key of Object.keys(value)) {
    if (!TARGET_FIELDS.includes(key)) {
      return invalid(400, 'unknown-field', `设备 ${name} 的目标只接受 remoteHost / remotePort / mode / caFile（可选）字段`)
    }
  }
  if (value.caFile !== undefined && value.caFile !== null && typeof value.caFile !== 'string') {
    return invalid(400, 'bad-ca-file', `设备 ${name} 的 caFile 必须是 PEM 证书路径字符串（仅 mode=https 用，可留空）`)
  }
  const caFile = typeof value.caFile === 'string' ? value.caFile.trim() : ''
  if (caFile.length > 1024) {
    return invalid(400, 'bad-ca-file', `设备 ${name} 的 caFile 路径过长（上限 1024 字符）`)
  }
  const remoteHost = typeof value.remoteHost === 'string' ? value.remoteHost.trim() : ''
  const rawPort = value.remotePort
  const portBlank = rawPort === undefined || rawPort === null || rawPort === '' || rawPort === 0 || rawPort === '0'
  const rawMode = typeof value.mode === 'string' ? value.mode.trim().toLowerCase() : '';
  const clearing = remoteHost === '' && portBlank
  if (clearing) {
    if (rawMode !== '' && !FRP_MODES.includes(rawMode)) {
      return invalid(400, 'bad-mode', `设备 ${name} 的 mode 未知：只接受 ${FRP_MODES.join(' / ')}`)
    }
    if (caFile !== '') {
      return invalid(400, 'bad-host', `设备 ${name} 给了 caFile 但 remoteHost/remotePort 为空：要清空请把三个字段都留空`)
    }
    return { ok: true, target: null }
  }
  if (!remoteHost || !FRP_HOST_PATTERN.test(remoteHost)) {
    return invalid(
      400,
      'bad-host',
      `设备 ${name} 的 remoteHost 不合法：只填域名/IP（不含协议、端口、路径、空格），例如 xxx.sakurafrp.cc`,
    )
  }
  const remotePort = Number(rawPort)
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
    return invalid(400, 'bad-port', `设备 ${name} 的 remotePort 必须是 1-65535 的整数`)
  }
  const mode = rawMode === '' ? 'tcp' : rawMode
  if (!FRP_MODES.includes(mode)) {
    return invalid(400, 'bad-mode', `设备 ${name} 的 mode 未知：只接受 ${FRP_MODES.join(' / ')}`)
  }
  if (caFile !== '' && mode !== 'https') {
    return invalid(400, 'bad-ca-file', `设备 ${name} 填了 caFile 但 mode=${mode}：caFile 只在 mode=https 时使用`)
  }
  const target = { remoteHost, remotePort, mode }
  if (caFile !== '') target.caFile = caFile
  return { ok: true, target }
}

/**
 * 校验 `POST api/butler/frp` 的请求体：只接受 `{ devices: { <已知peer>: 目标|null } }`。
 *
 * @param {unknown} payload
 * @param {{knownDevices?: string[]}} [options]
 * @returns {{ok:true, patch:{targets:Record<string, object|null>}} | {ok:false, status:number, code:string, reason:string}}
 */
export function validateFrpTargetsPayload(payload, options = {}) {
  const known = new Set()
  for (const name of Array.isArray(options.knownDevices) ? options.knownDevices : []) {
    if (typeof name === 'string' && name.trim() !== '') known.add(name.trim())
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return invalid(400, 'bad-body', '请求体必须是 JSON 对象')
  }
  for (const key of Object.keys(payload)) {
    if (key !== 'devices') return invalid(400, 'unknown-field', '只接受 devices 一个字段')
  }
  if (payload.devices === null || typeof payload.devices !== 'object' || Array.isArray(payload.devices)) {
    return invalid(400, 'bad-body', 'devices 必须是 JSON 对象（设备名 → 目标或 null）')
  }
  const patch = { targets: {} }
  for (const [rawName, value] of Object.entries(payload.devices)) {
    const name = String(rawName).trim()
    if (name === '' || !known.has(name)) {
      const knownText = [...known].join(', ') || '(无)'
      return invalid(400, 'unknown-device', `未知设备：${name.slice(0, 60) || '(空)'}（载波配置里的 peer：${knownText}）`)
    }
    const parsed = parseTargetInput(value, name)
    if (parsed.ok !== true) return parsed
    patch.targets[name] = parsed.target
  }
  return { ok: true, patch }
}

/**
 * 把校验通过的 patch 合并进当前覆盖：出现的设备覆盖/删除，未出现的保持。
 *
 * @param {unknown} current 当前覆盖（纯 targets 映射或完整结构）
 * @param {{targets:Record<string, object|null>}} patch
 * @returns {{next:{schemaVersion:number, targets:object}, changed:boolean, touched:string[]}}
 */
export function mergeFrpTargets(current, patch) {
  const baseTargets = normalizeFrpTargetMap(
    current && typeof current === 'object' && current.targets && typeof current.targets === 'object'
      ? current.targets
      : current,
  )
  const nextTargets = { ...baseTargets }
  const touched = new Set()
  for (const [name, target] of Object.entries(patch?.targets ?? {})) {
    const previous = nextTargets[name] ? JSON.stringify(nextTargets[name]) : null
    if (target === null) {
      if (previous === null) continue
      delete nextTargets[name]
      touched.add(name)
      continue
    }
    const serialized = JSON.stringify(target)
    if (previous !== serialized) {
      nextTargets[name] = target
      touched.add(name)
    }
  }
  const sorted = sortTargets(nextTargets)
  const changed = JSON.stringify(sorted) !== JSON.stringify(baseTargets)
  return {
    next: { schemaVersion: FRP_TARGETS_SCHEMA_VERSION, targets: sorted },
    changed,
    touched: [...touched].sort(),
  }
}

/**
 * 校验 + 合并一步到位（POST handler 用）。
 *
 * @param {unknown} currentTargets 当前覆盖映射
 * @param {unknown} payload 请求体
 * @param {{knownDevices?: string[]}} [options]
 */
export function planFrpTargetsUpdate(currentTargets, payload, options = {}) {
  const validated = validateFrpTargetsPayload(payload, options)
  if (validated.ok !== true) return validated
  const merged = mergeFrpTargets(currentTargets, validated.patch)
  return { ok: true, ...merged }
}

/* ─────────────────────────── GET 响应组装 ─────────────────────────── */

/**
 * 组装 `GET api/butler/frp` 的响应体（纯函数）。
 *
 * @param {object} [input]
 * @param {{targets:object, source:string, fallback:boolean, reason?:string}} [input.targetsResult]
 * @param {Array<{name:string, frp:object}>} [input.configuredPeers] 载波配置里的 peer
 * @param {number} [input.now] 测试注入
 */
export function buildFrpSnapshot(input = {}) {
  const now = Number.isFinite(input.now) ? input.now : Date.now()
  const result = input.targetsResult ?? { targets: {}, source: 'missing', fallback: true }
  const overrides = normalizeFrpTargetMap(result.targets)
  const peers = []
  for (const raw of Array.isArray(input.configuredPeers) ? input.configuredPeers : []) {
    if (!raw || typeof raw !== 'object' || typeof raw.name !== 'string' || raw.name === '') continue
    const base = normalizeFrpTarget(raw.frp)
    let configured = null
    if (base.remoteHost && base.remotePort) {
      configured = { remoteHost: base.remoteHost, remotePort: base.remotePort, mode: base.mode }
      if (base.caFile) configured.caFile = base.caFile
    }
    const override = overrides[raw.name] ?? null
    // 覆盖按字段合并：设置页只写 remoteHost/remotePort/mode，配置里的 caFile 等字段不因覆盖丢失。
    const effective = override ? { ...(configured ?? {}), ...override } : configured
    peers.push({
      name: raw.name,
      configured,
      override,
      effective,
      source: override ? 'override' : configured ? 'config' : 'none',
    })
  }
  const source = {
    source: typeof result.source === 'string' ? result.source : 'missing',
    fallback: result.fallback === true,
  }
  if (typeof result.reason === 'string' && result.reason !== '') source.reason = result.reason
  return {
    generatedAt: new Date(now).toISOString(),
    ok: true,
    targets: overrides,
    targetsSource: source,
    peers,
  }
}
