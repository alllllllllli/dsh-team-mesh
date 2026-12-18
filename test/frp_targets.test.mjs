#!/usr/bin/env node
/**
 * test/frp_targets.test.mjs —— 1.4.0 frp 公网目标覆盖（`GET|POST api/butler/frp`）单测。
 *
 * 覆盖：
 *   1. 读写：缺失/损坏/不可读回落「无覆盖」并保留原文件；原子写无 .tmp 残留；
 *   2. 校验：未知设备 / 未知字段 / 非法 host / 非法 port / 未知 mode / null 清除；
 *   3. 合并与快照：覆盖优先于配置、单设备 touched、configured/override/effective/source；
 *   4. 宿主边界与自检；HTTP 信封仍由 panel 测试。
 *   5. 承载层：设置页覆盖即可让 frp 可用（不需要先手改 cordis.patch.yml）、保存后热重连回落配置。
 *
 * 纯本地：不连任何真实网络、不起隧道、不碰真实 $DSH_HOME（临时目录）。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localCertificate } from './test-certificate.mjs';

import {
  BUTLER_FRP_FILE,
  FRP_TARGETS_FILE_NAME,
  buildFrpSnapshot,
  emptyFrpTargets,
  frpTargetsPathOf,
  mergeFrpTargets,
  normalizeFrpTargetMap,
  normalizeFrpTargets,
  planFrpTargetsUpdate,
  readFrpTargets,
  validateFrpTargetsPayload,
  writeFrpTargets,
} from '../src/frp-targets.js';
import { IrohLinkService, normalizeIrohLinkConfig } from '../src/iroh-link/index.js';
import { FrpTransport } from '../src/iroh-link/transports/frp.js';
import { checkTarget, classifyProbe } from '../tools/frp_selfcheck.mjs';
import { readRoutePrefs, writeRoutePrefs } from '../src/route-prefs.js';
import net from 'node:net';

const TMP_PREFIX = path.join(os.tmpdir(), 'mesh-frp-targets-');

async function tempRoot() {
  return mkdtemp(TMP_PREFIX);
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

/* ─────────────────────────── 1. 读写 ─────────────────────────── */

test('frp 覆盖读取：文件不存在 → 空覆盖 missing，不建文件', async () => {
  const root = await tempRoot();
  try {
    const result = await readFrpTargets({ root });
    assert.equal(result.source, 'missing');
    assert.equal(result.fallback, true);
    assert.deepEqual(result.targets, {});
    await assert.rejects(readFile(frpTargetsPathOf(root), 'utf8'), /ENOENT/, '读操作不能顺手建文件');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('frp 覆盖读取：损坏 JSON → 空覆盖 corrupt，原文件保留、不抛错', async () => {
  const root = await tempRoot();
  const file = frpTargetsPathOf(root);
  try {
    await writeFile(file, '{ not json', 'utf8');
    const result = await readFrpTargets({ root });
    assert.equal(result.source, 'corrupt');
    assert.equal(result.fallback, true);
    assert.deepEqual(result.targets, {});
    assert.equal(await readFile(file, 'utf8'), '{ not json', '损坏文件必须原样保留');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('frp 覆盖读取：不可读 → 空覆盖 unreadable', async () => {
  const result = await readFrpTargets({
    root: path.join(os.tmpdir(), 'whatever-frp'),
    fsDeps: {
      readFile: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
    },
  });
  assert.equal(result.source, 'unreadable');
  assert.equal(result.fallback, true);
  assert.deepEqual(result.targets, {});
});

test('frp 覆盖原子写 + 读回：目录自动建、无 .tmp 残留、结构稳定', async () => {
  const root = path.join(await tempRoot(), 'nested', 'state');
  try {
    const written = await writeFrpTargets(
      { server: { remoteHost: 'tunnel.sakurafrp.cc', remotePort: 12345, mode: 'http' } },
      { root },
    );
    assert.equal(written.ok, true);
    assert.equal(written.path, frpTargetsPathOf(root));
    assert.deepEqual(await readdir(root), [FRP_TARGETS_FILE_NAME], 'tmp 已 rename，没有残留');
    const parsed = JSON.parse(await readFile(written.path, 'utf8'));
    assert.deepEqual(parsed, {
      schemaVersion: 1,
      targets: { server: { remoteHost: 'tunnel.sakurafrp.cc', remotePort: 12345, mode: 'http' } },
    });
    const readBack = await readFrpTargets({ root });
    assert.equal(readBack.source, 'file');
    assert.equal(readBack.fallback, false);
    assert.deepEqual(readBack.targets, parsed.targets);
  } finally {
    await rm(path.dirname(path.dirname(root)), { recursive: true, force: true });
  }
});

test('frp 覆盖原子写失败 → {ok:false, reason}，不抛错', async () => {
  const written = await writeFrpTargets({}, {
    root: path.join(os.tmpdir(), 'whatever-frp-fail'),
    fsDeps: {
      mkdir: async () => {},
      writeFile: async () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      rename: async () => {},
      unlink: async () => {},
    },
  });
  assert.equal(written.ok, false);
  assert.match(written.reason, /EACCES/);
});

test('normalizeFrpTargets：丢弃非法条目 / 未知设备名，未知 mode 回落 tcp，键排序稳定', () => {
  const normalized = normalizeFrpTargets({
    targets: {
      zebra: { remoteHost: ' z.example ', remotePort: '443', mode: 'HTTPS' },
      alpha: { remoteHost: 'a.example', remotePort: 80, mode: 'http' },
      badHost: { remoteHost: 'http://x.example', remotePort: 80 },
      withPort: { remoteHost: 'x.example:123', remotePort: 80 },
      badPort: { remoteHost: 'x.example', remotePort: 70000 },
      zeroPort: { remoteHost: 'x.example', remotePort: 0 },
      'bad name': { remoteHost: 'x.example', remotePort: 80 },
      weirdMode: { remoteHost: 'w.example', remotePort: 8080, mode: 'gopher' },
    },
  });
  assert.deepEqual(Object.keys(normalized.targets), ['alpha', 'weirdMode', 'zebra']);
  assert.deepEqual(normalized.targets.zebra, { remoteHost: 'z.example', remotePort: 443, mode: 'https' });
  assert.equal(normalized.targets.weirdMode.mode, 'tcp');
  assert.deepEqual(normalizeFrpTargetMap(null), {});
  assert.deepEqual(emptyFrpTargets(), { schemaVersion: 1, targets: {} });
});

/* ─────────────────────────── 2. 校验 / 合并 ─────────────────────────── */

test('写入校验：未知设备 / 未知字段 / 非法 host / 非法 port / 未知 mode → 4xx 结构化拒绝', () => {
  const knownDevices = ['server', 'mcloud'];
  const cases = [
    [{ devices: { s5: { remoteHost: 'x.example', remotePort: 1 } } }, 'unknown-device'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 1, extra: true } } }, 'unknown-field'],
    [{ devices: { server: { remoteHost: 'https://x.example', remotePort: 443 } } }, 'bad-host'],
    [{ devices: { server: { remoteHost: 'x.example:443', remotePort: 443 } } }, 'bad-host'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 0 } } }, 'bad-port'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 65536 } } }, 'bad-port'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: '80.5' } } }, 'bad-port'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 80, mode: 'gopher' } } }, 'bad-mode'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 443, mode: 'https', caFile: 123 } } }, 'bad-ca-file'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 80, mode: 'http', caFile: 'C:\\ca.pem' } } }, 'bad-ca-file'],
    [{ devices: { server: { remoteHost: '', remotePort: '', caFile: 'C:\\ca.pem' } } }, 'bad-host'],
    [{ devices: { server: { remoteHost: 'x.example', remotePort: 443, mode: 'https', caFile: 'x'.repeat(1025) } } }, 'bad-ca-file'],
    [{ devices: { server: null }, extra: 1 }, 'unknown-field'],
    [{ devices: [] }, 'bad-body'],
    [null, 'bad-body'],
  ];
  for (const [payload, code] of cases) {
    const result = validateFrpTargetsPayload(payload, { knownDevices });
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.status, 400);
    assert.equal(result.code, code, JSON.stringify(payload));
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0);
  }
  assert.equal(BUTLER_FRP_FILE, 'api/butler/frp');
});

test('写入校验：合法目标归一化（mode 缺省 tcp / 大写降为小写 / caFile 仅 https 可选），空目标或 null = 清除', () => {
  const result = validateFrpTargetsPayload({
    devices: {
      server: { remoteHost: ' tunnel.sakurafrp.cc ', remotePort: '12345', mode: 'HTTP' },
      mcloud: { remoteHost: 'tunnel.example', remotePort: 443, mode: 'https' },
      cloud: { remoteHost: 'relay.example.test', remotePort: '24443', mode: 'HTTPS', caFile: '  C:\\certs\\relay.example.test.crt  ' },
      clearA: null,
      clearB: { remoteHost: '', remotePort: 0 },
    },
  }, { knownDevices: ['server', 'mcloud', 'cloud', 'clearA', 'clearB'] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.patch.targets, {
    server: { remoteHost: 'tunnel.sakurafrp.cc', remotePort: 12345, mode: 'http' },
    mcloud: { remoteHost: 'tunnel.example', remotePort: 443, mode: 'https' },
    cloud: { remoteHost: 'relay.example.test', remotePort: 24443, mode: 'https', caFile: 'C:\\certs\\relay.example.test.crt' },
    clearA: null,
    clearB: null,
  });
});

test('写入合并：只改提到的设备、null 删除覆盖、未提及保持、无变化 changed=false', () => {
  const current = {
    server: { remoteHost: 'a.example', remotePort: 80, mode: 'tcp' },
    mcloud: { remoteHost: 'b.example', remotePort: 81, mode: 'http' },
  };
  const patch = { targets: { server: { remoteHost: 'a.example', remotePort: 82, mode: 'https' }, mcloud: null } };
  const merged = mergeFrpTargets(current, patch);
  assert.equal(merged.changed, true);
  assert.deepEqual(merged.touched, ['mcloud', 'server']);
  assert.deepEqual(merged.next, {
    schemaVersion: 1,
    targets: { server: { remoteHost: 'a.example', remotePort: 82, mode: 'https' } },
  });

  const same = mergeFrpTargets(merged.next, { targets: { server: merged.next.targets.server } });
  assert.equal(same.changed, false);
  assert.deepEqual(same.touched, []);
  assert.deepEqual(same.next.targets, merged.next.targets);

  const removeMissing = mergeFrpTargets(merged.next, { targets: { ghost: null } });
  assert.equal(removeMissing.changed, false);

  const planned = planFrpTargetsUpdate(merged.next, {
    devices: { ghost: { remoteHost: 'g.example', remotePort: 1 } },
  }, { knownDevices: ['server', 'ghost'] });
  assert.equal(planned.ok, true);
  assert.equal(planned.changed, true);
  assert.deepEqual(planned.touched, ['ghost']);

  const rejected = planFrpTargetsUpdate(merged.next, { devices: { nope: null } }, { knownDevices: ['server'] });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'unknown-device');
});

/* ─────────────────────────── 3. 快照 ─────────────────────────── */

test('快照组装：configured / override / effective / source 如实区分（override > config > none）', () => {
  const snapshot = buildFrpSnapshot({
    targetsResult: {
      targets: { mcloud: { remoteHost: 'override.example', remotePort: 3000, mode: 'http' } },
      source: 'file',
      fallback: false,
    },
    configuredPeers: [
      { name: 'server', frp: { remoteHost: 'config.example', remotePort: 1000, mode: 'tcp' } },
      { name: 'mcloud', frp: { remoteHost: 'config2.example', remotePort: 2000, mode: 'https' } },
      { name: 'empty', frp: { remoteHost: '', remotePort: 0, mode: 'tcp' } },
    ],
    now: 1700000000000,
  });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.generatedAt, new Date(1700000000000).toISOString());
  assert.equal(snapshot.targetsSource.source, 'file');
  assert.deepEqual(snapshot.targets, { mcloud: { remoteHost: 'override.example', remotePort: 3000, mode: 'http' } });
  const byName = Object.fromEntries(snapshot.peers.map((peer) => [peer.name, peer]));
  assert.deepEqual(byName.server, {
    name: 'server',
    configured: { remoteHost: 'config.example', remotePort: 1000, mode: 'tcp' },
    override: null,
    effective: { remoteHost: 'config.example', remotePort: 1000, mode: 'tcp' },
    source: 'config',
  });
  assert.deepEqual(byName.mcloud, {
    name: 'mcloud',
    configured: { remoteHost: 'config2.example', remotePort: 2000, mode: 'https' },
    override: { remoteHost: 'override.example', remotePort: 3000, mode: 'http' },
    effective: { remoteHost: 'override.example', remotePort: 3000, mode: 'http' },
    source: 'override',
  });
  assert.deepEqual(byName.empty, {
    name: 'empty',
    configured: null,
    override: null,
    effective: null,
    source: 'none',
  });
});

test('快照组装：configured 带 caFile 时，设置页覆盖（不带 caFile）后 effective 仍保留 caFile', () => {
  const caFile = 'C:\\certs\\relay.example.test.crt';
  const snapshot = buildFrpSnapshot({
    targetsResult: {
      targets: { server: { remoteHost: 'relay.example.test', remotePort: 24444, mode: 'https' } },
      source: 'file',
      fallback: false,
    },
    configuredPeers: [
      { name: 'server', frp: { remoteHost: 'relay.example.test', remotePort: 24443, mode: 'https', caFile } },
      { name: 'other', frp: { remoteHost: 'relay.example.test', remotePort: 24443, mode: 'https', caFile } },
    ],
  });
  const byName = Object.fromEntries(snapshot.peers.map((peer) => [peer.name, peer]));
  assert.deepEqual(byName.server.configured, { remoteHost: 'relay.example.test', remotePort: 24443, mode: 'https', caFile });
  assert.deepEqual(byName.server.override, { remoteHost: 'relay.example.test', remotePort: 24444, mode: 'https' });
  assert.deepEqual(byName.server.effective, { remoteHost: 'relay.example.test', remotePort: 24444, mode: 'https', caFile });
  assert.equal(byName.server.source, 'override');
  assert.deepEqual(byName.other.effective, { remoteHost: 'relay.example.test', remotePort: 24443, mode: 'https', caFile });
});

test('宿主未指定 root 时，不读取默认目录，也不在当前目录写文件', async () => {
  const fsDeps = { readFile: assert.fail, mkdir: assert.fail };
  for (const read of [readFrpTargets, readRoutePrefs]) {
    assert.match((await read({ fsDeps })).reason, /root/);
  }
  for (const write of [writeFrpTargets, writeRoutePrefs]) {
    const result = await write({}, { root: '  ', fsDeps });
    assert.equal(result.ok, false);
    assert.match(result.reason, /root/);
  }
});

test('落盘只允许目标字段，不把调用方多传的凭据写进文件或快照', async () => {
  const root = await tempRoot();
  try {
    const safe = { remoteHost: 'example.test', remotePort: 443, mode: 'https' };
    const raw = { server: { ...safe, token: 'private-value', Authorization: 'Bearer private-value' } };
    const written = await writeFrpTargets(raw, { root });
    assert.equal(written.ok, true);
    assert.deepEqual(JSON.parse(await readFile(written.path, 'utf8')).targets, { server: safe });
    const snapshot = buildFrpSnapshot({ targetsResult: { targets: raw } });
    assert.deepEqual(snapshot.targets, { server: safe });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('无凭据 TCP 自检：真实上游监听才是 degraded，端口关闭后必须 down', async () => {
  const server = net.createServer(socket => socket.end());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const target = { host: '127.0.0.1', port: server.address().port, mode: 'tcp', timeoutMs: 1500 };
  try {
    assert.equal((await checkTarget(target)).verdict, 'degraded');
  } finally { await new Promise(resolve => server.close(resolve)); }
  assert.equal((await checkTarget(target)).verdict, 'down');
});

test('自检脚本纯函数 classifyProbe：101=up / 401,403=degraded / 502=down / 连接失败=down', () => {
  assert.deepEqual(classifyProbe({ upgraded: true, statusCode: 101 }).verdict, 'up');
  assert.equal(classifyProbe({ upgraded: true, statusCode: 101 }).exitCode, 0);
  assert.equal(classifyProbe({ upgraded: false, statusCode: 401 }).verdict, 'degraded');
  assert.equal(classifyProbe({ upgraded: false, statusCode: 403 }).exitCode, 2);
  for (const statusCode of [401, 403]) {
    const { reason } = classifyProbe({ upgraded: false, statusCode });
    assert.match(reason, /宿主鉴权.*Host\/Origin/);
    assert.doesNotMatch(reason, /token 被拒/);
  }
  assert.equal(classifyProbe({ upgraded: false, statusCode: 502 }).verdict, 'down');
  const down = classifyProbe({ upgraded: false, statusCode: 0, error: 'socket hang up' });
  assert.equal(down.verdict, 'down');
  assert.equal(down.exitCode, 3);
  assert.match(down.reason, /socket hang up/);
  assert.equal(classifyProbe(null).verdict, 'down');
});

/* ─────────────────────────── 5. 承载层热应用 ─────────────────────────── */

function manualTimers() {
  const pending = [];
  return {
    pending,
    setTimeoutFn(fn, ms) {
      const handle = { fn, ms, unref() {} };
      pending.push(handle);
      return handle;
    },
    clearTimeoutFn(handle) {
      const index = pending.indexOf(handle);
      if (index >= 0) pending.splice(index, 1);
    },
    setIntervalFn() {
      return { unref() {} };
    },
    clearIntervalFn() {},
  };
}

function frpService({ config, readFrpTargets }) {
  const timers = manualTimers();
  const fronts = [];
  const service = new IrohLinkService({
    config,
    logger: null,
    transports: { frp: FrpTransport },
    fsImpl: {
      readFileSync() {
        return 'DSH_INTERCONNECT_TOKEN: test-token\n';
      },
      writeFileSync() {},
      mkdirSync() {},
    },
    readFrpTargets,
    probeFn: async () => ({ upgraded: true, statusCode: 101, error: null }),
    createFront: ({ localPort }) => {
      const front = {
        localPort,
        endpoint: `127.0.0.1:${localPort}`,
        target: null,
        listen: async () => {},
        setTarget(target) {
          front.target = target;
        },
        close() {},
      };
      fronts.push(front);
      return front;
    },
    allocatePortFn: async () => 14000,
    ...timers,
  });
  return { service, fronts };
}

test('承载层：只靠设置页覆盖即可启用 frp（cordis.patch.yml 的 peer 没写 frp 段也能起）', async () => {
  let overrides = {
    server: { remoteHost: 'tunnel.sakurafrp.cc', remotePort: 12345, mode: 'http' },
  };
  const config = normalizeIrohLinkConfig({
    enabled: true,
    transport: 'frp',
    fallbackTransport: 'frp',
    peers: { server: { localPort: 13080 } },
  });
  const { service, fronts } = frpService({ config, readFrpTargets: async () => overrides });
  try {
    assert.deepEqual(service.availableModesOf(config.peers.server), [], '未读覆盖前，纯配置不可用');
    await service.start();
    await flush();
    const peer = service.status().peers[0];
    assert.equal(peer.transport, 'frp');
    assert.equal(peer.state, 'starting');
    assert.deepEqual(fronts[0].target, { host: 'tunnel.sakurafrp.cc', port: 12345, mode: 'http' });
    assert.deepEqual(peer.frpTarget, { remoteHost: 'tunnel.sakurafrp.cc', remotePort: 12345, mode: 'http' });
  } finally {
    service.stop();
  }
});

test('承载层：applyFrpTargets 重取覆盖并重连；删除覆盖回落 cordis.patch.yml 配置', async () => {
  let overrides = {
    server: { remoteHost: 'override.example', remotePort: 3000, mode: 'https' },
  };
  const config = normalizeIrohLinkConfig({
    enabled: true,
    transport: 'frp',
    fallbackTransport: 'frp',
    peers: { server: { localPort: 13080, frp: { remoteHost: 'config.example', remotePort: 1000, mode: 'tcp' } } },
  });
  const { service, fronts } = frpService({ config, readFrpTargets: async () => overrides });
  try {
    await service.start();
    await flush();
    assert.deepEqual(fronts[0].target, { host: 'override.example', port: 3000, mode: 'https' });

    overrides = {};
    const applied = await service.applyFrpTargets(['server']);
    assert.deepEqual(applied, ['server']);
    assert.deepEqual(fronts[0].target, { host: 'config.example', port: 1000, mode: 'tcp' }, '删除覆盖回落配置');
    assert.deepEqual(service.status().peers[0].frpTarget, {
      remoteHost: 'config.example', remotePort: 1000, mode: 'tcp',
    });

    // 同一个目标再 apply：没有变化，不重连。
    assert.deepEqual(await service.applyFrpTargets(['server']), []);
  } finally {
    service.stop();
  }
});

test('承载层：配置里的 caFile 在设置页覆盖（只写 host/port/mode）后仍保留并传给 frontTarget', async (t) => {
  // 用真实存在的 PEM fixture：FrpTransport.start() 会读本地文件校验（不是网络 IO）。
  const { certPath: caFile } = localCertificate(t);
  const config = normalizeIrohLinkConfig({
    enabled: true,
    transport: 'frp',
    fallbackTransport: 'frp',
    peers: { server: { localPort: 13080, frp: { remoteHost: 'relay.example.test', remotePort: 24443, mode: 'https', caFile } } },
  });
  const overrides = {
    server: { remoteHost: 'relay.example.test', remotePort: 24444, mode: 'https' },
  };
  const { service, fronts } = frpService({ config, readFrpTargets: async () => overrides });
  try {
    await service.start();
    await flush();
    assert.deepEqual(fronts[0].target, { host: 'relay.example.test', port: 24444, mode: 'https', caFile });
    assert.deepEqual(service.status().peers[0].frpTarget, {
      remoteHost: 'relay.example.test', remotePort: 24444, mode: 'https', caFile,
    });
  } finally {
    service.stop();
  }
});

test('承载层：覆盖 reader 抛错 / 返回垃圾 → 回落配置，不把设备断掉', async () => {
  const config = normalizeIrohLinkConfig({
    enabled: true,
    transport: 'frp',
    fallbackTransport: 'frp',
    peers: { server: { localPort: 13080, frp: { remoteHost: 'config.example', remotePort: 1000 } } },
  });
  const { service, fronts } = frpService({
    config,
    readFrpTargets: async () => {
      throw new Error('disk on fire');
    },
  });
  try {
    await service.start();
    await flush();
    assert.equal(service.status().peers[0].transport, 'frp');
    assert.deepEqual(fronts[0].target, { host: 'config.example', port: 1000, mode: 'tcp' });
  } finally {
    service.stop();
  }
});
