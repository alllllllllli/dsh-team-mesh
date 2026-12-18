import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { assertNonEmptyString as text, TeamError, validateCreateInput } from '../domain.js';
import { blobRef } from '../refs.js';

const ACTIVE = ['claimed','running','canceling'];
const hash = value => createHash('sha256').update(value).digest('hex');
const equal = (a,b) => typeof a === 'string' && typeof b === 'string' &&
  timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));
function check(ok, message, code = 'CONFLICT') {
  if (!ok) throw new TeamError(code, message);
}
function identifier(s) {
  check(typeof s === 'string' && /^[\p{L}\p{N}_.-]{1,128}$/u.test(s),
    '设备、项目或执行器编号无效', 'INVALID_FIELD');
  return s;
}
const target = d => [identifier(d.deviceId), identifier(d.workspaceId), identifier(d.harness)];
const same = (a,b) => target(a).every((v,i) => v === target(b)[i]);
const actor = r => 'worker/' + r.runId;
const names = {
  queued: '等待指定设备领取', claimed: '设备已领取任务', running: '开始执行',
  canceling: '已请求取消，等待执行端确认', canceled: '已取消任务',
  failed: '执行失败', lost: '租约已过期，请人工核实设备状态，未自动重派',
  review: '已收到报告，等待人工验收', done: '人工验收通过，任务完成',
};
const files = new Map([['/', ['index.html','text/html']], ['/app.js',['app.js','text/javascript']],
  ['/app.css',['app.css','text/css']]]);
export function serveWeb(path, res) {
  if (!files.has(path)) return false;
  const [name,type] = files.get(path);
  const bytes = readFileSync(new URL('./web/' + name, import.meta.url));
  res.writeHead(200, {
    'content-type': type + '; charset=utf-8', 'cache-control': 'no-store',
    'content-security-policy': "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; form-action 'self'; img-src 'self' data:",
    'referrer-policy':'no-referrer','x-content-type-options':'nosniff',
  });
  res.end(bytes);
  return true;
}

const schema = `
CREATE TABLE IF NOT EXISTS butler_device(
 deviceId TEXT, workspaceId TEXT, harness TEXT, allowWrite INTEGER, lastSeen INTEGER,
 PRIMARY KEY(deviceId,workspaceId,harness)
);
CREATE TABLE IF NOT EXISTS butler_run(
 runId TEXT PRIMARY KEY, taskId TEXT UNIQUE NOT NULL REFERENCES task(task_id),
 requestId TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL,
 deviceId TEXT, workspaceId TEXT, harness TEXT, allowWrite INTEGER,
 status TEXT, createdAt INTEGER, updatedAt INTEGER, leaseHash TEXT, expiresAt INTEGER,
 sessionId TEXT, turnId TEXT, sha256 TEXT, finishHash TEXT
);
CREATE INDEX IF NOT EXISTS butler_queue ON butler_run(status,deviceId,workspaceId,harness,createdAt);
CREATE TABLE IF NOT EXISTS butler_event(
 id INTEGER PRIMARY KEY, runId TEXT, seq INTEGER, time INTEGER, message TEXT, UNIQUE(runId,seq)
);`;
const select = `SELECT r.*,t.title,t.brief,t.acceptance FROM butler_run r
 JOIN task t ON t.task_id=r.taskId `;
function view({requestId, fingerprint, leaseHash, expiresAt, finishHash, allowWrite, ...row}) {
  return {...row, allowWrite: !!allowWrite};
}
function normalize(input) {
  const clean = v => typeof v === 'string' && !v.trim() ? undefined : v;
  return validateCreateInput({title:input.title, brief:clean(input.brief), acceptance:clean(input.acceptance)});
}

// 只有显式启用的大管家服务才创建附表。所有变更都与原任务板在同一事务提交。
export function createQueue(board, config, writeToken, readToken) {
  const {operatorToken, workers, leaseMs = 45000, now = Date.now} = config;
  check(Array.isArray(workers), '请配置执行端白名单');
  check(typeof board.db.isTransaction === 'boolean', '大管家服务需要支持事务状态的 Node.js 24 或更高版本');
  const secrets = [writeToken,operatorToken,...workers.map(w=>w.token)];
  if (readToken !== writeToken) secrets.push(readToken);
  check(secrets.every(s=>typeof s === 'string' && /^[!-~]{16,256}$/.test(s)) &&
    new Set(secrets).size === secrets.length, '各角色需要独立的随机密钥，至少 16 个字符');
  const allowed = workers.map(w => JSON.stringify(target(w)));
  check(allowed.length === new Set(allowed).size, '设备、项目和执行器组合不得重复');
  check(Number.isSafeInteger(leaseMs) && leaseMs >= 3000 && leaseMs <= 600000, '租期无效');
  const db = board.db;
  db.exec(schema);
  const get = (sql,...args) => db.prepare(sql).get(...args);
  const all = (sql,...args) => db.prepare(sql).all(...args);
  const exec = (sql,...args) => db.prepare(sql).run(...args);
  function read(id) {
    const r = get(select + 'WHERE r.runId=?',text(id,'runId',128));
    check(r,'执行记录不存在','TASK_NOT_FOUND');
    return r;
  }
  function audit(r, status, by, extra={}) {
    exec('UPDATE butler_run SET status=?,updatedAt=? WHERE runId=?',status,now(),r.runId);
    exec('INSERT INTO butler_event(runId,time,message) VALUES(?,?,?)',r.runId,now(),names[status]);
    board.appendEvent('butler.'+status,r.taskId,by,{runId:r.runId, deviceId:r.deviceId,harness:r.harness,...extra});
    return view(read(r.runId));
  }
  function expire() {
    const rows = all("SELECT * FROM butler_run WHERE status IN ('running','claimed','canceling') AND expiresAt<=?",now());
    for (const r of rows) audit(r,'lost','butler');
  }
  function devices() {
    return all('SELECT * FROM butler_device ORDER BY lastSeen DESC')
      .filter(d => workers.some(w=>same(w,d) && !!d.allowWrite===(w.allowWrite===true)))
      .map(d=>({...d,allowWrite:!!d.allowWrite,online: d.lastSeen > now()-leaseMs}));
  }
  function enqueue(input,role) {
    const [deviceId,workspaceId,harness] = target(input);
    const requestId = text(input.requestId,'requestId',200);
    const existing = input.taskId != null;
    const spec = existing ? {taskId:text(input.taskId,'taskId',128)} : normalize(input);
    const fingerprint = hash(JSON.stringify([deviceId,workspaceId,harness,spec]));
    const prior = get('SELECT * FROM butler_run WHERE requestId=?', requestId);
    if (prior) {
      check(prior.fingerprint === fingerprint,'同一 requestId 已用于不同的任务或设备');
      return {run:view(read(prior.runId)),deduped:true};
    }
    const d = devices().find(w=>same(w,input));
    check(d?.online, '执行设备不存在或已离线，请刷新设备列表','TASK_NOT_READY');
    const task = existing ? board.getTaskView(spec.taskId)
      : board.createTask({...spec,requestId:null,requireIndependentReview:true},role).task;
    check(task?.ready,'请确认任务存在、尚未领取且依赖均已完成','TASK_NOT_READY');
    check(!get('SELECT 1 FROM butler_run WHERE taskId=?',task.task_id) &&
      !get('SELECT 1 FROM dispatch WHERE task_id=? AND delivered=1',task.task_id), '此任务已有派发记录');
    if (!task.require_independent_review) board.setIndependentReview(task.task_id,true,task.created_by);
    const runId = 'r-'+randomUUID();
    exec(`INSERT INTO butler_run(runId,taskId,requestId,fingerprint,deviceId,workspaceId,harness,allowWrite,status,createdAt,updatedAt)
      VALUES(?,?,?,?,?,?,?,?,'queued',?,?)`,runId,task.task_id,requestId,fingerprint,deviceId,workspaceId,harness,+d.allowWrite,now(),now());
    return {run:audit(read(runId),'queued',role,{workspaceId}),deduped:false};
  }
  function poll(w, input, register) {
    const ids = target(w);
    check(same(input,w) && (input.allowWrite === true) === (w.allowWrite === true),
      '执行端授权与工作区或写权限不匹配','UNAUTHORIZED');
    exec('INSERT OR REPLACE INTO butler_device VALUES(?,?,?,?,?)',...ids,+(w.allowWrite===true),now());
    if (register) return {leaseMs};
    // 失联后禁止对同一项目自动开新会话，先由操作者核实旧进程。
    if (get(`SELECT 1 FROM butler_run WHERE deviceId=? AND workspaceId=?
      AND status IN ('claimed','running','canceling','lost')`,ids[0],ids[1])) return {run:null};
    const r = get(select+`WHERE r.deviceId=? AND r.workspaceId=? AND r.harness=? AND r.allowWrite=?
      AND r.status='queued' ORDER BY r.createdAt,r.rowid LIMIT 1`,...ids,+(w.allowWrite===true));
    if (!r) return {run:null};
    const leaseToken = randomBytes(32).toString('hex');
    board.claimTask(r.taskId,actor(r),{leaseMs, identity:null});
    exec('UPDATE butler_run SET leaseHash=?,expiresAt=? WHERE runId=?',hash(leaseToken),now()+leaseMs,r.runId);
    return {run:{...audit(r,'claimed',actor(r)),leaseToken,leaseMs}};
  }
  function event(r,input) {
    const {seq,sessionId,turnId} = input;
    check(Number.isSafeInteger(seq) && seq>=0,'事件序号无效','INVALID_FIELD');
    const message = text(input.message,'message',4000);
    const previous = get('SELECT message FROM butler_event WHERE runId=? AND seq=?',r.runId,seq);
    if (previous) {
      check(previous.message === message,'事件序号已被占用');
      return {deduped:true};
    }
    const latest = get('SELECT MAX(seq) AS seq FROM butler_event WHERE runId=?',r.runId);
    check(latest.seq == null || seq > latest.seq, '事件序号回退');
    for (const [key,value] of Object.entries({sessionId,turnId})) {
      if (value == null) continue;
      text(value,key,256);
      check(!r[key] || r[key]===value,'会话或轮次发生变化');
    }
    exec('INSERT INTO butler_event(runId,seq,time,message) VALUES(?,?,?,?)',r.runId,seq,now(),message);
    exec(`UPDATE butler_run SET updatedAt=?,sessionId=COALESCE(sessionId,?),turnId=COALESCE(turnId,?) WHERE runId=?`,
      now(),sessionId??null,turnId??null,r.runId);
    return {deduped:false};
  }
  function finish(r,input,digest) {
    let {status,report=''} = input;
    check(['review','failed','canceled'].includes(status),'交付状态无效','INVALID_FIELD');
    if (r.status==='canceling') status='canceled';
    check(typeof report==='string' && Buffer.byteLength(report)<=204800,'报告超过 200 KiB','INVALID_FIELD');
    if (status==='review') check(r.status==='running' && report.trim(),'请先开始执行并提供有效报告');
    const sha = report ? board.backend.putBlob(Buffer.from(report)).sha256 : null;
    if (sha) board.reportEvidence(r.taskId,{
      executed:true,outcome:status==='review'?'unknown':'fail',evidenceRef:blobRef(sha),
      note:status==='review'?'执行端报告，等待人工核验':'未通过验收',
    },actor(r));
    exec('UPDATE butler_run SET sha256=?,finishHash=? WHERE runId=?',sha,digest,r.runId);
    if (status!=='review') board.cancelTask(r.taskId,actor(r),names[status]);
    else board.backend.updateTaskCas(r.taskId,board.getTask(r.taskId).version,{lease_until:null, lease_owner:null});
    return {run:audit(r,status,actor(r),{sha256:sha})};
  }
  function applyWorker(op,input,w) {
    if (op==='register'||op==='acquire') return poll(w,input,op==='register');
    const r = read(input.runId);
    check(same(r,w) && input.deviceId===w.deviceId && typeof input.leaseToken==='string' &&
      equal(hash(input.leaseToken),r.leaseHash), '执行凭证无效','UNAUTHORIZED');
    const digest = op==='finish' ? hash(JSON.stringify([input.status,input.report])) : null;
    if (digest && digest===r.finishHash) return {run:view(r),deduped:true};
    check(ACTIVE.includes(r.status) && r.expiresAt>now(),'租约已失效','LEASE_LOST');
    exec('UPDATE butler_device SET lastSeen=? WHERE deviceId=? AND workspaceId=? AND harness=?',now(),...target(w));
    if (op==='event') return event(r,input);
    if (op==='finish') return finish(r,input,digest);
    if (op==='start' && r.status==='claimed') audit(r,'running',actor(r));
    board.heartbeat(r.taskId,actor(r),{leaseMs,identity:null});
    exec('UPDATE butler_run SET expiresAt=? WHERE runId=?',now()+leaseMs,r.runId);
    return {cancelRequested:r.status==='canceling',leaseMs};
  }
  function control(op,input,role) {
    if (op==='devices') return {devices:devices()};
    if (op==='snapshot') return {canApprove:role==='operator',devices:devices(),runs:all(select+'ORDER BY r.createdAt DESC, r.rowid DESC LIMIT 500').map(view)};
    if (op==='dispatch') return enqueue(input,role);
    const r = read(input.runId);
    if (op==='detail') {
      const events = all('SELECT time,message FROM butler_event WHERE runId=? ORDER BY id',r.runId);
      const report = r.sha256 ? board.backend.getBlob(r.sha256)?.bytes : null;
      check(!r.sha256 || (report && hash(report)===r.sha256),'报告不存在或内容校验失败');
      return {run:view(r),events,report:report?.toString('utf8')??null};
    }
    if (op==='cancel') {
      if (['canceled','canceling'].includes(r.status)) return {run:view(r),deduped:true};
      check(r.status!=='lost' || role==='operator','失联后，请由操作者核实原设备并在网页上取消','UNAUTHORIZED');
      check(!['done','failed'].includes(r.status),'执行已终结');
      if (ACTIVE.includes(r.status)) return {run:audit(r,'canceling',role)};
      board.cancelTask(r.taskId,role,'大管家取消任务');
      return {run:audit(r,'canceled',role)};
    }
    check(op==='approve' && input.sha256 && r.sha256===input.sha256,'请重新核对报告指纹');
    if (r.status==='done') return {run:view(r),deduped:true};
    check(r.status==='review','当前没有可验收的报告');
    const bytes = board.backend.getBlob(r.sha256)?.bytes;
    check(bytes && hash(bytes)===r.sha256,'报告不存在或校验失败');
    const proof = board.reportEvidence(r.taskId,{executed:true,outcome:'pass',evidenceRef:blobRef(r.sha256),
      verifiedBy:role,verifiedAt:now(),verificationMethod:'manual-review',acceptanceRef:r.runId,
      note:'操作者已核验对应版本的报告'},actor(r));
    check(proof.admissible,'证据不可采信');
    board.completeTask(r.taskId,role);
    return {run:audit(r,'done',role,{sha256:r.sha256})};
  }
  const actions = new Map([
    ['GET /v1/devices','devices'],['GET /v1/snapshot','snapshot'],['GET /v1/runs/detail','detail'],
    ['POST /v1/runs','dispatch'],['POST /v1/runs/approve','approve'],['POST /v1/runs/cancel','cancel'],
    ['POST /v1/workers/register','register'],
    ...['acquire','start','heartbeat','event','finish'].map(v=>['POST /v1/runs/'+v,v]),
  ]);
  return {
    has:key=>actions.has(key),
    expire:()=>board.tx(expire),
    // DSH 仍能查看执行进度，但不会再将已委派的 open 任务推荐给其他会话认领。
    project(task) {
      const run = get('SELECT runId,status,deviceId,workspaceId,harness FROM butler_run WHERE taskId=?',task.task_id);
      return run ? {...task,ready:false,butlerRun:run} : task;
    },
    managed:id=>typeof id==='string' && !!get('SELECT 1 FROM butler_run WHERE taskId=?',id),
    authorize(key,token) {
      const op = actions.get(key);
      if (['register','acquire','start','heartbeat','event','finish'].includes(op)) {
        const w = workers.find(w=>equal(token,w.token));
        check(w,'执行端密钥无效','UNAUTHORIZED');
        return {op,w,role:'worker/'+w.deviceId};
      }
      const operator = equal(token,operatorToken);
      check(operator || (equal(token,writeToken) && op!=='approve'),'需要对应角色的密钥','UNAUTHORIZED');
      return {op,role:operator?'operator':'dispatcher'};
    },
    execute({op,w,role},input) {
      check(input && typeof input==='object' && !Array.isArray(input),'参数无效','INVALID_INPUT');
      board.tx(expire);
      return board.tx(()=>({ok:true,...(w ? applyWorker(op,input,w) : control(op,input,role))}));
    },
  };
}
