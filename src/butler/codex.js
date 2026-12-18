import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';

// Do not forward service credentials to the harness or any commands it launches.
function childEnv() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(BUTLER_|DSH_TEAM_|NODE_OPTIONS$)/i.test(key)));
}

function verifyThread(result, cwd, allowWrite) {
  const policy = result?.sandbox;
  if (!result?.thread?.id || !result.thread.ephemeral ||
      !result.cwd || realpathSync.native(result.cwd) !== cwd ||
      result.approvalPolicy !== 'on-request' || result.approvalsReviewer === 'auto_review' ||
      policy?.type !== (allowWrite ? 'workspaceWrite' : 'readOnly') || policy.networkAccess ||
      policy.writableRoots?.some(root => realpathSync.native(root) !== cwd)) {
    throw new Error('Codex 未确认指定的临时会话、工作目录或权限。请检查本机配置。');
  }
}

function prompt(run, allowWrite) {
  return [
    '由大管家分派的任务。请在绑定的项目中执行，最后提交简明 Markdown 报告。',
    '列明实际操作、核验依据、未完成的事项与原因。不要提交凭据、敏感文件内容或本机绝对路径。',
    allowWrite ? '仅可修改当前项目中与任务有关的文件。' : '本次仅允许只读操作。',
    '', '任务', run.title, '', '要求', run.brief || '见任务标题', '', '验收标准', run.acceptance || '请提供可复核的结果。',
  ].join('\n');
}

/**
 * One process, one ephemeral thread, one turn. Never reconnect by replaying turn/start.
 * Only the final answer is delivered as a reviewable report. No raw tool outputs.
 */
export async function runCodex({
  run, cwd, allowWrite, signal, onEvent, codexBin, spawnCodex = spawn,
  turnTimeoutMs = 3600000,
}) {
  signal.throwIfAborted();
  const bin = codexBin || (process.platform === 'win32' ? 'codex.exe' : 'codex');
  const child = spawnCodex(bin, ['app-server', '--listen', 'stdio://'], {
    cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout });
  let error, threadId, turnId, answer, timeout;
  let stopping = false;
  const closed = new Promise(resolve => child.once('close', resolve));
  const send = msg => {
    if (child.stdin.writable) child.stdin.write(JSON.stringify(msg) + '\n');
  };
  // Keep reading briefly after sending an interrupt so that Codex can stop its work.
  const stop = reason => {
    if (stopping) return;
    stopping = true;
    error = reason;
    clearTimeout(timeout);
    if (turnId && threadId && child.stdin.writable) {
      send({ id: 4, method: 'turn/interrupt', params: { threadId, turnId } });
      timeout = setTimeout(() => lines.close(), 1500);
    } else lines.close();
  };
  const abort = () => stop(signal.reason);
  const deadline = ms => {
    clearTimeout(timeout);
    timeout = setTimeout(() => stop(new Error('Codex 响应超时，请在执行设备核实进度。')), ms);
  };
  child.on('error', () => stop(new Error('无法启动 Codex App Server，请检查可执行文件与本机权限。')));
  child.stdin.on('error', () => stop(new Error('Codex 输入通道已关闭。')));
  child.stdout.on('error', () => stop(new Error('Codex 输出通道已关闭。')));
  lines.on('error', () => stop(new Error('Codex 响应读取失败。')));
  signal.addEventListener('abort', abort, { once: true });
  try {
    deadline(30000);
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'butler_worker', title: 'Butler', version: '0.1.0' },
    } });
    for await (const line of lines) {
      let msg;
      try { msg = JSON.parse(line); }
      catch { throw new Error('Codex 返回了无法解析的协议消息。'); }
      const { id, method, result, params: p } = msg;
      if (stopping) {
        if (method === 'turn/completed' && p.threadId === threadId && p.turn?.id === turnId) break;
        continue;
      }
      if (method && id != null) {
        // Never accept interactive approvals on behalf of the operator.
        if (['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(method)) {
          send({ id, result: { decision: 'decline' } });
        } else {
          send({ id, error: { code: -32601, message: 'Interactive requests require a local operator.' } });
        }
        stop(new Error('Codex 请求额外权限或人工输入，已拒绝。请在本机核实后再派发。'));
        continue;
      }
      if (msg.error) throw new Error('Codex 拒绝了协议请求，请在本机检查版本、配置与登录状态。');
      if (id === 1 && result) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'thread/start', params: {
          cwd, ephemeral: true, sandbox: allowWrite ? 'workspace-write' : 'read-only',
          approvalPolicy: 'on-request', approvalsReviewer: 'user',
        } });
      } else if (id === 2 && result && !threadId) {
        verifyThread(result, cwd, allowWrite);
        threadId = result.thread.id;
        await onEvent({ sessionId: threadId, message: 'Codex 临时会话已建立，准备提交任务。' });
        if (stopping) break;
        signal.throwIfAborted();
        send({ id: 3, method: 'turn/start', params: {
          threadId, input: [{ type: 'text', text: prompt(run, allowWrite) }],
        } });
      } else if (id === 3 && result?.turn?.id && !turnId) {
        turnId = result.turn.id;
        deadline(turnTimeoutMs);
        await onEvent({ sessionId: threadId, turnId, message: 'Codex 正在执行任务。' });
      } else if (p?.threadId === threadId && turnId) {
        if (method === 'item/completed' && p.turnId === turnId &&
            p.item?.type === 'agentMessage' && p.item.phase !== 'commentary') {
          answer = p.item.text;
        }
        if (method === 'turn/completed' && p.turn?.id === turnId) {
          if (p.turn.status !== 'completed') throw new Error('Codex 执行未成功，请在本机检查登录状态、模型连接与权限。');
          const last = p.turn.items?.findLast(item => item.type === 'agentMessage' && item.phase !== 'commentary');
          const report = (last?.text || answer)?.trim();
          if (!report) throw new Error('Codex 本轮没有返回可供验收的最终报告。');
          return report;
        }
      }
    }
    throw error || new Error('Codex 进程在确认结果前退出，请在本机核实执行情况。');
  } finally {
    stopping = true;
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    lines.close();
    child.stdin.end();
    const grace = new AbortController();
    try {
      await Promise.race([closed, wait(1800, undefined, { signal: grace.signal })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    } finally { grace.abort(); }
  }
}
