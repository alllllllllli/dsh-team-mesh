#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { runClient } from './client.js';

const key = () => randomBytes(32).toString('hex');
const root = resolve(process.env.BUTLER_HOME || '.butler');
const endpoint = process.env.BUTLER_ENDPOINT || 'http://127.0.0.1:17390';
const config = { endpoint, token: process.env.BUTLER_TOKEN };
const read = file => JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const save = (file,data) => writeFileSync(file,JSON.stringify(data,null,2)+'\n',{flag:'wx',mode:0o600});
const control = new AbortController();
const stop = () => control.abort();
const signal = control.signal;
const log = line => console.error(line);

function args(argv, names, flags=[]) {
  const options = Object.fromEntries([...names.map(k=>[k,{type:'string'}]), ...flags.map(k=>[k,{type:'boolean'}])]);
  return parseArgs({args:argv,options,strict:true}).values;
}

function init(argv,add = false) {
  const opt = args(argv,['device','workspace','cwd','harness','codex-bin','opencode-bin','opencode-model','opencode-agent'],['allow-write']);
  const harness = opt.harness || 'codex';
  if (!['demo','codex','opencode'].includes(harness) || (harness==='demo' && opt['allow-write'])) throw Error('请选择 codex、opencode 或只读 demo');
  const deviceId = opt.device || 'pc-1';
  const workspaceId = opt.workspace || 'project';
  if (!opt.cwd) throw Error('请用 --cwd 明确指定授权目录');
  if (!add && !statSync(opt.cwd).isDirectory()) throw Error('请指定有效的项目目录');
  if (![deviceId,workspaceId].every(id=>/^[\p{L}\p{N}_.-]{1,128}$/u.test(id))) throw Error('请检查设备和项目编号');
  if (!add && ['server.json','worker.json'].some(name=>existsSync(join(root,name)))) throw Error('未覆盖已有配置，请选择空的 BUTLER_HOME 目录。');
  const binding = { deviceId,workspaceId,harness,allowWrite:!!opt['allow-write'],token:key() };
  if (opt['codex-bin']) binding.codexBin = opt['codex-bin'];
  if (opt['opencode-bin']) binding.opencodeBin = opt['opencode-bin'];
  if (opt['opencode-model']) binding.opencodeModel = opt['opencode-model'];
  if (opt['opencode-agent']) binding.opencodeAgent = opt['opencode-agent'];
  mkdirSync(root,{recursive:true,mode:0o700});
  if (add) {
    const server = read(join(root,'server.json'));
    if (server.workers.some(w=>w.deviceId===deviceId && w.workspaceId===workspaceId && w.harness===harness)) {
      throw Error('同一设备、项目和执行器已登记，请指定其他编号。');
    }
    const dest = join(root,'pair-'+randomBytes(5).toString('hex'));
    mkdirSync(dest,{mode:0o700});
    save(join(dest,'server.json'),{...server,workers:[...server.workers,binding]});
    save(join(dest,'worker.json'),{...binding,endpoint,cwd:opt.cwd});
    log('已生成配对文件目录 '+dest+'。仅将 worker.json 交给执行端，请核对目标目录和服务地址。');
    log('原配置未改动。服务端重启时以新 server.json 替换原配置，或使用 server --config 指定它。');
    return;
  }
  const server = {host:'127.0.0.1',port:17390,token:key(),readToken:key(),operatorToken:key(),workers:[binding]};
  save(join(root,'server.json'),server);
  save(join(root,'worker.json'),{...binding,endpoint,cwd:realpathSync.native(opt.cwd)});
  log('配置已生成在 '+root+'。请保管好密钥。服务端使用 server.json，执行端仅需要 worker.json。');
  log('用 node src/butler/cli.js server 和 node src/butler/cli.js worker 分别启动。');
}
async function openDemo(url) {
  const [bin,params] = process.platform==='win32'
    ? ['rundll32.exe',['url.dll,FileProtocolHandler',url]]
    : process.platform==='darwin' ? ['open',[url]] : ['xdg-open',[url]];
  const proc = spawn(bin,params,{windowsHide:true,stdio:'ignore'});
  try { await once(proc,'spawn'); proc.unref(); }
  catch { log('无法自动打开浏览器，请打开上方的本机地址。'); }
}
async function serve(argv,demo) {
  const opt = args(argv,demo?['port']:['config','db','port'],demo?['open']:[]);
  const {startBoardService} = await import('../server.js');
  const demoWorker = {deviceId:'local',workspaceId:'self-check',harness:'demo',allowWrite:false,token:key()};
  const file = resolve(opt.config || join(root,'server.json'));
  const cfg = demo ? {token:key(),operatorToken:key(),workers:[demoWorker],port:0} : read(file);
  const host = cfg.host ?? '127.0.0.1';
  const tls = cfg.tls ? {
    key:readFileSync(resolve(dirname(file),cfg.tls.keyFile)),
    cert:readFileSync(resolve(dirname(file),cfg.tls.certFile)),
  } : undefined;
  if (!tls && !['127.0.0.1','localhost','::1'].includes(host)) {
    throw Error('跨机直连请先配置 tls.keyFile 和 tls.certFile，或保留回环监听并使用 HTTPS 反向代理。');
  }
  if (!cfg.token) throw Error('配置中缺少派单密钥');
  const port = Number(opt.port??cfg.port??17390);
  if (!Number.isSafeInteger(port) || port<0 || port>65535) throw Error('端口必须在 0 到 65535 之间');
  const home = demo ? join(root,'demo') : root;
  mkdirSync(home,{recursive:true,mode:0o700});
  const service = await startBoardService({
    host,tls,port,boardPath:resolve(opt.db||join(home,'team.db')),
    token:cfg.token,readToken:cfg.readToken??cfg.token,
    butler:{workers:cfg.workers,operatorToken:cfg.operatorToken},logger:{warn:log,info:()=>{}},
  });
  const base = (tls?'https://':'http://')+(host.includes(':')?'['+host+']':host)+':'+service.port;
  try {
    if (demo) {
      const {runWorker} = await import('./worker.js');
      let ready=false;
      await runWorker({...demoWorker,cwd:home,endpoint:base,signal,pollMs:500,onLog(line){
        if (!ready) {
          ready=true;
          const url=base+'/#token='+cfg.operatorToken;
          log('本地自检模式，仅使用独立演示数据库，无模型调用。按 Ctrl+C 停止。');
          log('请仅在本机打开临时入口，请勿分享。');
          console.log(url);
          if (opt.open) void openDemo(url);
        }
        log(line);
      }});
    } else {
      log('大管家已启动 '+base+'  使用配置中的 operatorToken 登录。按 Ctrl+C 停止。');
      if (!signal.aborted) await once(signal,'abort');
    }
  } finally { await service.close(); }
}
async function main([command,...argv]) {
  if (!command || ['help','--help','-h'].includes(command)) {
    console.log([
      '大管家 · node src/butler/cli.js <命令>',
      'demo [--open]                    本机自检和 Web 界面，不调用模型',
      'init --cwd <项目目录> [--device pc-1] [--workspace project] [--harness codex|opencode|demo] [--allow-write] [--codex-bin 路径] [--opencode-bin 路径] [--opencode-model provider/model] [--opencode-agent 名称]',
      'pair --device ID --workspace ID --cwd <远端项目绝对路径> [--harness codex|opencode|demo] [--allow-write] [--opencode-bin 路径] [--opencode-model provider/model] [--opencode-agent 名称]',
      'server [--config 文件] [--db 文件] [--port 17390]',
      'worker [--config 文件]             启动已绑定的执行端',
      'devices | list | show <runId> | cancel <runId> | mcp',
      'dispatch --device ID --workspace ID --harness 名称 --title 标题 [--request-id ID] [--brief 说明] [--acceptance 验收标准]',
      '配置目录默认为 .butler，可用 BUTLER_HOME 指定。远程命令使用 BUTLER_ENDPOINT 和 BUTLER_TOKEN。',
    ].join('\n'));
    return;
  }
  if (Number(process.versions.node.split('.')[0])<24) throw Error('请安装 Node.js 24 或更高版本。');
  if (['server','demo','worker'].includes(command)) {
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
  }
  switch(command) {
    case 'init': return init(argv);
    case 'pair': return init(argv,true);
    case 'demo': case 'server': return serve(argv,command==='demo');
    case 'worker': {
      const opt=args(argv,['config']);
      const cfg=read(resolve(opt.config||join(root,'worker.json')));
      if (!cfg.harness) throw Error('worker.json 必须明确指定 harness');
      const {runWorker}=await import('./worker.js');
      return runWorker({...cfg,signal,onLog:log});
    }
    case 'mcp': {
      const {runMcp}=await import('./mcp.js');
      return runMcp(config);
    }
    default: console.log(JSON.stringify(await runClient([command,...argv],config),null,2));
  }
}
main(process.argv.slice(2)).catch(e=>{
  if (e.code==='EEXIST') log('配置文件已经存在，请检查配置目录。未覆盖原文件。');
  else if (e instanceof SyntaxError) log('配置文件不是有效的 JSON，请检查格式。');
  else log((e.code ? e.code+'  ' : '')+e.message);
  process.exitCode=1;
});
