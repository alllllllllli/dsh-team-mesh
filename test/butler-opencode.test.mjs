import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startBoardService } from '../src/server.js';
import { runOpenCode } from '../src/butler/opencode.js';
import { errorFromMessage } from '../src/butler/opencode.js';
import { runWorker } from '../src/butler/worker.js';

function fixture() {
  return (_bin, args, options) => {
    assert.deepEqual(args.slice(0, 3), ['run', '--format', 'json']);
    assert.equal(options.env.BUTLER_TOKEN, undefined);
    const app = String.raw`
      const readline = require('node:readline');
      const args = process.argv.slice(1);
      if (!args.includes('--format') || !args.includes('json')) process.exit(2);
      const out = (value) => process.stdout.write(JSON.stringify(value) + '\n');
      out({type:'step_start'});
      out({type:'text',part:{text:'报告第一段'}});
      out({type:'tool_use',part:{tool:'read'}});
      out({type:'text',part:{text:'\n报告第二段'}});
      out({type:'step_finish'});
      setTimeout(() => process.exit(0), 20);
    `;
    return spawn(process.execPath, ['-e', app, ...args], options);
  };
}

test('OpenCode native runner consumes JSON events and returns the final report', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'butler-opencode-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const events = [];
  const report = await runOpenCode({
    run: { title: '检查项目', brief: '读取状态', acceptance: '返回报告' },
    cwd, allowWrite: false, signal: new AbortController().signal,
    spawnOpenCode: fixture(), onEvent: event => events.push(event),
  });
  assert.equal(report, '报告第一段\n报告第二段');
  assert.deepEqual(events.map(event => event.message), [
    'OpenCode 开始新的执行步骤。',
    'OpenCode 正在调用工具：read',
    'OpenCode 完成执行步骤。',
  ]);
});

test('OpenCode error events expose nested provider messages', () => {
  assert.match(errorFromMessage({ type: 'error', error: { data: { message: 'subscription expired' } } }), /subscription expired/);
});

test('OpenCode worker completes a queued task and keeps the service token out of the child', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'butler-opencode-worker-'));
  const cwd = join(dir, 'project');
  mkdirSync(cwd);
  const target = { deviceId: 'client', workspaceId: 'example', harness: 'opencode' };
  const worker = { ...target, token: randomUUID() };
  const operatorToken = randomUUID();
  const service = await startBoardService({
    host: '127.0.0.1', port: 0, token: randomUUID(), boardPath: join(dir, 'board.db'),
    logger: { warn() {}, info() {} }, butler: { workers: [worker], operatorToken, leaseMs: 3000 },
  });
  const endpoint = 'http://127.0.0.1:' + service.port;
  const controller = new AbortController();
  const api = async (path, body) => {
    const response = await fetch(endpoint + '/v1/' + path, {
      method: body ? 'POST' : 'GET', headers: { 'x-team-token': operatorToken, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    assert.equal(data.ok, true, JSON.stringify(data));
    return data;
  };
  let failure;
  const working = runWorker({ ...worker, endpoint, cwd, pollMs: 20, signal: controller.signal,
    spawnOpenCode: fixture(), onLog() {} }).catch(error => { failure = error; });
  t.after(async () => {
    controller.abort();
    await working;
    await service.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    if (failure) throw failure;
  });
  for (let i = 0; i < 100; i++) {
    const devices = await api('snapshot');
    if (devices.devices.some(device => device.online)) break;
    await wait(20);
  }
  const created = await api('runs', { ...target, requestId: randomUUID(), title: '检查项目' });
  for (let i = 0; i < 200; i++) {
    const detail = await api('runs/detail?runId=' + encodeURIComponent(created.run.runId));
    if (detail.run.status === 'review') {
      assert.equal(detail.report, '报告第一段\n报告第二段');
      return;
    }
    await wait(20);
  }
  assert.fail('OpenCode worker did not finish in time');
});
