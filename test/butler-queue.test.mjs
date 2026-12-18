import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBoardService } from '../src/server.js';
import { RemoteBoard } from '../src/remote.js';
import { apply } from '../src/index.js';
import { localCertificate } from './test-certificate.mjs';
import { readFileSync } from 'node:fs';
import { get as getHttps } from 'node:https';
import { createHandlers } from '../src/handlers.js';

async function setup(t) {
  const path = mkdtempSync(join(tmpdir(),'butler-board-'));
  let now=Date.now(), service, client;
  const worker=randomUUID(), admin=randomUUID(), sender=randomUUID(), other=randomUUID();
  const target={deviceId:'build-pc', workspaceId:'docs', harness:'codex'};
  const options = {
    host:'127.0.0.1',port:0,boardPath:join(path,'board.db'),token:sender,readToken:sender,
    logger:{warn(){},info(){}},sweep:false,butler:{
      operatorToken:admin,workers:[{...target,token:worker},{...target,deviceId:'other',token:other}],
      now:()=>now,leaseMs:5000,
    },
  };
  async function restart(){
    if(service) await service.close();
    service=await startBoardService(options);
    client=new RemoteBoard({endpoint:'http://127.0.0.1:'+service.port,token:sender});
    await client.health();
  }
  t.after(async()=>{
    if(service) await service.close();
    rmSync(path,{recursive:true,force:true,maxRetries:8,retryDelay:180});
  });
  await restart();
  const req=async (token,route,body) => {
    const headers={'x-team-token':token,'content-type':'application/json'};
    const res=await fetch(client.endpoint+route,{headers,method:body?'POST':'GET',body:JSON.stringify(body)});
    const data=await res.json();
    if(!data.ok) throw Object.assign(new Error(data.error.message),{code:data.error.code});
    return data;
  };
  const post=(op,b={},tok=worker)=>req(tok,'/v1/runs/'+op,b);
  await req(worker,'/v1/workers/register',target);
  const enqueue=async(overrides={})=>(await req(sender,'/v1/runs',{...target,title:'检查文档',requestId:randomUUID(),...overrides})).run;
  const claim=async()=>{
    const {run}=await post('acquire',target);
    assert.ok(run);
    return {deviceId:run.deviceId,runId:run.runId,leaseToken:run.leaseToken};
  };
  return {path,worker,admin,sender,other,req,post,target,enqueue,claim,restart,
    get board(){return service.board}, get client(){return client}, advance:ms=>{now+=ms}};
}

test('同一任务只允许一端领取，重启不重跑，报告与人工复核绑定',async t=>{
  const f=await setup(t);
  const {admin,sender,worker,other,req,post,target}=f;
  const r=await f.enqueue({requestId:'same'});
  assert.equal((await f.enqueue({requestId:'same'})).runId,r.runId);
  await assert.rejects(f.enqueue({requestId:'same',title:'意图改变'}),{code:'CONFLICT'});
  await assert.rejects(req(other,'/v1/workers/register',target),{code:'UNAUTHORIZED'});
  await assert.rejects(req(worker,'/v1/snapshot'),{code:'UNAUTHORIZED'});
  assert.equal((await req(sender,'/v1/snapshot')).canApprove,false);
  const task=await f.client.getTask(r.taskId);
  assert.equal(task.ready,false);
  assert.equal(task.butlerRun.status,'queued');
  await assert.rejects(f.client.claimTask(r.taskId,'other'),{code:'CONFLICT'});
  await f.restart();
  const pair=await Promise.all([post('acquire',target),post('acquire',target)]);
  assert.equal(pair.filter(x=>x.run).length,1);
  const {runId,leaseToken,deviceId}=pair.find(x=>x.run).run;
  const auth={runId,leaseToken,deviceId};
  await post('start',auth);
  await f.restart();
  await post('heartbeat',auth);
  assert.equal((await post('acquire',target)).run,null);
  await assert.rejects(post('event',{...auth,leaseToken:randomUUID(),seq:0,message:'hello'}),{code:'UNAUTHORIZED'});
  const msg={...auth,seq:1,sessionId:'s',turnId:'t',message:'已检查'};
  await post('event',msg);
  assert.equal((await post('event',msg)).deduped,true);
  await assert.rejects(post('event',{...msg,message:'冲突'}),{code:'CONFLICT'});
  await assert.rejects(post('finish',{...auth,status:'review',report:' '}),{code:'CONFLICT'});
  const deliver={...auth,status:'review',report:'真实的测试报告'};
  const {run}=await post('finish',deliver);
  assert.equal((await post('finish',deliver)).deduped,true);
  assert.equal(run.status,'review');
  const detail=await req(sender,'/v1/runs/detail?runId='+runId);
  assert.equal(detail.report,deliver.report);
  assert.equal(detail.events.filter(e=>e.message===msg.message).length,1);
  assert.doesNotMatch(JSON.stringify(detail),/leaseHash|leaseToken|fingerprint|finishHash/);
  assert.equal(f.board.getTask(r.taskId).lifecycle,'working');
  await assert.rejects(f.client.completeTask(r.taskId,'model'),{code:'CONFLICT'});
  const approve={runId,sha256:run.sha256};
  for(const tok of [sender,worker]) await assert.rejects(post('approve',approve,tok),{code:'UNAUTHORIZED'});
  await assert.rejects(post('approve',{runId,sha256:'old'},admin),{code:'CONFLICT'});
  assert.equal((await post('approve',approve,admin)).run.status,'done');
  assert.equal((await post('approve',approve,admin)).deduped,true);
  assert.equal(f.board.getTask(r.taskId).lifecycle,'done');
  const ev=f.board.listEvidence(r.taskId);
  assert.equal(ev.length,2);
  assert.equal(ev[0].outcome,'unknown');
  assert.equal(ev[1].verified_by,'operator');
  assert.equal(ev[1].ref_sha256,run.sha256);
});

test('执行失联后拒绝迟到的提交，人工核实后才能继续派给同项目',async t=>{
  const f=await setup(t);
  const r=await f.enqueue();
  const auth=await f.claim();
  await f.post('start',auth);
  const next=await f.enqueue();
  f.advance(5001);
  await assert.rejects(f.post('finish',{...auth,status:'review',report:'late'}),{code:'LEASE_LOST'});
  const snapshot=await f.req(f.admin,'/v1/snapshot');
  assert.equal(snapshot.runs.find(run=>run.runId===r.runId).status,'lost');
  assert.equal(snapshot.devices[0].online,false);
  assert.equal((await f.post('acquire',f.target)).run,null);
  await assert.rejects(f.post('cancel',{runId:r.runId},f.sender),{code:'UNAUTHORIZED'});
  await f.post('cancel',{runId:r.runId},f.admin);
  assert.equal((await f.claim()).runId,next.runId);
  assert.equal(f.board.listEvidence(r.taskId).length,0);
});

test('取消与执行并发时不把晚到结果标为成功',async t=>{
  const f=await setup(t);
  const {runId,taskId}=await f.enqueue();
  const auth=await f.claim();
  assert.equal((await f.post('cancel',{runId},f.admin)).run.status,'canceling');
  assert.equal((await f.post('start',auth)).cancelRequested,true);
  const reply=await f.post('finish',{...auth,status:'review',report:'late'});
  assert.equal(reply.run.status,'canceled');
  assert.equal(f.board.getTask(taskId).lifecycle,'canceled');
});

test('本地和远程保留全部复核字段，拒绝自验自报',async t=>{
  const f=await setup(t);
  const proof=join(f.path,'proof.txt');
  writeFileSync(proof,'proof');
  for(const b of [f.board,f.client]){
    const {task}=await b.createTask({title:'复核',requireIndependentReview:true},'owner');
    await b.claimTask(task.task_id,'agent');
    for(const verifiedBy of ['agent','other']){
      const review={executed:true,outcome:'pass',evidenceRef:proof,verifiedBy,verifiedAt:Date.now(),acceptanceRef:'criteria',verificationMethod:'test-run'};
      await b.reportEvidence(task.task_id,review,'agent');
      const last=(await b.listEvidence(task.task_id)).at(-1);
      assert.equal(last.verified_by,verifiedBy);
      assert.equal(last.verified_at,review.verifiedAt);
      assert.equal(last.acceptance_ref,'criteria');
      assert.equal(last.verification_method,'test-run');
      if(verifiedBy==='agent') await assert.rejects(async()=>b.completeTask(task.task_id,'agent'),{code:'GATE_REJECTED'});
      else assert.equal((await b.completeTask(task.task_id,'agent')).task.lifecycle,'done');
    }
  }
});

test('DSH 派单入队，避免二次投递和越过依赖，进度在原工具可查',async t=>{
  const f=await setup(t);
  const h=createHandlers({getBoard:()=>f.client,getInterconnect:()=>null});
  const exec={agent:{id:'dsh-main'}};
  assert.match(await h.mesh_peers({},exec),/build-pc/);
  const create=async a=>(await h.mesh_task_create(a,exec)).match(/task_id: (t-\w+)/)[1];
  const taskId=await create({title:'先执行这一个'});
  const blocked=await create({title:'有依赖',blockedBy:[taskId]});
  const dispatch={taskId,instanceId:f.target.deviceId,harness:'codex',workspaceId:'docs'};
  await assert.rejects(h.mesh_dispatch({...dispatch,taskId:blocked},exec),{code:'TASK_NOT_READY'});
  assert.match(await h.mesh_dispatch(dispatch,exec),/已入队/);
  assert.match(await h.mesh_dispatch(dispatch,exec),/未重复投递/);
  await assert.rejects(h.mesh_dispatch({taskId,instanceId:'peer',sessionId:'s'},exec),{code:'CONFLICT'});
  assert.match(await h.mesh_task_list({},exec),/codex · queued/);
  assert.match(await h.mesh_events({taskId}),/butler.queued/);
});

const toolsPath=fileURLToPath(new URL('../vendor/node_modules/@deepseek-ai/dsh-tools/lib/index.js',import.meta.url));
test('HTTPS 监听使用受信任的本地证书，工作台和任务接口共用服务',async t=>{
  const {options,certPath}=localCertificate(t);
  const operatorToken=randomUUID();
  const service=await startBoardService({host:'127.0.0.1',port:0,tls:options,logger:{info(){},warn(){}},
    boardPath:':memory:',audit:false,sweep:false,token:randomUUID(),butler:{operatorToken,workers:[]}});
  t.after(()=>service.close());
  const get=path=>new Promise((resolve,reject)=>{
    getHttps({hostname:'127.0.0.1',servername:'localhost',port:service.port,ca:readFileSync(certPath),
      path,headers:{'x-team-token':operatorToken}},res=>{
      let data='';res.setEncoding('utf8');res.on('data',s=>data+=s);res.on('end',()=>resolve(data));
    }).on('error',reject);
  });
  assert.match(await get('/'),/大管家/);
  assert.equal(JSON.parse(await get('/v1/snapshot')).canApprove,true);
});
test('使用本地 DSH 的 defineTool 编译并执行跨 Harness 派单', {skip:!existsSync(toolsPath)},async t=>{
  const f=await setup(t);
  const old=process.env.DSH_TOOLS_PATH;
  process.env.DSH_TOOLS_PATH=toolsPath;
  t.after(()=>{if(old)process.env.DSH_TOOLS_PATH=old;else delete process.env.DSH_TOOLS_PATH;});
  const tools=new Map();
  const ctx={tools:{register(tool){tools.set(tool.name,tool);return ()=>tools.delete(tool.name)}},
    on(){return ()=>{}}, logger:{info(){},warn(){},error:console.error}};
  const dispose=await apply(ctx,{boardEndpoint:f.client.endpoint,boardToken:f.sender,boardFallback:'fail',notifyOnComplete:false,boardPath:join(f.path,'local.db')});
  t.after(dispose);
  const invoke=(name,args)=>tools.get(name).execute(args,{agent:{id:'manager'},signal:new AbortController().signal});
  assert.equal(tools.size,14);
  const taskId=(await invoke('mesh_task_create',{title:'检查文档'})).match(/task_id: (t-\w+)/)[1];
  const result=await invoke('mesh_dispatch',{taskId,instanceId:'build-pc',workspaceId:'docs',harness:'codex'});
  assert.match(result,/已入队/);
  const {run}=await f.post('acquire',f.target);
  assert.equal(run.taskId,taskId);
  assert.equal(run.harness,'codex');
});
