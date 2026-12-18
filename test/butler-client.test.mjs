import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough, Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { startBoardService } from '../src/server.js';
import { createButlerClient, runClient } from '../src/butler/client.js';
import { runMcp } from '../src/butler/mcp.js';

const device = { deviceId: 'office', workspaceId: 'sample', harness: 'demo' };
const dispatch = { ...device, title: '本机自检', brief: '检查服务', acceptance: '提供报告', requestId: 'intent-1' };
const run = { ...dispatch, runId: 'run-1', status: 'queued' };

async function serve(t) {
  const token = randomUUID();
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const data = raw ? JSON.parse(raw) : undefined;
    calls.push({ method: req.method, url: req.url, data });
    function respond(payload, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    }
    if (req.headers['x-team-token'] !== token) {
      return respond({ ok: false, error: { code: 'UNAUTHORIZED', message: '访问被拒绝。' } }, 401);
    }
    if (req.url.startsWith('/redirect/')) {
      res.writeHead(307, { location: '/v1/snapshot' });
      return res.end();
    }
    if (req.url.startsWith('/delay/')) return;
    if (req.url === '/v1/snapshot') return respond({ ok: true, runs: [run], devices: [device] });
    if (req.url.startsWith('/v1/runs/detail?')) {
      return respond({ ok: true, run, events: [], report: '第一行\n第二行' });
    }
    if (req.url === '/v1/runs') return respond({ ok: true, run });
    if (req.url === '/v1/runs/cancel') return respond({ ok: true, run: { ...run, status: 'canceled' } });
    respond({ ok: false }, 404);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return { calls, options: { token, endpoint: 'http://127.0.0.1:' + server.address().port } };
}

test('CLI maps validated flags to the worker API and preserves Unicode text', async t => {
  const { calls, options } = await serve(t);
  assert.deepEqual(await runClient(['devices'], options), { ok: true, devices: [device] });
  assert.deepEqual(await runClient(['list'], options), { ok: true, runs: [run] });
  assert.equal((await runClient(['show', 'run+42 & a'], options)).report, '第一行\n第二行');
  assert.equal(calls[2].url, '/v1/runs/detail?runId=run%2B42%20%26%20a');
  const args = ['dispatch', '--device', device.deviceId, '--workspace', device.workspaceId,
    '--harness', 'demo', '--title', dispatch.title, '--brief', dispatch.brief, '--acceptance', dispatch.acceptance];
  const result = await runClient([...args, '--request-id', 'intent-1'], options);
  assert.equal(result.requestId, dispatch.requestId);
  assert.deepEqual(calls[3], { method: 'POST', url: '/v1/runs', data: dispatch });
  const generated = await runClient(args, options);
  assert.match(generated.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(calls[4].data.requestId, generated.requestId);
  assert.equal((await runClient(['cancel', run.runId], options)).run.status, 'canceled');
  assert.deepEqual(calls[5], { method: 'POST', url: '/v1/runs/cancel', data: { runId: run.runId } });
});

test('Invalid dispatch, unrecognized fields, commands, or URLs fail before making requests', async t => {
  const { calls, options } = await serve(t);
  for (const endpoint of ['http://example.com', 'http://localhost.evil', 'file:///a',
    'https://alice:password@example.com', 'https://example.org/?token=something', 'not-a-url']) {
    assert.throws(() => createButlerClient({ ...options, endpoint }), { code: 'INVALID_ENDPOINT' });
  }
  assert.throws(() => createButlerClient({ ...options, token: '' }), { code: 'INVALID_TOKEN' });
  for (const args of [['dispatch'], ['dispatch', '--cookie', 'a'], ['dispatch', '--title', 'a', '--title', 'b'],
    ['list', 'extra'], ['approve', 'a'], ['show']]) {
    await assert.rejects(runClient(args, options));
  }
  const client = createButlerClient(options);
  for (const input of [null, [], {}, { ...dispatch, title: ' ' }, { ...dispatch, verifiedBy: 'human' },
    { ...dispatch, requestId: null }, { ...dispatch, cwd: '/tmp' }]) {
    await assert.rejects(client.dispatch(input), /缺少|参数|字符/);
  }
  assert.equal(calls.length, 0);
});

test('Client exposes structured API error, blocks redirects and never replays ambiguous POST', async t => {
  const { calls, options } = await serve(t);
  await assert.rejects(runClient(['list'], { ...options, token: 'wrong' }), { code: 'UNAUTHORIZED' });
  const redirect = createButlerClient({ ...options, endpoint: options.endpoint + '/redirect/' });
  await assert.rejects(redirect.list(), { code: 'REQUEST_FAILED' });
  assert.equal(calls.length, 2);
  const slow = createButlerClient({ ...options, endpoint: options.endpoint + '/delay', timeoutMs: 150 });
  await assert.rejects(slow.dispatch(dispatch), { code: 'TIMEOUT', message: /intent-1/ });
  assert.ok(calls.length <= 3);
});

const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args });

async function mcp(options, messages) {
  const output = new PassThrough();
  let lines = '';
  output.setEncoding('utf8').on('data', data => { lines += data; });
  const input = Readable.from(messages.map(msg => (typeof msg === 'string' ? msg : JSON.stringify(msg)) + '\r\n'));
  await runMcp({ ...options, input, output });
  assert.equal(lines.includes(options.token), false);
  return lines.trim().split('\n').map(line => JSON.parse(line));
}

test('MCP negotiates versions, ignores notifications, and serves exactly five tools with request IDs', async t => {
  const { calls, options } = await serve(t);
  const messages = [
    rpc(0, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'local', version: '1' } }),
    rpc(undefined, 'notifications/initialized'), rpc('ping', 'ping'), rpc(1, 'tools/list'),
    call(2, 'butler_devices', {}), call(3, 'butler_list'), call(4, 'butler_dispatch', dispatch),
    call(5, 'butler_show', { runId: run.runId }), call('end', 'butler_cancel', { runId: run.runId }),
  ];
  const lines = await mcp(options, messages);
  assert.deepEqual(lines.map(line => line.id), [0, 'ping', 1, 2, 3, 4, 5, 'end']);
  assert.ok(lines.every(line => line.jsonrpc === '2.0' && !line.error));
  assert.equal(lines[0].result.protocolVersion, '2025-06-18');
  assert.deepEqual(lines[1].result, {});
  assert.deepEqual(lines[2].result.tools.map(tool => tool.name),
    ['butler_devices', 'butler_list', 'butler_show', 'butler_dispatch', 'butler_cancel']);
  assert.equal(lines[2].result.tools[3].inputSchema.additionalProperties, false);
  assert.ok(lines[2].result.tools[3].inputSchema.required.includes('requestId'));
  assert.deepEqual(calls[2].data, dispatch);
  assert.equal(JSON.parse(lines[6].result.content[0].text).report, '第一行\n第二行');
  assert.equal(calls.length, 5);
});

test('MCP recovers after malformed requests and reports tool failures separately from protocol errors', async t => {
  const { options } = await serve(t);
  const lines = await mcp({ ...options, token: 'wrong' }, [
    '{', '[]', rpc(1, 'tools/list'), rpc(2, 'initialize', { protocolVersion: 'future' }),
    rpc(3, 'x'), call(4, 'butler_approve', {}), call(5, 'butler_show', {}),
    call(6, 'butler_devices', {}), rpc(7, 'ping'),
  ]);
  assert.deepEqual(lines.slice(0, 3).map(line => line.error.code), [-32700, -32600, -32602]);
  assert.equal(lines[3].result.protocolVersion, '2025-11-25');
  assert.equal(lines[4].error.code, -32601);
  assert.equal(lines[5].error.code, -32602);
  for (const [i, expected] of [[6, 'INVALID_FIELD'], [7, 'UNAUTHORIZED']]) {
    assert.ok(lines[i].result.isError);
    assert.equal(JSON.parse(lines[i].result.content[0].text).error.code, expected);
  }
  assert.deepEqual(lines[8].result, {});
});

test('MCP also accepts stateless discovery and direct calls with per-request version metadata', async t => {
  const { options, calls } = await serve(t);
  const meta = version => ({
    'io.modelcontextprotocol/protocolVersion': version,
    'io.modelcontextprotocol/clientCapabilities': {},
  });
  const params = { _meta: meta('2026-07-28') };
  const lines = await mcp(options, [
    rpc(0, 'tools/call', { ...params, name: 'butler_list' }),
    rpc(1, 'server/discover', params),
    rpc(2, 'server/discover', { _meta: meta('future') }),
    rpc(3, 'server/discover'),
    rpc(4, 'tools/list', params),
  ]);
  assert.equal(lines[0].result.resultType, 'complete');
  assert.equal(JSON.parse(lines[0].result.content[0].text).runs[0].runId, 'run-1');
  assert.deepEqual(lines[1].result.supportedVersions, ['2026-07-28']);
  assert.equal(lines[2].error.code, -32022);
  assert.equal(lines[3].error.code, -32602);
  assert.equal(lines[4].result.tools.length, 5);
  assert.equal(calls.length, 1);
});

test('MCP and CLI share a live Butler queue and cannot issue two runs for the same intent', async t => {
  const token = randomUUID();
  const workerToken = randomUUID();
  const service = await startBoardService({
    host: '127.0.0.1', port: 0, token, boardPath: ':memory:', sweep: false, audit: false,
    logger: { info() {}, warn() {} },
    butler: { operatorToken: randomUUID(), workers: [{ ...device, token: workerToken }] },
  });
  t.after(() => service.close());
  const endpoint = 'http://127.0.0.1:' + service.port;
  const options = { endpoint, token };
  const register = await fetch(endpoint + '/v1/workers/register', {
    method: 'POST', body: JSON.stringify(device),
    headers: { 'content-type': 'application/json', 'x-team-token': workerToken },
  });
  assert.equal((await register.json()).ok, true);
  const lines = await mcp(options, [
    rpc(1, 'initialize', { protocolVersion: '2025-11-25' }),
    call(2, 'butler_dispatch', dispatch),
  ]);
  assert.ok(!lines[1].result.isError);
  const { run: first } = JSON.parse(lines[1].result.content[0].text);
  const second = await runClient(['dispatch', '--device', device.deviceId, '--workspace', device.workspaceId,
    '--harness', device.harness, '--title', dispatch.title, '--brief', dispatch.brief,
    '--acceptance', dispatch.acceptance, '--request-id', dispatch.requestId], options);
  assert.equal(second.deduped, true);
  assert.equal(second.run.runId, first.runId);
  assert.equal((await runClient(['list'], options)).runs.length, 1);
  assert.equal((await runClient(['cancel', first.runId], options)).run.status, 'canceled');
  assert.equal((await runClient(['show', first.runId], options)).run.status, 'canceled');
});
