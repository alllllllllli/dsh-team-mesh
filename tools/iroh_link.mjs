/**
 * iroh-link 单机 CLI —— PoC 与运维用，不起 DSH 也能跑。
 *
 * 用法（在 dsh-team-mesh 目录下）：
 *   node tools/iroh_link.mjs status --config <file.json>
 *   node tools/iroh_link.mjs run    --config <file.json>      # 前台常驻，Ctrl+C 退出
 *   node tools/iroh_link.mjs run --port 13086 --ticket-file <file> [--identity-file <file>]
 *   node tools/iroh_link.mjs probe  --port 13086 [--cred-file <file>]
 *
 * config.json 结构就是插件里的 irohLink 段：
 *   { "enabled": true, "binaryPath": "...", "peers": { "mcloud": { "localPort": 13086,
 *     "ticketFile": "...", "ticketCommand": ["ssh","-i",...,"Administrator@host","type","ticket.txt"] } } }
 *
 * 注意：ticket 是公开地址（含 IP），token 永远不打印。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

import {
  IrohLinkService,
  normalizeIrohLinkConfig,
  probeInterconnectLink,
  readInterconnectToken,
} from '../src/iroh-link/index.js';

function parseArgs(argv) {
  const args = { command: argv[0] ?? '', options: {} };
  for (let i = 1; i < argv.length; i += 1) {
    const part = argv[i];
    if (!part.startsWith('--')) continue;
    const key = part.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      args.options[key] = true;
    } else {
      args.options[key] = next;
      i += 1;
    }
  }
  return args;
}

function loadConfig(options) {
  if (options.config) {
    const raw = JSON.parse(fs.readFileSync(options.config, 'utf8'));
    return normalizeIrohLinkConfig(raw);
  }
  if (!options.port || !options['ticket-file']) {
    throw new Error('需要 --config，或同时给 --port 与 --ticket-file');
  }
  return normalizeIrohLinkConfig({
    enabled: true,
    identityFile: options['identity-file'],
    credFile: options['cred-file'],
    binaryPath: options.bin,
    peers: {
      cli: {
        localPort: Number(options.port),
        ticketFile: options['ticket-file'],
        ticketCommand: options['ticket-command'] ? JSON.parse(options['ticket-command']) : undefined,
      },
    },
  });
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help') {
    console.log('node tools/iroh_link.mjs <run|status|probe> [--config <file>] [--port <n>] [--ticket-file <file>]');
    return;
  }
  const config = loadConfig(options);
  if (!config.enabled) throw new Error('配置里没有可用的 peer');

  if (command === 'probe') {
    const credPath = options['cred-file'] ?? config.credFile;
    const token = readInterconnectToken(fs.readFileSync(credPath, 'utf8'));
    if (!token) throw new Error(`没有在 ${credPath} 里找到 token`);
    const result = await probeInterconnectLink({ port: config.peers[Object.keys(config.peers)[0]]?.localPort ?? Number(options.port), token });
    console.log(JSON.stringify({ ok: result.upgraded, statusCode: result.statusCode, error: result.error }));
    process.exitCode = result.upgraded ? 0 : 1;
    return;
  }

  const service = new IrohLinkService({
    config,
    logger: {
      info: (message) => console.log(new Date().toISOString(), message),
      warn: (message) => console.warn(new Date().toISOString(), message),
    },
  });

  if (command === 'status') {
    // 另一个进程里的服务状态拿不到（进程内快照），但可以对每个 peer 的本地端口
    // 做一次真实 101 探活，回答"这条承载现在通不通"。
    const snapshot = service.status();
    let token = null;
    try {
      token = readInterconnectToken(fs.readFileSync(options['cred-file'] ?? config.credFile, 'utf8'));
    } catch {
      token = null;
    }
    for (const peer of snapshot.peers) {
      if (!token) {
        peer.liveProbe = null;
        continue;
      }
      const result = await probeInterconnectLink({ port: peer.localPort, token, timeoutMs: 3000 });
      peer.liveProbe = { ok: result.upgraded, statusCode: result.statusCode, error: result.error };
    }
    console.log(JSON.stringify(snapshot, null, 2));
    return;
  }

  if (command !== 'run') throw new Error(`未知命令：${command}`);

  const stop = () => {
    service.stop();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  await service.start();
  console.log(JSON.stringify(service.status(), null, 2));
  // 每 10s 打一次状态，方便 PoC 观察。
  // 注意：这个 interval **不能 unref**——service 内部的探活 interval 是 unref 的
  // （插件里不该拖住宿主进程），独立 CLI 若也只留 unref 句柄，子进程一死进程就
  // 直接退出、来不及重启承载。
  setInterval(() => {
    console.log(
      new Date().toISOString(),
      'status',
      JSON.stringify(service.status().peers.map((p) => ({ name: p.name, state: p.state, pid: p.pid }))),
    );
  }, 10_000);
  // 常驻等信号
  await new Promise(() => {});
}

main().catch((err) => {
  console.error('iroh-link CLI 失败：', err?.message ?? err);
  process.exitCode = 1;
});
