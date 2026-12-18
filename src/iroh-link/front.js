/**
 * LocalFront —— 稳定前端口。
 *
 * 为什么需要它（实测踩出来的）：
 * dsh-interconnect 只认一个固定本地端口（如 127.0.0.1:13086）。如果隧道进程
 * 直接 bind 这个端口，一旦重启，Windows 上旧连接的 TIME_WAIT 会让新进程
 * bind 失败（WSAEADDRINUSE 10048），恢复要等 TIME_WAIT 过期（几十秒到两分钟）。
 * 那期间链路只能靠 fallback，体验很差。
 *
 * 做法：前端口由本进程长期持有（只 bind 一次），隧道 bind 一个**动态的后端口**
 * （13087、13088… 轮换）。隧道重启 = 换后端口 + `setTarget(newPort)`，前端口
 * 从不释放，所以永不吃 TIME_WAIT，恢复时间 ≈ 重启隧道本身（几秒）。
 *
 * frp 承载没有本地后端端口：`setTarget({ host, port, mode })` 直接转发到对端
 * frpc 暴露出来的公网目标（SakuraFrp 的 `xxx.sakurafrp.cc:<port>`），前端口语义不变。
 *
 * 三种目标模式（都在同一个绑定的 net.Server 上按连接切换，不重绑前端口）：
 *   - `tcp`（默认）：原始字节流 TCP 转发（iroh/ssh 后端、frp tcp 隧道）；
 *   - `http`：frp HTTP 反代隧道。把连接交给内嵌 http.Server 解析；普通请求用
 *     http.request 转发、Upgrade（WebSocket）按原始字节转发，两者都把 Host 改写成
 *     公网域名（frp 服务端按 Host 路由到对应 frpc 隧道）；
 *   - `https`：同上，但到公网目标走 TLS（SNI = 目标 host）；可选目标字段 `caFile`
 *     （PEM 路径）在严格校验下额外信任指定 CA / 自签证书（SakuraFrp 自动 HTTPS）。
 *     构造选项 `lookup` 可把连接地址固定到某个 IP，SNI 与 Host 不变。
 *
 * 代价：多一跳本机回环转发（微秒级），以及重启瞬间已有连接会断（DSH 自己重连）。
 */

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { connect as tlsConnect } from 'node:tls';

/**
 * 上游应看到的 Host 头：公网域名（frp HTTP 虚拟主机按它路由）；
 * 非标准端口时按 HTTP 规范带上 `:port`。
 */
function hostHeaderOf(target) {
  const { host, port, mode } = target;
  if ((mode === 'http' && port === 80) || (mode === 'https' && port === 443)) return host;
  return `${host}:${port}`;
}

/** 目标是否要求按 HTTP 语义处理（Host 改写 + 可选 TLS）；其余一律原始字节转发。 */
function isHttpTarget(target) {
  return Boolean(target && (target.mode === 'http' || target.mode === 'https'));
}

// HTTP and Upgrade must use the same address, certificate policy and SNI.
function upstreamOptions(target, lookup) {
  const options = { host: target.host, port: target.port };
  if (lookup) options.lookup = lookup;
  if (target.mode === 'https') {
    options.servername = target.host;
    options.rejectUnauthorized = true;
    if (target.ca) options.ca = target.ca;
  }
  return options;
}

export class LocalFront {
  constructor({ localPort, logger = null, lookup = null } = {}) {
    this.localPort = localPort;
    this.logger = logger;
    // 后端目标：{ host, port, mode, ca? }。默认本机回环（iroh/ssh 隧道），frp 时是公网 remote host:port。
    this.target = null;
    this.server = null;
    this.sockets = new Set();
    // 自签证书只能通过 caFile 显式信任，普通请求和 Upgrade 均严格校验。
    // 可选的自定义 DNS 解析（selfcheck 的 --connect-ip / Clash fake-ip 绕过）；不改 SNI 与 Host。
    this.lookup = typeof lookup === 'function' ? lookup : null;
    this._http = null;
  }

  get endpoint() {
    return `127.0.0.1:${this.localPort}`;
  }

  _log(level, message) {
    try {
      this.logger?.[level]?.(message);
    } catch {
      /* ignore */
    }
  }

  /** 惰性创建内嵌 http.Server：只处理交给它的 socket，不自己 listen。 */
  _ensureHttpServer() {
    if (this._http) return this._http;
    const server = http.createServer((req, res) => this._forwardHttpRequest(req, res));
    server.on('upgrade', (req, socket, head) => this._forwardHttpUpgrade(req, socket, head));
    server.on('clientError', (_error, socket) => {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    });
    this._http = server;
    return server;
  }

  listen() {
    if (this.server) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this._handle(socket));
      const onListenError = (err) => {
        server.close();
        reject(new Error(`前端口 127.0.0.1:${this.localPort} 监听失败：${err?.message ?? err}`));
      };
      server.once('error', onListenError);
      server.listen(this.localPort, '127.0.0.1', () => {
        server.off('error', onListenError);
        server.on('error', (err) => this._log('warn', `[iroh-link] 前端口错误：${err?.message ?? err}`));
        this.server = server;
        resolve();
      });
    });
  }

  /**
   * 切换后端目标；传 null 表示暂停转发（重启隧道期间新连接直接断，让 DSH 自己重连）。
   * - 数字：本机回环 `127.0.0.1:<port>`（iroh/ssh 隧道 bind 的后端端口）；
   * - `{ host, port, mode? }`：远程目标（frp：对端 frpc 暴露出来的公网 host:port；
   *   mode 缺省 `tcp`，`http`/`https` 走 HTTP 反代语义）。
   */
  setTarget(target) {
    if (target && typeof target === 'object') {
      const port = Number(target.port);
      const host = typeof target.host === 'string' ? target.host.trim() : '';
      const mode = target.mode === 'http' || target.mode === 'https' ? target.mode : 'tcp';
      if (!Number.isInteger(port) || port <= 0 || port > 65535 || !host) {
        this.target = null;
        return;
      }
      const next = { host, port, mode };
      const caFile = typeof target.caFile === 'string' ? target.caFile.trim() : '';
      if (mode === 'https' && caFile) {
        next.caFile = caFile;
        try {
          const pem = fs.readFileSync(caFile);
          if (pem.length > 0) next.ca = pem;
          else next.caError = `CA 文件为空：${caFile}`;
        } catch (err) {
          next.caError = `CA 文件读取失败：${caFile}（${err?.message ?? err}）`;
        }
      }
      this.target = next;
      return;
    }
    this.target = Number.isInteger(target) && target > 0
      ? { host: '127.0.0.1', port: target, mode: 'tcp' }
      : null;
  }

  _handle(downstream) {
    this.sockets.add(downstream);
    downstream.once('close', () => this.sockets.delete(downstream));
    downstream.on('error', () => {
      /* 连接被重置是常态，交给 close */
    });
    const target = this.target;
    if (!target) {
      downstream.destroy();
      return;
    }
    if (isHttpTarget(target)) {
      // 交给内嵌 http.Server 解析请求：Host 改写 / Upgrade / TLS 都在下面按目标处理。
      this._ensureHttpServer().emit('connection', downstream);
      return;
    }
    const connectOpts = { host: target.host, port: target.port };
    if (this.lookup) connectOpts.lookup = this.lookup;
    const upstream = net.connect(connectOpts);
    this.sockets.add(upstream);
    const closeBoth = () => {
      downstream.destroy();
      upstream.destroy();
    };
    upstream.once('close', () => {
      this.sockets.delete(upstream);
      downstream.destroy();
    });
    upstream.on('error', closeBoth);
    downstream.on('close', () => {
      upstream.destroy();
    });
    upstream.once('connect', () => {
      downstream.pipe(upstream);
      upstream.pipe(downstream);
      downstream.resume();
    });
  }

  /** 普通 HTTP 请求（非 Upgrade）：改写 Host 后转发到 frp HTTP(S) 入口。 */
  _forwardHttpRequest(req, res) {
    const target = this.target;
    if (!isHttpTarget(target)) {
      req.socket.destroy();
      return;
    }
    if (target.mode === 'https' && target.caError) {
      this._log('warn', `[iroh-link] frp HTTPS 证书配置错误：${target.caError}`);
      try {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      } catch {
        /* ignore */
      }
      res.end(`frp 上游证书配置错误：${target.caError}`);
      return;
    }
    let upstream;
    try {
      const client = target.mode === 'https' ? https : http;
      upstream = client.request({
        ...upstreamOptions(target, this.lookup),
        method: req.method, path: req.url, agent: false,
        headers: { ...req.headers, host: hostHeaderOf(target) },
      });
    } catch (err) {
      this._log('warn', `[iroh-link] frp HTTP 转发失败：${err?.message ?? err}`);
      try {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      } catch {
        /* ignore */
      }
      res.end('frp 上游不可达');
      return;
    }
    upstream.on('response', (upstreamRes) => {
      try {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.statusMessage, upstreamRes.headers);
      } catch {
        upstreamRes.destroy();
        res.destroy();
        return;
      }
      upstreamRes.on('error', () => res.destroy());
      upstreamRes.pipe(res);
    });
    upstream.on('error', (err) => {
      const detail = err?.code || err?.message || '';
      if (detail) this._log('warn', `[iroh-link] frp 上游错误：${detail}`);
      if (!res.headersSent) {
        try {
          res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        } catch {
          /* ignore */
        }
        res.end(detail ? `frp 上游不可达（${detail}）` : 'frp 上游不可达');
      } else {
        res.destroy();
      }
    });
    req.on('aborted', () => upstream.destroy());
    req.on('error', () => upstream.destroy());
    req.pipe(upstream);
  }

  /**
   * WebSocket / Upgrade：手工重写请求头（Host 换成公网域名）后按字节流转发。
   * dsh-interconnect 的 `/interconnect/link` 走的就是这条路径。
   */
  _forwardHttpUpgrade(req, socket, head) {
    const target = this.target;
    if (!isHttpTarget(target)) {
      socket.destroy();
      return;
    }
    const isTls = target.mode === 'https';
    if (isTls && target.caError) {
      this._log('warn', `[iroh-link] frp HTTPS 证书配置错误：${target.caError}`);
      try {
        socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      } catch {
        socket.destroy();
      }
      return;
    }
    let upstream;
    try {
      const options = upstreamOptions(target, this.lookup);
      upstream = isTls ? tlsConnect(options) : net.connect(options);
    } catch {
      socket.destroy();
      return;
    }
    this.sockets.add(upstream);
    let closed = false;
    let connected = false;
    let failed = false;
    const closeBoth = () => {
      if (closed) return;
      closed = true;
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
      try {
        upstream.destroy();
      } catch {
        /* ignore */
      }
    };
    upstream.once('close', () => {
      this.sockets.delete(upstream);
      // 连上上游之前就失败时，error 分支已经回了 502 并 end(socket)，这里不要再掐掉响应。
      if (!connected && failed) return;
      socket.destroy();
    });
    upstream.on('error', (err) => {
      if (closed) return;
      if (!connected) {
        failed = true;
        const detail = err?.code || err?.message || '';
        if (detail) this._log('warn', `[iroh-link] frp 上游（Upgrade）错误：${detail}`);
        try {
          upstream.destroy();
        } catch {
          /* ignore */
        }
        try {
          socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        } catch {
          socket.destroy();
        }
        return;
      }
      closeBoth();
    });
    socket.on('error', closeBoth);
    socket.on('close', () => upstream.destroy());

    const hostHeader = hostHeaderOf(target);
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    let hasHost = false;
    for (let index = 0; index < req.rawHeaders.length; index += 2) {
      const key = req.rawHeaders[index];
      const value = req.rawHeaders[index + 1];
      if (String(key).toLowerCase() === 'host') {
        hasHost = true;
        lines.push(`Host: ${hostHeader}`);
      } else {
        lines.push(`${key}: ${value}`);
      }
    }
    if (!hasHost) lines.push(`Host: ${hostHeader}`);
    lines.push('', '');

    const begin = () => {
      if (closed) return;
      connected = true;
      upstream.write(lines.join('\r\n'));
      if (head && head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.resume();
    };
    if (isTls) upstream.once('secureConnect', begin);
    else upstream.once('connect', begin);
  }

  close() {
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        /* ignore */
      }
    }
    this.sockets.clear();
    const server = this.server;
    this.server = null;
    this.target = null;
    if (server) {
      try {
        server.close();
      } catch {
        /* ignore */
      }
    }
  }
}
