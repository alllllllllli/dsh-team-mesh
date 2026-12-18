import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { startBoardService } from '../src/server.js';
import { runWorker } from '../src/butler/worker.js';
import { runCodex } from '../src/butler/codex.js';

// Subprocess fixture. It has no model client and cannot spend model credits.
function fixture(mode, counters = {}) {
  return (_bin, args, options) => {
    assert.deepEqual(args, ['app-server','--listen','stdio://']);
    assert.equal(options.env.BUTLER_TOKEN, undefined);
    assert.equal(options.env.DSH_TEAM_BOARD_TOKEN, undefined);
    counters.calls = (counters.calls || 0) + 1;
    const app = String.raw`
      const mode = process.argv[1];
      const send = msg => console.log(JSON.stringify(msg));
      const notify = (method, params) => send({method, params:{threadId:'thread-id', turnId:'turn-id', ...params}});
      require('node:readline').createInterface({input:process.stdin}).on('line', line => {
        const {id, method, params, result} = JSON.parse(line);
        if (method === 'initialize') send({id,result:{}});
        if (method === 'thread/start') send({id,result:{
          thread:{id:'thread-id',ephemeral:params.ephemeral},cwd:params.cwd,
          sandbox:{type:mode==='mismatch'?'dangerFullAccess':'readOnly'},
          approvalPolicy:params.approvalPolicy, approvalsReviewer:params.approvalsReviewer,
        }});
        if (method === 'turn/start') {
          if (!params.input[0].text.includes('核查项目')) process.exit(1);
          send({id,result:{turn:{id:'turn-id'}}});
          if (mode === 'stop') return;
          if (mode === 'approval') return send({id:42, method:'item/commandExecution/requestApproval',params:{}});
          if (mode === 'crash') return process.exit(1);
          notify('item/completed',{item:{type:'agentMessage',text:'内部过程',phase:'commentary'}});
          notify('item/completed',{threadId:'other',item:{type:'agentMessage',text:'不同会话'}});
          if (mode !== 'empty') notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:'最终报告'}});
          notify('item/completed',{turnId:'other',item:{type:'agentMessage',text:'不同轮次'}});
          notify('turn/completed',{turn:{id:'turn-id',status:mode==='error'?'failed':'completed'}});
        }
        if (method === 'turn/interrupt') notify('turn/completed',{turn:{id:'turn-id',status:'interrupted'}});
      });
    `;
    const child = spawn(process.execPath, ['-e',app,mode], options);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (...args) => {
      const request = JSON.parse(args[0]);
      if (request.method === 'turn/start') counters.turns = (counters.turns || 0)+1;
      if (request.method === 'turn/interrupt') counters.stopped = true;
      if (request.id === 42) counters.decision = request.result?.decision;
      return write(...args);
    };
    return child;
  };
}

function temp(t) {
  const root = mkdtempSync(join(tmpdir(),'butler-worker-'));
  t.after(() => rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200}));
  return root;
}

async function until(fn) {
  const stop = Date.now()+7000;
  do {
    const value = await fn();
    if (value) return value;
    await wait(35);
  } while (Date.now()<stop);
  assert.fail('未及时收到预期的执行端状态。');
}

async function roundtrip(t, mode, { now = Date.now, spawnCodex } = {}) {
  const dir = mkdtempSync(join(tmpdir(),'butler-worker-'));
  const cwd = join(dir,'empty');
  mkdirSync(cwd);
  const target = { deviceId:'client',workspaceId:'example',harness:mode==='demo'?'demo':'codex' };
  const worker = { ...target, token:randomUUID() };
  const operatorToken = randomUUID();
  const service = await startBoardService({
    host:'127.0.0.1',port:0,token:randomUUID(),boardPath:join(dir,'board.db'),
    logger:{warn(){},info(){}},butler:{workers:[worker],operatorToken,leaseMs:3000,now},
  });
  const endpoint = 'http://127.0.0.1:' + service.port;
  const controller = new AbortController();
  const counters = {};
  const api = async (path, body) => {
    const response = await fetch(endpoint+'/v1/'+path,{
      method:body?'POST':'GET',
      headers:{'x-team-token':operatorToken,'content-type':'application/json'},body:JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(data.ok,true,JSON.stringify(data));
    return data;
  };
  let workerError;
  const working = runWorker({
    ...worker,endpoint,cwd,pollMs:50,signal:controller.signal,spawnCodex:spawnCodex||fixture(mode,counters),
  }).catch(err => {workerError=err;});
  t.after(async () => {
    controller.abort();
    await working;
    await service.close();
    rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:200});
    if (workerError) throw workerError;
  });
  await until(async () => (await api('devices')).devices.length);
  const {run} = await api('runs',{ ...target,requestId:randomUUID(),title:'核查项目' });
  async function detail() { return api('runs/detail?runId=' + run.runId); }
  const state = status => until(async () => {
    const d=await detail();
    return d.run.status===status && d;
  });
  return {state,detail,counters,cancel:()=>api('runs/cancel',{runId:run.runId}),controller};
}

test('demo reports local metadata only and never spawns Codex', async t => {
  const { state, counters } = await roundtrip(t,'demo');
  const { report,run } = await state('review');
  assert.match(report,/自检/);
  assert.doesNotMatch(report,/核查项目|board.db/);
  assert.equal(run.status,'review');
  assert.equal(counters.calls,undefined);
});

test('Codex hands over the final answer associated with this thread and turn for review', async t => {
  const { state,counters } = await roundtrip(t,'success');
  const { run, report } = await state('review');
  assert.equal(report,'最终报告');
  assert.equal(run.sessionId,'thread-id');
  assert.equal(run.turnId,'turn-id');
  assert.equal(counters.turns,1);
});

test('cancel triggers turn/interrupt and confirmed cancellation', async t => {
  const { counters, cancel, state } = await roundtrip(t,'stop');
  await until(()=>counters.turns);
  await cancel();
  await state('canceled');
  assert.equal(counters.stopped,true);
});

test('expired lease interrupts the original Codex turn and does not replay it', async t => {
  let clock = Date.now();
  const { counters,state,detail } = await roundtrip(t,'stop',{now:()=>clock});
  await until(async () => (await detail()).run.turnId);
  clock+=5000;
  await state('lost');
  await until(()=>counters.stopped);
  assert.equal(counters.turns,1);
  assert.equal((await detail()).report,null);
});

for (const mode of ['empty','mismatch','approval','error','crash']) {
  test('Codex stops on ' + mode + ' without replaying the turn', async t => {
    const { counters,state } = await roundtrip(t,mode);
    const { report } = await state('failed');
    assert.doesNotMatch(report,/内部过程|不同会话|不同轮次/);
    assert.equal(counters.calls,1);
    assert.equal(counters.turns||0,mode==='mismatch'?0:1);
    if (mode==='approval') assert.equal(counters.decision,'decline');
  });
}

test('a missing app-server executable fails promptly', async t => {
  const cwd = temp(t);
  await assert.rejects(runCodex({
    cwd, codexBin:join(cwd,'does-not-exist'), signal:new AbortController().signal,
  }),/Codex/);
});

test('opt-in real app-server turn uses a loopback Responses fixture and submits the report to Mesh', {
  skip: !process.env.BUTLER_TEST_CODEX_BIN,
}, async t => {
  const home=temp(t);
  let calls=0;
  const text='本地模型接口测试报告';
  const model=createServer(async (request,response)=>{
    for await (const chunk of request) void chunk;
    if (request.url!=='/v1/responses') return response.writeHead(404).end();
    calls++;
    const output={id:'msg_123',type:'message',role:'assistant',status:'completed',
      content:[{type:'output_text',text,annotations:[]}]};
    const events=[
      {type:'response.created',response:{id:'resp_123',status:'in_progress'}},
      {type:'response.output_item.added',output_index:0,item:{...output,content:[],status:'in_progress'}},
      {type:'response.output_text.delta',output_index:0,item_id:'msg_123',content_index:0,delta:text},
      {type:'response.output_item.done',output_index:0,item:output},
      {type:'response.completed',response:{id:'resp_123',status:'completed',output:[output],
        usage:{input_tokens:0,output_tokens:0,total_tokens:0}}},
    ];
    response.writeHead(200,{'content-type':'text/event-stream'});
    response.end(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''));
  });
  model.listen(0,'127.0.0.1');
  await once(model,'listening');
  t.after(()=>model.close());
  writeFileSync(join(home,'config.toml'),[
    'model_provider = "fixture"','model = "fixture"','[model_providers.fixture]',
    'name = "Local test"','request_max_retries=0','stream_max_retries=0','wire_api = "responses"',
    'base_url = "http://127.0.0.1:'+model.address().port+'/v1"',
  ].join('\n'));
  const {state}=await roundtrip(t,'offline',{
    spawnCodex(_bin,args,options) {
      const env=Object.fromEntries(Object.entries(options.env).filter(([key])=>
        /^(path|systemroot|windir|pathext|comspec|temp|tmp|userprofile|appdata|localappdata|programfiles|programdata|username|os|home|lang)$/i.test(key)));
      return spawn(process.env.BUTLER_TEST_CODEX_BIN,args,{...options,env:{
        ...env,CODEX_HOME:home,NO_PROXY:'127.0.0.1,localhost',
      }});
    },
  });
  const result=await state('review');
  assert.equal(calls,1);
  assert.equal(result.report,text);
  assert.ok(result.run.sessionId && result.run.turnId);
});

test('opt-in smoke test creates an empty real Codex thread and aborts before turn/start', {
  skip: !process.env.BUTLER_TEST_CODEX_BIN,
}, async t => {
  const dir=temp(t);
  const home=join(dir,'config');
  const cwd=join(dir,'empty');
  mkdirSync(home);
  mkdirSync(cwd);
  const controller=new AbortController();
  let sessionId;
  await assert.rejects(runCodex({
    cwd, run:{title:'核查项目'}, codexBin:process.env.BUTLER_TEST_CODEX_BIN,
    signal:controller.signal, allowWrite:false,
    spawnCodex(bin,args,options) {
      const env=Object.fromEntries(Object.entries(options.env).filter(([key])=>
        /^(path|systemroot|windir|pathext|comspec|temp|tmp|userprofile|appdata|localappdata|programfiles|programdata|username|os|home|lang)$/i.test(key)));
      return spawn(bin,args,{...options,env:{...env,CODEX_HOME:home}});
    },
    async onEvent(event) {
      sessionId=event.sessionId;
      controller.abort(new Error('smoke test complete'));
    },
  }), /smoke test complete/);
  assert.ok(sessionId);
});
