/**
 * frp 承载：对端跑 frpc，把它本机的 DSH webserver 端口暴露成公网地址
 * （SakuraFrp / NATAPP 这类标准 frp 协议的 SaaS），本机**不跑任何进程**，
 * 只把 LocalFront 的后端目标指到那个公网 `host:port`。
 *
 * 与 iroh/ssh 的区别：
 *   - iroh/ssh 在本机拉起隧道进程、bind 一个动态本地后端端口；frp 没有本地进程、
 *     没有本地后端端口，后端就是公网地址（由对端 frpc 维护）。
 *   - 因此 start() 是「校验配置 + 置 active」的 no-op，stop() 只改状态，
 *     pid 恒为 null；`frontTarget` 让服务层把 LocalFront 指到公网目标
 *     （其它 transport 没有该成员，服务层回退到分配的后端端口）。
 *
 * 生命周期/探活语义与其他 transport 一致：服务层照旧探前端口 `/interconnect/link`
 * （101=通；401/403=承载通、鉴权失败不重启；连不上=断）。本类只负责如实报告
 * 「配置是否可用」，不假装隧道可达。
 *
 * 已知边界（不要把下面的说成已验证）：
 *   - 对端动态端口发现 / frpc 守护在 `frpc-host.ps1`（仿 iroh-host.ps1：
 *     探 DSH webserver 端口 101 → 更新 frpc 配置的 local_port → 守护 frpc）。脚本做了
 *     INI/TOML 配置改写与 -ConfigOnly 自检；真实 SakuraFrp 启动器实际经 stdin 喂配置
 *     （`--stdin_config`），与 `frpc-host.ps1` 的 `-c <file>` 路径未并行实测。见 docs/iroh-link.md。
 *   - `peer.frp.mode`：`tcp`（默认，原始字节流转发）/ `http`（LocalFront 用内嵌
 *     HTTP 反代，请求与 Upgrade 都把 Host 改写成公网目标）/ `https`（同上但走 TLS，
 *     SNI = remoteHost，证书严格校验；可选 `caFile` 在严格校验下额外信任指定 CA/自签证书）。
 *   - 实测（2026-12-18）：SakuraFrp 国内节点 TCP 隧道开「自动 HTTPS=自动」时，公网口由 frpc
 *     用自签证书（SAN=节点域名）终止 TLS 再明文回源；该场景须 `mode=https` + `caFile`。
 *     当时用临时 101 替身跑通 `frp_selfcheck` → UP；**真实 DSH 实例经该隧道尚未验证**
 *     type=http/https 的 SakuraFrp vhost 隧道同样未实测。
 *   - 不在 start() 里做网络 IO（不校验公网目标可达）：可达性是服务层三档探活的事，
 *     start() 失败语义只表示「配置坏了」；caFile 只读本地文件，不做网络 IO。
 */

import { EventEmitter } from 'node:events';
import fs from 'node:fs';

import { FRP_HOST_PATTERN, normalizeFrpTarget } from '../shared.js';

/** 只收域名/IPv4；带端口或路径的一律在 start() 里报可读错。 */
const HOST_RE = FRP_HOST_PATTERN;

export class FrpTransport extends EventEmitter {
  constructor({ peer, config, deps = {} }) {
    super();
    this.id = 'frp';
    this.peer = peer;
    this.config = config;
    this.deps = deps;
    this.target = normalizeFrpTarget(peer?.frp);
    this._active = false;
    this._lastError = null;
  }

  /** 服务层把 transport.localEndpoint 当「后端端点」展示：frp 的后端就是公网目标。 */
  get localEndpoint() {
    const { remoteHost, remotePort } = this.target;
    return remoteHost && remotePort
      ? `${remoteHost}:${remotePort}`
      : `127.0.0.1:${this.peer.localPort}`;
  }

  /** 服务层据此把 LocalFront 指到公网目标；其它 transport 没有这个成员。 */
  get frontTarget() {
    const { remoteHost, remotePort, mode, caFile } = this.target;
    if (!remoteHost || !remotePort) return null;
    const target = { host: remoteHost, port: remotePort, mode };
    if (caFile) target.caFile = caFile;
    return target;
  }

  get ticket() {
    return null;
  }

  isRunning() {
    return this._active;
  }

  _log(level, message) {
    try {
      this.deps.logger?.[level]?.(message);
    } catch {
      /* 日志坏了不能影响承载 */
    }
  }

  _fail(message) {
    this._lastError = message;
    return new Error(message);
  }

  async start() {
    const { remoteHost, remotePort, mode } = this.target;
    if (!remoteHost) {
      throw this._fail(
        'frp 承载需要 peer.frp.remoteHost（对端 frpc 暴露的公网域名或 IP，例如 xxx.sakurafrp.cc）',
      );
    }
    if (!HOST_RE.test(remoteHost)) {
      throw this._fail(
        `frp 承载的 peer.frp.remoteHost 不合法（只填域名/IP，端口写到 peer.frp.remotePort）`,
      );
    }
    if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw this._fail(`frp 承载需要 peer.frp.remotePort（1-65535 的整数，当前 ${remotePort}）`);
    }
    // caFile 只用于 https 模式；只读本地文件（不是网络 IO）。读不到时在 start() 报可读错，
    // 不让链路悄悄带着「必然握手失败」的配置跑起来。
    if (mode === 'https' && this.target.caFile) {
      try {
        const pem = fs.readFileSync(this.target.caFile);
        if (pem.length === 0) throw new Error('文件为空');
      } catch (err) {
        throw this._fail(
          `frp 承载的 peer.frp.caFile 不可用：${this.target.caFile}（${err?.message ?? err}）；` +
            'https 模式要填 SakuraFrp 对端生成的 <host>.crt（PEM），留空则只用系统根证书',
        );
      }
    }
    this._active = true;
    this._lastError = null;
    const modeText = mode === 'tcp'
      ? 'TCP 原始转发'
      : `${mode.toUpperCase()} 反代（前端口按 HTTP 解析，Host 改写成 ${remoteHost}）`;
    const caText = mode === 'https' && this.target.caFile ? ` + caFile=${this.target.caFile}` : '';
    this._log(
      'info',
      `[iroh-link] ${this.peer.name} frp 承载就绪：前端口 127.0.0.1:${this.peer.localPort} -> 公网 ${remoteHost}:${remotePort}（${modeText}${caText}；本机不起进程，对端 frpc 负责暴露）`,
    );
  }

  stop() {
    if (!this._active) return;
    this._active = false;
    // 没有子进程可等：服务层的 _waitStopped 靠 'exit' 事件判断停干净，这里补一个。
    this.emit('exit', { code: null, signal: 'SIGTERM' });
  }

  status() {
    return {
      id: this.id,
      pid: null,
      state: this._active ? 'running' : 'stopped',
      localEndpoint: this.localEndpoint,
      mode: this.target.mode,
      ticket: null,
      ticketSource: '',
      lastError: this._lastError,
    };
  }
}
