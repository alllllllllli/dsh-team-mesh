import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { runCodex } from './codex.js';
import { runOpenCode } from './opencode.js';

function lostLease() {
  return Object.assign(new Error('执行租约已失效。'), { code: 'LEASE_LOST' });
}

function connection(endpoint, token) {
  const url = new URL(endpoint);
  const local = ['127.0.0.1','[::1]','localhost'].includes(url.hostname);
  if (url.username || url.password || url.hash || url.search ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('执行端只允许 HTTPS 或回环 HTTP，地址不得包含密钥、查询参数或片段。');
  }
  if (typeof token !== 'string' || !/^[!-~]+$/.test(token)) throw new Error('请配置有效的执行端密钥。');
  const base = url.href.replace(/\/+$/, '');
  return async (op, body, signal, timeout = 8000) => {
    const deadline = AbortSignal.timeout(Math.max(1, Math.floor(timeout)));
    const route = op === 'register' ? '/v1/workers/register' : '/v1/runs/' + op;
    let response, result;
    try {
      response = await fetch(base + route, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-team-token': token },
        body: JSON.stringify(body), redirect: 'error',
        signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
      });
      result = await response.json();
    } catch {
      signal?.throwIfAborted();
      throw Object.assign(new Error('未取得服务端响应。'), { retry: true });
    }
    if (!response.ok || result?.ok !== true) {
      const code = result?.error?.code;
      throw Object.assign(new Error(code === 'UNAUTHORIZED'
        ? '执行端认证失败，请检查设备、项目、权限和密钥。'
        : code === 'LEASE_LOST' ? '执行租约已失效。' : '服务端拒绝执行端请求。'),
      { code, retry: response.status >= 500 || response.status === 429 });
    }
    return result;
  };
}

async function selfCheck({ cwd, signal, onEvent }) {
  await onEvent({ message: '正在检查工作目录和执行端环境，仅运行固定自检。' });
  signal.throwIfAborted();
  if (!statSync(cwd).isDirectory()) throw new Error('绑定的工作目录不可用。');
  return [
    '# 执行端自检报告', '',
    '- 工作目录检查通过，已确认绑定路径为目录。',
    '- 系统平台为 ' + process.platform + ' / ' + process.arch + '。',
    '- Node.js 版本为 ' + process.version + '。', '',
    '本次仅执行固定自检。未执行任务正文，未调用模型，未读取项目文件内容。',
  ].join('\n');
}

async function perform({ run, post, signal, onLog, ...options }) {
  const { deviceId, runId, leaseToken, leaseMs } = run;
  const auth = { deviceId, runId, leaseToken };
  const work = new AbortController();
  const stopPulse = new AbortController();
  const interval = Math.min(10000, Math.floor(leaseMs / 3));
  let cancel = false, seq = 0, lost = false, timer;
  let expires = Date.now() + leaseMs;

  function lose() {
    lost = true;
    work.abort(new Error('无法确认租约有效，已停止本次执行。'));
  }
  function updateLease(sent, reply) {
    expires = sent + (reply.leaseMs || leaseMs);
    clearTimeout(timer);
    const remaining = expires - Date.now();
    if (remaining <= 0) return lose();
    timer = setTimeout(lose, remaining);
    if (reply.cancelRequested) {
      cancel = true;
      work.abort(new Error('已收到取消请求。'));
    }
  }
  async function pulse() {
    const s = stopPulse.signal;
    let delay = interval;
    while (!s.aborted && !lost && !cancel) {
      try {
        await wait(delay, null, { signal: s });
        const sent = Date.now();
        updateLease(sent, await post('heartbeat', auth, s, interval));
        delay = interval;
      } catch (err) {
        if (s.aborted) return;
        if (!err.retry) return lose();
        delay = Math.min(500, interval);
      }
    }
  }
  // Only replay idempotent API calls with the same sequence number or report.
  // The harness invocation itself is never retried.
  async function submit(op, body, requestSignal) {
    for (;;) {
      requestSignal?.throwIfAborted();
      const left = expires - Date.now();
      if (lost || left <= 0) throw lostLease();
      try { return await post(op, { ...auth, ...body }, requestSignal, Math.min(left, 8000)); }
      catch (err) {
        if (!err.retry || signal.aborted) throw err;
        await wait(Math.min(500, left), null, { signal: requestSignal });
      }
    }
  }
  const selected = run.harness === 'demo' ? selfCheck : run.harness === 'opencode' ? runOpenCode : runCodex;
  const sent = Date.now();
  updateLease(sent, await post('start', auth, signal, interval));
  const heartbeat = pulse();
  let status, report;
  const executionSignal = AbortSignal.any([signal, work.signal]);
  try {
    executionSignal.throwIfAborted();
    report = await selected({
      ...options, run, signal: executionSignal,
      onEvent: event => submit('event', { ...event, seq: ++seq }, executionSignal),
    });
    if (Buffer.byteLength(report) > 204800) throw new Error('报告超过 200 KiB，未上传。请缩小任务范围。');
    status = 'review';
  } catch (err) {
    status = 'failed';
    // Raw operating system errors often contain local paths.
    report = err.code ? '执行失败，请在执行设备检查本机配置与权限。' : String(err.message || '执行失败。').slice(0, 1000);
  } finally {
    stopPulse.abort();
    await heartbeat;
    clearTimeout(timer);
  }
  if (lost) throw lostLease();
  if (cancel || signal.aborted) {
    status = 'canceled';
    report = cancel ? '执行端已按请求停止。' : '执行端正在关闭，本次执行已停止。';
  }
  const result = await submit('finish', { status, report });
  onLog(runId + ' · ' + (result.run?.status ?? status));
}

/** Run one trusted local workspace. All local execution settings come from the operator. */
export async function runWorker({
  endpoint, token, deviceId, workspaceId, cwd, harness = 'codex', signal = new AbortController().signal,
  pollMs = 2000, codexBin, opencodeBin, opencodeModel, opencodeAgent,
  allowWrite = false, onLog = () => {}, spawnCodex, spawnOpenCode, turnTimeoutMs,
}) {
  if (!['codex','opencode','demo'].includes(harness)) throw new Error('暂不支持此执行器。');
  if (typeof allowWrite !== 'boolean' || (allowWrite && harness === 'demo')) throw new Error('执行端写权限配置无效。');
  if (!Number.isSafeInteger(pollMs) || pollMs <= 0) throw new Error('轮询间隔无效。');
  if (!cwd || !isAbsolute(cwd)) throw new Error('请将 cwd 设置为执行设备上的项目绝对路径。');
  const root = realpathSync.native(cwd);
  if (!statSync(root).isDirectory()) throw new Error('请绑定有效的本地工作目录。');
  const identity = { deviceId, workspaceId, harness, allowWrite };
  const post = connection(endpoint, token);
  let registered = false;
  let delay = pollMs;
  while (!signal.aborted) {
    try {
      if (!registered) {
        const info = await post('register', identity, signal);
        delay = Math.min(pollMs, Math.floor(info.leaseMs / 3) || pollMs);
        onLog('已连接 ' + [deviceId, workspaceId, harness].join(' / '));
        registered = true;
      }
      const { run } = await post('acquire', identity, signal);
      if (run) {
        if (run.deviceId !== deviceId || run.workspaceId !== workspaceId || run.harness !== harness ||
            (run.allowWrite === true) !== allowWrite || !run.runId || !run.leaseToken ||
            !Number.isSafeInteger(run.leaseMs) || run.leaseMs < 3) {
          throw new Error('领取结果与本机授权不一致，停止执行。');
        }
        onLog('已领取 ' + run.runId);
        await perform({ run, post, signal, onLog, cwd: root, allowWrite, codexBin,
          opencodeBin, opencodeModel, opencodeAgent, spawnCodex, spawnOpenCode, turnTimeoutMs });
      }
    } catch (err) {
      if (signal.aborted) return;
      if (err.code === 'LEASE_LOST') {
        onLog('执行租约已失效。请核实原任务，本机继续等待授权。');
      } else if (!err.retry) throw err;
      else if (registered) onLog('与服务端的连接中断，正在重新连接。');
      registered = false;
    }
    await wait(delay, null, { signal }).catch(err => { if (!signal.aborted) throw err; });
  }
}
