/**
 * iroh-link —— dsh-interconnect 的「承载层」（carrier），可插拔。
 *
 * dsh-interconnect 的协议层完全不动：它只认 `http://127.0.0.1:<localPort>` 能
 * 完成 WebSocket 升级（HTTP 101）+ token 校验。本模块负责把那个本地端口接到
 * 对端的 DSH webserver 上，**用哪种隧道是可换的**：
 *
 *   - `iroh`：n0-computer/dumbpipe 的 TCP-over-iroh（本机拉起进程）。
 *   - `ssh`（回退）：`ssh -N -L 127.0.0.1:<port>:<host>:<remotePort>`（本机拉起进程）。
 *   - `frp`：配置型承载，本机不起进程——对端 frpc 把 DSH webserver 暴露成公网
 *     `host:port`，LocalFront 直接转发过去（见 transports/frp.js）。
 *
 * transport 的最小接口（实现见 `transports/*.js`）：
 *
 *   class Transport {
 *     id: 'iroh' | 'ssh' | 'frp'
 *     localEndpoint: string          // 后端端点：iroh/ssh 是本地端口，frp 是公网 host:port
 *     ticket: string | null          // 需要带外交换的握手信息（iroh 有，ssh/frp 没有）
 *     async start(): Promise<void>   // 拉起承载进程；失败抛错（frp 为纯配置校验）
 *     stop(): void
 *     status(): { id, pid, state, localEndpoint, ticket, ticketSource, lastError }
 *     frontTarget?: { host, port, mode?, caFile? }   // 可选：后端在远端（frp）时前端口直接转发过去
 *     // 子进程异常退出时 emit('exit', { code, signal })
 *   }
 *
 * 服务层管的是与隧道无关的东西：周期探活（/interconnect/link 的 101）、退避重启、
 * 主承载连续失败后切 fallback、状态快照。换一种隧道只需要新增一个 Transport？
 *
 * 四条硬约束（PoC 实测，别当理论）：
 * 1. 本地端口必须与 dsh-interconnect peers 配置里的端口一致，否则换承载要改
 *    profile（本模块的设计前提是「端口不变、只换后面那条隧道」）。
 * 2. 探活 101 才算通；401/403 可能由宿主或互联插件拒绝，**不能重启隧道**。
 * 3. iroh 必须用完整 ticket（含直连地址/relay）；id-only ticket 依赖地址发现，
 *    实测现网连不上。ticket 走带外通道（命令/文件/静态），数据面不走 SSH。
 * 4. 对端 DSH webserver 端口每次重启都变，由对端 `iroh-host.ps1` 发现端口并
 *    重写 ticket 文件；本机重启承载时重取 ticket。
 *
 * 1.2.0：可选的「网络连接路线偏好」（`<root>/route-prefs.json`）
 * 经构造参数 `readPrefs` 注入。偏好只影响**候选顺序**（`buildModeChain`）：偏好路线
 * 不可用（没有实现 / 缺配置 / 启动失败）时自动回退到配置候选，并把原因写进
 * `status().peers[].routeReason` 交给 `GET api/butler/route` —— 绝不因为一个偏好把设备断掉。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';

import {
  DEFAULT_FAILURES_BEFORE_RESTART,
  DEFAULT_MAX_RESTARTS_BEFORE_FALLBACK,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_RESTART_BASE_MS,
  DEFAULT_RESTART_MAX_MS,
  DEFAULT_TICKET_COMMAND_TIMEOUT_MS,
  TRANSPORT_IDS,
  allocateFreePort,
  defaultBinaryPath,
  defaultCredFile,
  defaultIdentityFile,
  extractTicket,
  maskSecretLines,
  normalizeFrpTarget,
  normalizeIrohLinkConfig,
  probeInterconnectLink,
  probeVerdict,
  readInterconnectToken,
  runTicketCommand,
  upgradeResponseHint,
} from './shared.js';
// 1.2.0：网络路线偏好（`<root>/route-prefs.json`）。
// 承载层只消费「有效偏好 + 候选顺序」这两个纯函数；偏好文件 I/O 在 route-prefs.js，
// 由装配层注入 `readPrefs` —— 本模块不直接依赖 DSH_HOME，单测可以注入内存偏好。
import {
  ROUTE_DEFAULT_MODE,
  buildModeChain,
  effectiveRouteMode,
  normalizeRoutePrefs,
} from '../route-prefs.js';
import { normalizeFrpTargetMap } from '../frp-targets.js';
import { LocalFront } from './front.js';
import { FrpTransport } from './transports/frp.js';
import { IrohTransport } from './transports/iroh.js';
import { SshTransport } from './transports/ssh.js';

/**
 * 可插拔点：加一种隧道 = 往这里加一行 + 写一个 Transport 子类。
 * key 是配置里 `transport` 的合法取值（TRANSPORT_IDS 同步维护）。
 */
export const TRANSPORTS = Object.freeze({
  iroh: IrohTransport,
  ssh: SshTransport,
  frp: FrpTransport,
});

export {
  DEFAULT_FAILURES_BEFORE_RESTART,
  DEFAULT_MAX_RESTARTS_BEFORE_FALLBACK,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  DEFAULT_RESTART_BASE_MS,
  DEFAULT_RESTART_MAX_MS,
  DEFAULT_TICKET_COMMAND_TIMEOUT_MS,
  TRANSPORT_IDS,
  allocateFreePort,
  defaultBinaryPath,
  defaultCredFile,
  defaultIdentityFile,
  extractTicket,
  maskSecretLines,
  normalizeIrohLinkConfig,
  probeInterconnectLink,
  readInterconnectToken,
  runTicketCommand,
};
/**
 * 承载服务：每个 peer 一条本地端口，负责选 transport、探活、退避重启、
 * 主承载挂了切 fallback。隧道细节全在 transports/*.js 里。
 */
export class IrohLinkService {
  constructor({
    config,
    logger = null,
    transports = TRANSPORTS,
    spawnFn = nodeSpawn,
    probeFn = probeInterconnectLink,
    fsImpl = fs,
    runCommandFn = runTicketCommand,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    now = Date.now,
    createFront = (opts) => new LocalFront(opts),
    allocatePortFn = allocateFreePort,
    routePrefs = null,
    readPrefs = null,
    readFrpTargets = null,
  } = {}) {
    this.config = config?.peers ? config : normalizeIrohLinkConfig(config);
    this.logger = logger;
    this.transports = transports;
    this.createFront = createFront;
    this.allocatePortFn = allocatePortFn;
    this.deps = { spawnFn, fsImpl, runCommandFn, now, logger };
    this.probeFn = probeFn;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
    this.setIntervalFn = setIntervalFn;
    this.clearIntervalFn = clearIntervalFn;
    this.now = now;
    this._started = false;
    this._timer = null;
    this._token = null;
    // 路线偏好：初始值来自构造参数；每次激活前经 `readPrefs` 重取一次（POST 改偏好后
    // 下一次激活/重连即生效，不用重启 DSH）。
    this._prefs = normalizeRoutePrefs(routePrefs);
    this._readPrefs = typeof readPrefs === 'function' ? readPrefs : null;
    // frp 公网目标覆盖（设置页写 `frp-targets.json`）：每次激活前经 `readFrpTargets`
    // 重取；覆盖优先于 `cordis.patch.yml` 的 peer.frp，保存后按新目标重连。
    this._readFrpTargets = typeof readFrpTargets === 'function' ? readFrpTargets : null;
    this._frpTargets = {};
    this._baseFrp = {};
    for (const peer of Object.values(this.config.peers ?? {})) {
      this._baseFrp[peer.name] = normalizeFrpTarget(peer.frp);
    }
    /** @type {Record<string, import('./front.js').LocalFront>} */
    this._fronts = {};
    this._usedPorts = new Set();
    /** @type {Record<string, any>} */
    this._states = {};
    for (const peer of Object.values(this.config.peers ?? {})) {
      this._states[peer.name] = {
        transport: null,
        transportId: peer.transport,
        usingFallback: false,
        pid: null,
        state: 'stopped',
        ticket: '',
        restarts: 0,
        backoffStep: 0,
        failures: 0,
        lastError: null,
        lastExit: null,
        lastProbeAt: null,
        // 1.2.0：路线偏好相关状态（GET api/butler/route 直接读这里，不另存一份）。
        preferredMode: ROUTE_DEFAULT_MODE,
        modeChain: [],
        routeReason: null,
        lastLatencyMs: null,
        manualMode: null,
        frpAppliedKey: null,
        retryTimer: null,
        bootTimer: null,
        frontRetryTimer: null,
      };
    }
  }

  _log(level, message) {
    try {
      this.logger?.[level]?.(`[iroh-link] ${message}`);
    } catch {
      /* 日志坏了不能影响承载 */
    }
  }

  _tokenValue() {
    if (this._token) return this._token;
    try {
      this._token = readInterconnectToken(this.deps.fsImpl.readFileSync(this.config.credFile, 'utf8'));
    } catch {
      this._token = null;
    }
    return this._token;
  }

  _clearTimer(st, name) {
    const handle = st[name];
    if (handle === null || handle === undefined) return;
    try {
      this.clearTimeoutFn(handle);
    } catch {
      /* ignore */
    }
    st[name] = null;
  }

  _transportDeps() {
    return { ...this.deps };
  }

  /** 重取路线偏好（注入的 reader；失败保留上一份，绝不因为偏好文件读坏就断链路）。 */
  async _refreshRoutePrefs() {
    if (typeof this._readPrefs !== 'function') return;
    try {
      this._prefs = normalizeRoutePrefs(await this._readPrefs());
    } catch {
      /* 读偏好失败 → 沿用上一份；承载优先 */
    }
  }

  /**
   * 重取 frp 公网目标覆盖并套到每个 peer 上（覆盖优先于配置）。
   * 读失败时按「无覆盖」处理（回落到 cordis.patch.yml 的配置），不因为覆盖文件坏掉断链路。
   */
  async _refreshFrpTargets() {
    if (typeof this._readFrpTargets !== 'function') return;
    let raw = null;
    try {
      raw = await this._readFrpTargets();
    } catch {
      raw = null;
    }
    this._frpTargets = normalizeFrpTargetMap(raw);
    for (const peer of Object.values(this.config.peers ?? {})) {
      const override = this._frpTargets[peer.name];
      const base = this._baseFrp[peer.name] ?? normalizeFrpTarget(peer.frp);
      // 覆盖按字段合并：设置页只写 remoteHost/remotePort/mode，配置里的 caFile 不因覆盖丢失。
      peer.frp = override ? { ...base, ...override } : { ...base };
    }
  }

  /**
   * 某个 mode 在这个 peer 上「能不能试」。
   *
   * 这里只做**配置层面**的可行性判断（没有实现 / 缺关键配置 → 直接跳过并给原因）；
   * 真正能不能连上交给 transport.start() 抛错，由 `_activate` 继续往后回退。
   */
  _modeUsability(peer, mode) {
    if (typeof this.transports?.[mode] !== 'function') return { ok: false, reason: '本机没有该承载实现' };
    if (mode === 'ssh' && !(Array.isArray(peer.sshCommand) && peer.sshCommand.length > 0)) {
      return { ok: false, reason: '没有配置 sshCommand' };
    }
    if (mode === 'frp' && !(peer.frp && peer.frp.remoteHost && peer.frp.remotePort)) {
      return { ok: false, reason: '没有配置 frp 目标（remoteHost/remotePort）' };
    }
    if (mode === 'iroh' && !(peer.ticket || peer.ticketFile || (Array.isArray(peer.ticketCommand) && peer.ticketCommand.length > 0))) {
      return { ok: false, reason: '没有配置 ticket（ticket/ticketFile/ticketCommand）' };
    }
    return { ok: true };
  }

  /** 该 peer 当前可选的承载实现（供 GET api/butler/route 展示）。 */
  availableModesOf(peer) {
    return TRANSPORT_IDS.filter((mode) => this._modeUsability(peer, mode).ok);
  }

  /**
   * 计算一个 peer 的候选路线顺序。
   *
   * 优先级：运维手动切换（switchTransport）> 设备偏好 > 全局默认偏好 > auto。
   * 返回 `{preferred, chain, skipped}`；`chain` 一定包含配置候选，偏好只影响顺序。
   */
  _routePlan(peer, st = this._states[peer.name]) {
    const base = [peer.transport, peer.fallbackTransport]
      .filter((mode) => typeof mode === 'string' && TRANSPORT_IDS.includes(mode));
    const manual = st && typeof st.manualMode === 'string' && TRANSPORT_IDS.includes(st.manualMode)
      ? st.manualMode
      : null;
    const preferred = manual ?? effectiveRouteMode(this._prefs, peer.name).mode;
    return buildModeChain({
      preferred,
      baseModes: base,
      usability: (mode) => this._modeUsability(peer, mode),
    });
  }

  /** 前端口：每个 peer 一个，整个服务生命周期只 bind 一次（躲开 TIME_WAIT）。 */
  async _ensureFront(peer) {
    const existing = this._fronts[peer.name];
    if (existing) return existing;
    const front = this.createFront({ localPort: peer.localPort, logger: this.logger ?? null });
    await front.listen();
    this._fronts[peer.name] = front;
    return front;
  }

  _frontOf(peer) {
    return this._fronts[peer.name] ?? null;
  }

  /**
   * 前端口占不到（常见：旧的 ssh -L 还占着 13086）时定期重试——
   * 不能因为启动瞬间端口被占就把这个 peer 永久废掉。
   */
  _scheduleFrontRetry(peer) {
    const st = this._states[peer.name];
    if (!this._started || st.frontRetryTimer) return;
    st.frontRetryTimer = this.setTimeoutFn(async () => {
      st.frontRetryTimer = null;
      if (!this._started || this._fronts[peer.name]) return;
      try {
        await this._ensureFront(peer);
        const front = this._fronts[peer.name];
        this._log('info', `${peer.name} 前端口已就绪：${front?.endpoint}`);
        await this._activate(peer, st);
      } catch (err) {
        st.state = 'down';
        st.lastError = `前端口: ${err?.message ?? err}`;
        this._log('warn', `${peer.name} 前端口仍不可用：${st.lastError}`);
        this._scheduleFrontRetry(peer);
      }
    }, this.config.probeIntervalMs);
    st.frontRetryTimer?.unref?.();
  }

  /**
   * 停掉旧 transport 并等它真的退出再起新的。
   * 不等的话两个进程会抢同一个后端端口（实测会打出 WSAEADDRINUSE 10048）。
   */
  async _waitStopped(transport, timeoutMs = 2_000) {
    if (!transport) return;
    if (typeof transport.isRunning === 'function' && !transport.isRunning()) return;
    await new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer !== null) this.clearTimeoutFn(timer);
        resolve();
      };
      timer = this.setTimeoutFn(finish, timeoutMs);
      timer?.unref?.();
      transport.once?.('exit', finish);
      try {
        transport.stop();
      } catch {
        /* ignore */
      }
    });
  }

  /** 后端端口每次重启都换，避免和上个进程的 TIME_WAIT 撞车。 */
  async _allocateBackendPort() {
    const port = await this.allocatePortFn(this._usedPorts);
    this._usedPorts.add(port);
    return port;
  }

  _createTransport(peer, transportId) {
    const Ctor = this.transports?.[transportId];
    if (typeof Ctor !== 'function') throw new Error(`未知 transport：${transportId}`);
    const transport = new Ctor({ peer, config: this.config, deps: this._transportDeps() });
    transport.on?.('exit', (info) => this._onTransportExit(peer, transport, info));
    return transport;
  }

  _onTransportExit(peer, transport, info) {
    const st = this._states[peer.name];
    if (!st || st.transport !== transport) return;
    st.transport = null;
    st.pid = null;
    st.lastExit = { code: info?.code ?? null, signal: info?.signal ?? null, at: this.now() };
    this._frontOf(peer)?.setTarget(null);
    if (!this._started) return;
    this._scheduleRestart(peer, st, `承载进程退出 code=${st.lastExit.code}`);
  }

  _scheduleRestart(peer, st, reason) {
    if (!this._started || st.retryTimer !== null) return;
    // 1.2.0：连续失败达到阈值 → 沿候选路线（偏好已参与排序）往下退一格；
    // 已经是最后一格就继续按退避重试它，不越界、也不会因为一个偏好把设备断掉。
    const plan = this._routePlan(peer, st);
    const currentIndex = plan.chain.indexOf(st.transportId);
    const nextIndex = currentIndex >= 0 && currentIndex + 1 < plan.chain.length ? currentIndex + 1 : -1;
    if (nextIndex !== -1 && st.restarts >= this.config.maxRestartsBeforeFallback) {
      const nextMode = plan.chain[nextIndex];
      this._log('warn', `${peer.name} ${st.transportId} 连续失败 ${st.restarts} 次，按路线回退到 ${nextMode}`);
      this._activate(peer, st, {
        modeIndex: nextIndex,
        notes: [`${st.transportId} 连续 ${st.restarts} 次失败`],
      }).catch((err) => {
        st.state = 'down';
        st.lastError = `${nextMode}: ${err?.message ?? err}`;
        this._log('warn', `${peer.name} 回退到 ${nextMode} 失败：${st.lastError}`);
        this._scheduleRestart(peer, st, st.lastError);
      });
      return;
    }
    const step = Math.min(st.backoffStep, 10);
    const delay = Math.min(this.config.restartMaxMs, this.config.restartBaseMs * 2 ** step);
    st.backoffStep += 1;
    st.restarts += 1;
    st.state = 'restarting';
    st.lastError = reason;
    st.retryTimer = this.setTimeoutFn(() => {
      st.retryTimer = null;
      this._activate(peer, st, { modeIndex: Math.max(0, currentIndex) }).catch((err) => {
        st.state = 'down';
        st.lastError = `${st.transportId}: ${err?.message ?? err}`;
        this._scheduleRestart(peer, st, st.lastError);
      });
    }, delay);
    st.retryTimer?.unref?.();
    this._log('warn', `${peer.name} 承载重启，${delay}ms 后重试（${reason}）`);
  }

  /**
   * 按候选路线启动某个 peer 的承载。
   *
   * `modeIndex` 是 `_routePlan().chain` 的下标：0 = 首选（偏好或配置主承载），
   * 后面依次是回退路线。某一格启动失败就自动试下一格，并把「为什么不是首选」
   * 累积进 `st.routeReason` 交给 GET api/butler/route；全部失败才抛错。
   *
   * @param {object} peer
   * @param {object} st
   * @param {{modeIndex?:number, notes?:string[]}} [options]
   */
  async _activate(peer, st, { modeIndex = 0, notes = [] } = {}) {
    if (!this._started) return;
    this._clearTimer(st, 'retryTimer');
    this._clearTimer(st, 'bootTimer');
    await this._refreshRoutePrefs();
    await this._refreshFrpTargets();
    const plan = this._routePlan(peer, st);
    st.preferredMode = plan.preferred;
    st.modeChain = [...plan.chain];
    st.frpAppliedKey = JSON.stringify(peer.frp ?? null);
    // 偏好被跳过（没有实现/缺配置）的原因只在第一层拼一次，递归不重复。
    const skipNotes = modeIndex === 0 ? plan.skipped.map((item) => `${item.mode} 不可用：${item.reason}`) : [];
    const transportId = plan.chain[modeIndex];
    if (!transportId) throw new Error('没有可用的 transport');
    const front = this._frontOf(peer);
    const previous = st.transport;
    st.transport = null;
    st.pid = null;
    front?.setTarget(null); // 重启期间新连接直接断，让 DSH 自己重连
    await this._waitStopped(previous);
    st.transportId = transportId;
    st.state = 'starting';
    peer.listenPort = await this._allocateBackendPort();
    const transport = this._createTransport(peer, transportId);
    st.transport = transport;
    try {
      await transport.start();
    } catch (err) {
      st.transport = null;
      st.lastError = `${transportId}: ${err?.message ?? err}`;
      const note = `${transportId} 启动失败：${err?.message ?? err}`;
      if (modeIndex + 1 < plan.chain.length) {
        const nextMode = plan.chain[modeIndex + 1];
        st.state = 'restarting';
        st.routeReason = [...skipNotes, ...notes, note].join('；');
        this._log('warn', `${peer.name} ${note}，按路线回退到 ${nextMode}`);
        await this._activate(peer, st, {
          modeIndex: modeIndex + 1,
          notes: [...skipNotes, ...notes, note],
        });
        return;
      }
      st.state = 'unsupported';
      this._log('warn', `${peer.name} ${st.lastError}`);
      throw err;
    }
    st.usingFallback = modeIndex > 0;
    const drawbacks = [...skipNotes, ...notes];
    st.routeReason = drawbacks.length > 0 ? drawbacks.join('；') : null;
    const status = transport.status?.() ?? {};
    st.pid = status.pid ?? null;
    st.ticket = status.ticket ?? '';
    st.failures = 0; // 新承载从零开始记失败次数
    // 后端在远端时（frp）没有本地后端端口：前端口直接指到 transport 给的目标。
    front?.setTarget(transport.frontTarget ?? peer.listenPort);
    this._log(
      'info',
      `${peer.name} 承载启动：${transportId}${modeIndex > 0 ? '（回退）' : ''} 前端口 ${front?.endpoint ?? `<未监听>`} -> 后端 ${transport.localEndpoint} pid=${st.pid}`,
    );
    st.bootTimer = this.setTimeoutFn(() => {
      st.bootTimer = null;
      void this._tickPeer(peer);
    }, 800);
    st.bootTimer?.unref?.();
  }

  async _tickPeer(peer) {
    const st = this._states[peer.name];
    if (!st || !this._started) return;
    if (!st.transport) return;
    const token = this._tokenValue();
    if (!token) {
      st.state = 'degraded';
      st.lastError = '没有 interconnect token（credentials.yaml）';
      return;
    }
    const active = st.transport;
    const probeStartedAt = this.now();
    const probe = await this.probeFn({
      port: peer.localPort,
      token,
      timeoutMs: this.config.probeTimeoutMs,
    });
    // 热应用或停止后，旧承载尚未返回的探活不能改变新承载的状态。
    if (!this._started || st.transport !== active) return;
    const verdict = probeVerdict(probe);
    st.lastProbeAt = this.now();
    // 只有探活成功才有「延迟」可言：失败时如实为 null，不估算。
    st.lastLatencyMs = verdict === 'up' ? Math.max(0, st.lastProbeAt - probeStartedAt) : null;
    if (verdict === 'up') {
      if (st.state !== 'up') {
        this._log('info', `${peer.name} 承载健康（101，${st.transportId}）`);
      }
      st.state = 'up';
      st.failures = 0;
      st.backoffStep = 0;
      st.restarts = 0;
      st.lastError = null;
      return;
    }
    if (verdict === 'degraded') {
      st.failures = 0;
      st.state = 'degraded';
      st.lastError = upgradeResponseHint(probe.statusCode);
      this._log('warn', `${peer.name} ${st.lastError}`);
      return;
    }
    st.failures += 1;
    st.state = 'down';
    const reason = probe.statusCode === 502 ? 'HTTP 502' : (probe.error ?? 'unknown');
    st.lastError = `探活失败：${reason}（${st.failures}/${this.config.failuresBeforeRestart}）`;
    if (st.failures >= this.config.failuresBeforeRestart) {
      const transport = st.transport;
      st.transport = null;
      st.pid = null;
      this._frontOf(peer)?.setTarget(null);
      await this._waitStopped(transport);
      this._scheduleRestart(peer, st, st.lastError);
    }
  }

  /** 起服务：每个 peer 先占住前端口，再起承载，并开始周期探活。 */
  async start() {
    if (this._started) return;
    this._started = true;
    await this._refreshFrpTargets();
    this._log(
      'info',
      `承载服务启动（transport=${this.config.transport}，fallback=${this.config.fallbackTransport || 'none'}）`,
    );
    const peers = Object.values(this.config.peers ?? {});
    for (const peer of peers) {
      try {
        await this._ensureFront(peer);
      } catch (err) {
        const st = this._states[peer.name];
        st.state = 'down';
        st.lastError = `前端口: ${err?.message ?? err}`;
        this._log('warn', `${peer.name} 前端口监听失败，稍后重试：${st.lastError}`);
        this._scheduleFrontRetry(peer);
      }
    }
    const initial = peers
      .filter((peer) => this._fronts[peer.name])
      .map((peer) =>
        this._activate(peer, this._states[peer.name]).catch((err) => {
          this._log('warn', `${peer.name} 初始启动失败：${err?.message ?? err}`);
        }),
      );
    this._timer = this.setIntervalFn(() => {
      for (const peer of peers) {
        void this._tickPeer(peer).catch((err) => this._log('warn', `${peer.name} 探活异常：${err?.message ?? err}`));
      }
    }, this.config.probeIntervalMs);
    this._timer?.unref?.();
    await Promise.all(initial);
  }

  /** 手动触发一次探活/重启判定（测试与运维用）。 */
  async tick(name) {
    const peer = this.config.peers?.[name];
    if (!peer) return false;
    await this._tickPeer(peer);
    return true;
  }

  /** 手动切 transport（运维用）：'iroh' | 'ssh' | 'frp'。 */
  async switchTransport(name, transportId) {
    const peer = this.config.peers?.[name];
    if (!peer) throw new Error(`未知 peer：${name}`);
    if (!TRANSPORT_IDS.includes(transportId)) throw new Error(`未知 transport：${transportId}`);
    const st = this._states[name];
    peer.transport = transportId;
    // 手动切换作为最高优先级的临时覆盖；POST 偏好会清掉它，让保存的偏好接管。
    if (st) st.manualMode = transportId;
    await this._activate(peer, st, { modeIndex: 0 });
  }

  /**
   * 保存偏好后调用（`POST api/butler/route` → 装配层）：让受影响的 peer 立刻按新
   * 偏好重连。已在首选路线上的不折腾；偏好不可用由 `_activate` 自动回退并记原因。
   *
   * @param {string[]|null} [names] 受影响的设备；null/空 = 全部 peer
   * @returns {Promise<string[]>} 真正重连过的设备名
   */
  async applyRoutePrefs(names = null) {
    if (!this._started) return [];
    await this._refreshRoutePrefs();
    return this._reconnectChanged(names, '新路线', (peer, st) => {
      st.manualMode = null;
      const plan = this._routePlan(peer, st);
      if (st.transport && plan.chain[0] === st.transportId && st.preferredMode === plan.preferred) return null;
      return plan.chain[0] ?? 'transport';
    });
  }

  /**
   * 保存 frp 公网目标后调用（`POST api/butler/frp` → 装配层）：重取覆盖，只给
   * 目标真正变了的 peer 重连；返回真正重连过的设备名。
   *
   * @param {string[]|null} [names] 受影响的设备；null/空 = 全部 peer
   * @returns {Promise<string[]>}
   */
  async applyFrpTargets(names = null) {
    if (!this._started) return [];
    await this._refreshFrpTargets();
    return this._reconnectChanged(names, '新 frp 目标', (peer, st) =>
      st.frpAppliedKey === JSON.stringify(peer.frp ?? null) ? null : 'frp');
  }

  // A null plan means no change. An empty list explicitly requests no reconnects.
  async _reconnectChanged(names, description, planChange) {
    const applied = [];
    for (const name of new Set(names ?? Object.keys(this.config.peers ?? {}))) {
      if (!this._started) break;
      const peer = this.config.peers?.[name];
      const st = this._states?.[name];
      if (!peer || !st) continue;
      const mode = planChange(peer, st);
      if (!mode || !this._fronts[name]) continue;
      try {
        await this._activate(peer, st, { modeIndex: 0 });
        applied.push(name);
      } catch (err) {
        if (!this._started) break;
        st.state = 'down';
        st.lastError = (st.transportId ?? mode) + ': ' + (err?.message ?? err);
        this._log('warn', name + ' 按' + description + '重连失败：' + st.lastError);
        this._scheduleRestart(peer, st, st.lastError);
      }
    }
    return applied;
  }

  stop() {
    if (!this._started) return;
    this._started = false;
    if (this._timer !== null) {
      try {
        this.clearIntervalFn(this._timer);
      } catch {
        /* ignore */
      }
      this._timer = null;
    }
    for (const [name, st] of Object.entries(this._states)) {
      this._clearTimer(st, 'retryTimer');
      this._clearTimer(st, 'bootTimer');
      this._clearTimer(st, 'frontRetryTimer');
      const transport = st.transport;
      st.transport = null;
      st.pid = null;
      try {
        transport?.stop?.();
      } catch {
        /* ignore */
      }
      try {
        this._fronts[name]?.close();
      } catch {
        /* ignore */
      }
      st.state = 'stopped';
      this._log('info', `${name} 承载已停止`);
    }
    this._fronts = {};
    this._usedPorts.clear();
  }

  status() {
    return {
      started: this._started,
      transport: this.config.transport,
      fallbackTransport: this.config.fallbackTransport,
      peers: Object.values(this.config.peers ?? {}).map((peer) => {
        const st = this._states[peer.name];
        const transport = st.transport;
        const transportStatus = transport?.status?.() ?? {};
        const front = this._frontOf(peer);
        return {
          name: peer.name,
          localPort: peer.localPort,
          localEndpoint: front?.endpoint ?? `127.0.0.1:${peer.localPort}`,
          backendEndpoint: transport?.localEndpoint ?? null,
          frontReady: Boolean(front),
          transport: st.transportId,
          usingFallback: st.usingFallback,
          state: st.state,
          pid: st.pid,
          ticket: transportStatus.ticket ?? st.ticket,
          ticketSource: transportStatus.ticketSource ?? '',
          restarts: st.restarts,
          backoffStep: st.backoffStep,
          failures: st.failures,
          lastError: st.lastError,
          lastExit: st.lastExit,
          lastProbeAt: st.lastProbeAt,
          // 1.2.0：网络路线偏好（GET api/butler/route 直接消费，不另存一份状态）。
          preferredMode: st.preferredMode,
          modeChain: [...st.modeChain],
          routeReason: st.routeReason,
          lastLatencyMs: st.lastLatencyMs,
          availableModes: this.availableModesOf(peer),
          frpTarget: peer.frp && peer.frp.remoteHost && peer.frp.remotePort
            ? {
              remoteHost: peer.frp.remoteHost,
              remotePort: peer.frp.remotePort,
              mode: peer.frp.mode,
              ...(peer.frp.caFile ? { caFile: peer.frp.caFile } : {}),
            }
            : null,
        };
      }),
    };
  }
}

/**
 * 插件装配用的一步式入口：config 里 irohLink.enabled=true 才起。
 * 返回 disposer；任何异常都只记日志，不拖垮插件加载。
 *
 * @param {object} [options]
 * @param {Function} [options.readPrefs] 路线偏好读取器（异步，返回偏好结构）；装配层注入，
 *   承载层据此在每次激活前重取偏好，POST 保存后无需重启 DSH。
 * @param {Function} [options.readFrpTargets] 目标读取器，返回设备名到覆盖目标的映射。
 * @param {(service: object|null) => void} [options.onService] 把服务实例交给装配层
 *   （`GET api/butler/route` 要读实时状态）；卸载时回调 null。
 */
export function installIrohLink({ ctx, config, logger, readPrefs = null, readFrpTargets = null, onService = null } = {}) {
  const normalized = normalizeIrohLinkConfig(config);
  if (!normalized.enabled) return () => {};
  let service;
  try {
    service = new IrohLinkService({ config: normalized, logger: logger ?? ctx?.logger, readPrefs, readFrpTargets });
    try {
      onService?.(service);
    } catch {
      /* 回调坏了不影响承载 */
    }
    void service.start();
  } catch (err) {
    try {
      (logger ?? ctx?.logger)?.warn?.(`[iroh-link] 承载未启动：${err?.message ?? err}`);
    } catch {
      /* ignore */
    }
    return () => {};
  }
  try {
    (logger ?? ctx?.logger)?.info?.(
      `[iroh-link] 承载已启用：${Object.entries(normalized.peers)
        .map(([name, peer]) => `${name}(${peer.transport})`)
        .join(', ')}`,
    );
  } catch {
    /* ignore */
  }
  return () => {
    try {
      onService?.(null);
    } catch {
      /* ignore */
    }
    service.stop();
  };
}
