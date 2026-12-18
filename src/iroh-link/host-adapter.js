// Mesh 宿主边界。嵌入其它宿主时，只替换这个适配器，不复制宿主的路径策略。
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export function defaultBinaryPath() {
  const exe = process.platform === 'win32' ? 'dumbpipe.exe' : 'dumbpipe';
  return fileURLToPath(new URL(`../../vendor/iroh/${exe}`, import.meta.url));
}

export function resolveStateRoot({ root } = {}) {
  return typeof root === 'string' && root.trim() !== '' ? root : null
}

// 只展示主机与端口；不要在路线快照中带出 URL 内的用户信息、参数或路径。
export function sanitizeOrigin(origin) {
  if (typeof origin !== 'string') return null
  const raw = origin.trim()
  if (raw === '') return null
  let url
  try {
    url = new URL(raw)
  } catch {
    // 少数配置直接写 `127.0.0.1:13080`（无 scheme）：补一个 http:// 再解析
    try {
      url = new URL(`http://${raw}`)
    } catch {
      return null
    }
  }
  if (typeof url.host !== 'string' || url.host === '') return null
  return url.host
}

/**
 * 读一个 JSON 文件，永不抛错。
 * @param {string} path 绝对路径
 * @param {{readFile?:Function}} [fsDeps] 测试可注入
 * @returns {Promise<{ok:true, value:unknown} | {ok:false, code:'missing'|'corrupt'|'unreadable', reason:string}>}
 */
export async function readJsonFile(path, fsDeps = {}) {
  const read = typeof fsDeps.readFile === 'function' ? fsDeps.readFile : readFile
  let text
  try {
    text = await read(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: false, code: 'missing', reason: '状态文件不存在（首次运行）' }
    return { ok: false, code: 'unreadable', reason: '状态文件读取失败：' + shortErrorCode(error) }
  }
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false, code: 'corrupt', reason: '状态文件不是合法 JSON（保留原文件，不自动删除）' }
  }
}

/**
 * 原子写一个 JSON 文件（同目录 tmp + rename），永不把半截文件留给下一次读取。
 * @param {string} path 绝对路径
 * @param {unknown} value 可 JSON 序列化的值
 * @param {{mkdir?:Function, writeFile?:Function, rename?:Function, unlink?:Function}} [fsDeps] 测试可注入
 * @returns {Promise<{ok:true} | {ok:false, reason:string}>} 永不 reject
 */
export async function writeJsonAtomic(path, value, fsDeps = {}) {
  const mkdirFn = typeof fsDeps.mkdir === 'function' ? fsDeps.mkdir : mkdir
  const writeFn = typeof fsDeps.writeFile === 'function' ? fsDeps.writeFile : writeFile
  const renameFn = typeof fsDeps.rename === 'function' ? fsDeps.rename : rename
  const unlinkFn = typeof fsDeps.unlink === 'function' ? fsDeps.unlink : unlink
  const tmp = path + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 10) + '.tmp'
  try {
    await mkdirFn(dirname(path), { recursive: true })
    await writeFn(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    await renameFn(tmp, path)
    return { ok: true }
  } catch (error) {
    try {
      await unlinkFn(tmp)
    } catch {
      /* tmp 不存在/删不掉都不影响主错误 */
    }
    return { ok: false, reason: '状态写盘失败：' + shortErrorCode(error) }
  }
}

/**
 * 只暴露错误码/名字，不把原始异常文本（可能带路径/凭据）带进响应。
 * @param {unknown} error
 * @returns {string}
 */
function shortErrorCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : ''
  if (code !== '') return code
  const name = error && typeof error.name === 'string' ? error.name : ''
  return name === '' ? 'unknown' : name
}
