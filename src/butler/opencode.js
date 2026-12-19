import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Service credentials are for the Butler protocol only. They must never be inherited by
// the harness or by commands that the harness starts.
function baseEnv() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(BUTLER_|DSH_TEAM_|NODE_OPTIONS$)/i.test(key)));
}

function legacyPermission(allowWrite) {
  return allowWrite
    ? { bash: 'ask', task: 'deny', question: 'deny', external_directory: 'deny' }
    : { edit: 'deny', write: 'deny', patch: 'deny', bash: 'deny', task: 'deny', question: 'deny', external_directory: 'deny' };
}

function v2Permissions(allowWrite) {
  const permissions = [
    { action: 'question', resource: '*', effect: 'deny' },
    { action: 'subagent', resource: '*', effect: 'deny' },
    { action: 'external_directory', resource: '*', effect: 'deny' },
  ];
  if (!allowWrite) {
    permissions.unshift(
      { action: 'edit', resource: '*', effect: 'deny' },
      { action: 'shell', resource: '*', effect: 'deny' },
    );
  }
  return permissions;
}

function childEnv(allowWrite, major = 1, configRoot) {
  const env = baseEnv();
  // OpenCode discovers its global config below XDG_CONFIG_HOME/opencode.
  // Isolate all mutable directories so a Butler run cannot read or alter the
  // user's OpenCode sessions, credentials, plugins, or database.
  if (configRoot) {
    env.XDG_CONFIG_HOME = join(configRoot, 'config');
    env.XDG_DATA_HOME = join(configRoot, 'data');
    env.XDG_CACHE_HOME = join(configRoot, 'cache');
    env.XDG_STATE_HOME = join(configRoot, 'state');
  }
  return env;
}

function writePolicy(configDir, allowWrite) {
  writeFileSync(join(configDir, 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    // OpenCode v1 uses this object. Keep it for the currently shipped CLI.
    permission: legacyPermission(allowWrite),
    // OpenCode v2 uses ordered rules. Unknown config keys are ignored by v1.
    permissions: v2Permissions(allowWrite),
  }, null, 2) + '\n', { mode: 0o600 });
}

function detectMajor(bin, cwd, env, customSpawner) {
  if (customSpawner !== spawn) return 1;
  try {
    const result = spawnSync(bin, ['--version'], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, encoding: 'utf8' });
    const match = String(result.stdout || '').match(/\b(\d+)\./);
    return match ? Number(match[1]) : 1;
  } catch {
    return 1;
  }
}

function prompt(run, allowWrite) {
  return [
    'This task was dispatched by Butler. Work only in the bound project directory.',
    allowWrite
      ? 'You may modify files that are directly related to this task.'
      : 'This run is read-only. Do not modify files, create files, or run commands that write to disk.',
    'Return a concise Markdown report for human review. Include the operations performed, verification evidence, incomplete items, and reasons.',
    '',
    'Task', run.title,
    '',
    'Requirements', run.brief || 'See the task title.',
    '',
    'Acceptance criteria', run.acceptance || 'Provide reproducible verification results.',
  ].join('\n');
}

function messageText(msg) {
  if (msg?.type === 'text') {
    return typeof msg.part?.text === 'string' ? msg.part.text
      : typeof msg.text === 'string' ? msg.text : '';
  }
  if (msg?.type === 'message' && typeof msg.text === 'string') return msg.text;
  return '';
}

function eventMessage(msg) {
  if (msg?.type === 'tool_use') {
    const tool = msg.part?.tool || msg.part?.name || msg.tool || 'tool';
    return `OpenCode 正在调用工具：${String(tool).slice(0, 160)}`;
  }
  if (msg?.type === 'step_start') return 'OpenCode 开始新的执行步骤。';
  if (msg?.type === 'step_finish') return 'OpenCode 完成执行步骤。';
  if (msg?.type === 'background_wait') return 'OpenCode 正在等待后台任务。';
  return undefined;
}

function errorFromMessage(msg) {
  const value = msg?.error?.message
    ?? msg?.error?.data?.message
    ?? msg?.error?.data?.error?.message
    ?? msg?.message
    ?? msg?.error;
  return typeof value === 'string' && value.trim()
    ? value.trim().slice(0, 1000)
    : 'OpenCode 返回了执行错误。';
}

/**
 * Execute one isolated OpenCode non-interactive run.
 *
 * OpenCode's `run --format json` emits newline-delimited JSON events. The worker
 * stores only the final text stream as the review report and exposes short,
 * non-sensitive progress messages to Butler.
 */
export async function runOpenCode({
  run, cwd, allowWrite, signal, onEvent = async () => {}, opencodeBin,
  spawnOpenCode = spawn, turnTimeoutMs = 3600000, opencodeModel, opencodeAgent,
}) {
  signal.throwIfAborted();
  if (!Number.isSafeInteger(turnTimeoutMs) || turnTimeoutMs <= 0) {
    throw new Error('OpenCode 执行超时时间无效。');
  }
  const bin = opencodeBin || (process.platform === 'win32' ? 'opencode.exe' : 'opencode');
  const env = baseEnv();
  const major = detectMajor(bin, cwd, env, spawnOpenCode);
  const configRoot = mkdtempSync(join(tmpdir(), 'butler-opencode-config-'));
  const configDir = join(configRoot, 'config', 'opencode');
  mkdirSync(configDir, { recursive: true });
  writePolicy(configDir, allowWrite);
  const args = ['run', '--format', 'json'];
  if (allowWrite) args.push('--auto');
  if (opencodeModel) args.push('--model', String(opencodeModel));
  if (opencodeAgent) args.push('--agent', String(opencodeAgent));
  args.push(prompt(run, allowWrite));

  let child;
  try {
    child = spawnOpenCode(bin, args, {
      cwd,
      env: childEnv(allowWrite, major, configRoot),
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    throw new Error('无法启动 OpenCode，请检查可执行文件与本机权限。');
  }
  const lines = createInterface({ input: child.stdout });
  let stopping = false;
  let stopError;
  let exitCode = null;
  let timeout;
  const closed = new Promise(resolve => child.once('close', (code) => {
    exitCode = code;
    resolve(code);
  }));
  const stop = reason => {
    if (stopping) return;
    stopping = true;
    stopError = reason;
    try { child.kill('SIGINT'); } catch { /* process may already be gone */ }
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill(); } catch { /* process may already be gone */ }
      }
    }, 1500).unref?.();
  };
  const abort = () => stop(signal.reason);
  child.on('error', () => stop(new Error('无法启动 OpenCode，请检查可执行文件与本机权限。')));
  child.stdout.on('error', () => stop(new Error('OpenCode 输出通道已关闭。')));
  signal.addEventListener('abort', abort, { once: true });
  const report = [];
  try {
    timeout = setTimeout(() => stop(new Error('OpenCode 响应超时，请在执行设备核实进度。')), turnTimeoutMs);
    for await (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); }
      catch { throw new Error('OpenCode 返回了无法解析的 JSON 事件。'); }
      if (msg?.type === 'error') {
        throw new Error(errorFromMessage(msg));
      }
      const text = messageText(msg);
      if (text) report.push(text);
      const progress = eventMessage(msg);
      if (progress) await onEvent({ message: progress });
    }
    await closed;
    if (stopError) throw stopError;
    if (signal.aborted) signal.throwIfAborted();
    if (exitCode !== 0) throw new Error('OpenCode 执行失败，请在执行设备检查登录状态、模型连接与权限。');
    const result = report.join('').trim();
    if (!result) throw new Error('OpenCode 本轮没有返回可供验收的最终报告。');
    return result;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', abort);
    lines.close();
    try { child.stdin?.end?.(); } catch { /* stdin is ignored by design */ }
    if (!stopping && child.exitCode === null && child.signalCode === null) stop(new Error('OpenCode 进程未正常结束。'));
    try { rmSync(configRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }); } catch { /* best effort */ }
  }
}

export { baseEnv, childEnv, detectMajor, errorFromMessage, prompt, writePolicy };
