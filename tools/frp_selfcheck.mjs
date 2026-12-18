#!/usr/bin/env node
/**
 * tools/frp_selfcheck.mjs —— 对真实 SakuraFrp / frp 目标的自检脚本。
 *
 * 为什么需要：本仓库没有 SakuraFrp 账号/凭据，无法替用户实测真实隧道。
 * 这个脚本让用户在**自己的机器、自己的隧道**上跑一遍与面板相同的链路：
 *
 *   LocalFront(127.0.0.1:<临时端口>) --mode tcp|http|https--> 公网目标
 *     → 用 DSH token 探 GET /interconnect/link
 *     → 101 = 通（up）；401/403 = 入口、宿主或互联插件拒绝升级（degraded）；连不上/502 = 断（down）
 *
 * 用法：
 *   node tools/frp_selfcheck.mjs --host xxx.sakurafrp.cc --port 12345 --mode http
 *   node tools/frp_selfcheck.mjs --host localhost --port 12345 --mode tcp --cred-file <path>
 *   node tools/frp_selfcheck.mjs --host node.example.test --port 443 --mode https --ca node.crt --connect-ip 192.0.2.1
 *   node tools/frp_selfcheck.mjs --demo        # 本地回环自测（不连外网，不开真实隧道）
 *
 * 选项：--host / --port / --mode tcp|http|https / --token / --cred-file / --timeout ms / --json
 *       --ca <pem>         仅 mode=https：额外信任的 CA / 自签证书（SakuraFrp 自动 HTTPS 的 <host>.crt）；
 *                          仍做严格主机名校验，不是 insecure。
 *       --connect-ip <ip>  只改 TCP 连接地址（SNI / Host 仍是 --host）；给 Clash fake-ip 或直连节点 IP 用。
 * token 缺省从 `%USERPROFILE%\.dsh\.credentials.yaml`（或 $DSH_HOME）的
 * `DSH_INTERCONNECT_TOKEN:` 读取；绝不打印 token，也不进 --json 输出。
 *
 * 退出码：0 = up；2 = degraded（承载通但被拒）；3 = down/不可达；1 = 用法错误。
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { probeInterconnectLink, readInterconnectToken } from '../src/iroh-link/index.js';
import { LocalFront } from '../src/iroh-link/front.js';
import { FRP_MODES, FRP_HOST_PATTERN, makeStaticLookup, probeVerdict, upgradeResponseHint } from '../src/iroh-link/shared.js';

/** 探活结果 → 三档判定（纯函数，供单测）。 */
export function classifyProbe(result) {
  const probe = result && typeof result === 'object' ? result : {};
  const verdict = probeVerdict(probe);
  if (verdict === 'up') {
    return { verdict: 'up', exitCode: 0, reason: '101：隧道通且 token 被接受' };
  }
  if (probe.statusCode === 502) {
    return {
      verdict: 'down',
      exitCode: 3,
      reason: 'HTTP 502：公网入口不可达、TLS 证书校验失败（https 自签证书需 --ca）或对端不是 DSH webserver',
    };
  }
  if (verdict === 'degraded') {
    return { verdict: 'degraded', exitCode: 2, reason: upgradeResponseHint(probe.statusCode) };
  }
  return {
    verdict: 'down',
    exitCode: 3,
    reason: `探活失败：${probe.error || '连接失败/超时'}`,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function parseArgs(argv) {
  const options = {
    host: '',
    port: 0,
    mode: 'tcp',
    token: '',
    credFile: '',
    caFile: '',
    connectIp: '',
    timeoutMs: 6000,
    json: false,
    demo: false,
  };
  const args = Array.isArray(argv) ? argv.slice() : [];
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];
    const next = () => {
      i += 1;
      return i < args.length ? args[i] : '';
    };
    if (key === '--host') options.host = next();
    else if (key === '--port') options.port = Number(next());
    else if (key === '--mode') options.mode = String(next()).trim().toLowerCase();
    else if (key === '--token') options.token = next();
    else if (key === '--cred-file') options.credFile = next();
    else if (key === '--ca') options.caFile = next();
    else if (key === '--connect-ip') options.connectIp = String(next()).trim();
    else if (key === '--timeout') options.timeoutMs = Number(next());
    else if (key === '--json') options.json = true;
    else if (key === '--demo') options.demo = true;
    else if (key === '--help' || key === '-h') options.help = true;
  }
  return options;
}

function readTokenFromCredFile(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return readInterconnectToken(text) || '';
  } catch {
    return '';
  }
}

function defaultCredFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, '.credentials.yaml');
}

export async function checkTarget({ host, port, mode, token, timeoutMs = 6000, caFile = '', connectIp = '' }) {
  // 无凭据时仅检查真正的上游连接；连到本地前端口并不能证明隧道可达。
  if (mode === 'tcp' && !token) {
    const reachable = await new Promise((resolve) => {
      const socket = net.connect({ host, port, ...(connectIp ? { lookup: makeStaticLookup(connectIp) } : {}) });
      const finish = (ok) => { socket.destroy(); resolve(ok); };
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.setTimeout(timeoutMs, () => finish(false));
    });
    return reachable
      ? { verdict: 'degraded', exitCode: 2, reason: 'TCP 连接建立，但未提供 DSH token：无法确认是否 DSH webserver' }
      : { verdict: 'down', exitCode: 3, reason: 'TCP 公网目标不可达' };
  }
  const localPort = await freePort();
  const front = new LocalFront({
    localPort,
    ...(connectIp ? { lookup: makeStaticLookup(connectIp) } : {}),
  });
  await front.listen();
  try {
    front.setTarget({ host, port, mode, ...(caFile ? { caFile } : {}) });
    if (!token) {
      // 无 token：只能报「前端是否把请求送达公网入口」；不假装鉴权成功。
      const page = await new Promise((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: localPort, path: '/', timeout: timeoutMs }, (res) => {
          const status = res.statusCode ?? 0;
          res.resume();
          res.on('end', () => resolve({ statusCode: status }));
        });
        req.on('timeout', () => { req.destroy(); resolve({ statusCode: 0, error: 'timeout' }); });
        req.on('error', (error) => resolve({ statusCode: 0, error: error?.message ?? String(error) }));
        req.end();
      });
      if (page.statusCode === 502) {
        return { verdict: 'down', exitCode: 3, reason: 'HTTP 502：公网入口不可达或 TLS/域名不匹配' };
      }
      if (page.statusCode > 0) {
        return {
          verdict: 'degraded',
          exitCode: 2,
          reason: `公网入口可达（HTTP ${page.statusCode}），但未提供 DSH token：无法确认是否 DSH webserver`,
        };
      }
      return { verdict: 'down', exitCode: 3, reason: `公网入口不可达：${page.error || '连接失败/超时'}` };
    }
    const probe = await probeInterconnectLink({ port: localPort, token, timeoutMs });
    return { ...classifyProbe(probe), statusCode: probe.statusCode ?? 0 };
  } finally {
    front.close();
  }
}

async function runDemo() {
  // 本地回环：起一个模拟 frp HTTP 虚拟主机，用 LocalFront(mode=http) 走一遍。
  const token = 'demo-token-not-secret';
  const seen = [];
  const vhost = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host || '' });
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  vhost.on('upgrade', (req, socket) => {
    seen.push({ url: req.url, host: req.headers.host || '' });
    socket.on('error', () => {});
    if (req.url === '/interconnect/link' && req.headers.authorization === `Bearer ${token}`) {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    } else {
      socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
    }
  });
  await new Promise((resolve) => vhost.listen(0, '127.0.0.1', resolve));
  const vport = vhost.address().port;
  try {
    const good = await checkTarget({ host: '127.0.0.1', port: vport, mode: 'http', token, timeoutMs: 3000 });
    const bad = await checkTarget({ host: '127.0.0.1', port: vport, mode: 'http', token: 'wrong-token', timeoutMs: 3000 });
    const passed = good.verdict === 'up' && bad.verdict === 'degraded' && good.reason.includes('101');
    return {
      mode: 'demo',
      ok: passed,
      good,
      bad,
      upgradedHostRewritten: seen.some((entry) => entry.upgradeHost === `127.0.0.1:${vport}`) ||
        seen.every((entry) => entry.host === `127.0.0.1:${vport}`),
    };
  } finally {
    vhost.close();
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || (!options.demo && (!options.host || !options.port))) {
    console.log('用法: node tools/frp_selfcheck.mjs --host <公网域名/IP> --port <1-65535> [--mode tcp|http|https] [--token <token>] [--cred-file <path>] [--ca <pem>] [--connect-ip <ip>] [--timeout ms] [--json]');
    console.log('      --ca 仅 mode=https（严格校验 + 额外信任该 CA / 自签证书）；--connect-ip 只改 TCP 连接地址，SNI/Host 仍是 --host');
    console.log('      node tools/frp_selfcheck.mjs --demo');
    process.exit(options.help ? 0 : 1);
  }
  if (options.demo) {
    const result = await runDemo();
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 3);
  }
  if (!FRP_HOST_PATTERN.test(options.host)) {
    console.error('host 不合法：只填域名/IP（不含协议、端口、路径）');
    process.exit(1);
  }
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    console.error('port 必须是 1-65535 的整数');
    process.exit(1);
  }
  if (!FRP_MODES.includes(options.mode)) {
    console.error(`mode 只接受 ${FRP_MODES.join(' / ')}`);
    process.exit(1);
  }
  if (options.caFile && options.mode !== 'https') {
    console.error('--ca 只用于 mode=https（自签证书仅出现在 HTTPS 反代入口）');
    process.exit(1);
  }
  if (options.caFile && !fs.existsSync(options.caFile)) {
    console.error(`--ca 指向的证书文件不存在：${options.caFile}`);
    process.exit(1);
  }
  if (options.connectIp && net.isIP(options.connectIp) === 0) {
    console.error('--connect-ip 必须是 IPv4 或 IPv6 地址（不是域名）');
    process.exit(1);
  }
  const token = options.token || readTokenFromCredFile(options.credFile || defaultCredFile());
  const result = await checkTarget({
    host: options.host,
    port: options.port,
    mode: options.mode,
    token,
    caFile: options.caFile,
    connectIp: options.connectIp,
    timeoutMs: Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 6000,
  });
  const output = {
    target: `${options.host}:${options.port}`,
    mode: options.mode,
    tokenProvided: Boolean(token),
    ...(options.caFile ? { tlsCa: path.basename(options.caFile) } : {}),
    ...(options.connectIp ? { connectIp: options.connectIp } : {}),
    verdict: result.verdict,
    reason: result.reason,
  };
  if (options.json) console.log(JSON.stringify(output));
  else {
    console.log(`目标 ${output.target}（mode=${output.mode}，token=${output.tokenProvided ? '已提供' : '未提供'}）`);
    console.log(`判定 ${output.verdict.toUpperCase()}：${output.reason}`);
  }
  process.exit(result.exitCode);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  main().catch((error) => {
    console.error('frp_selfcheck 异常：' + ((error && error.message) || String(error)));
    process.exit(3);
  });
}
