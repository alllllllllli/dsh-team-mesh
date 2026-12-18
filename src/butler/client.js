import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { TeamError } from '../domain.js';

function field(description, maxLength) {
  return { type: 'string', minLength: 1, maxLength, description };
}

const runId = field('执行编号，取自派单结果或执行列表。', 128);
const dispatch = {
  requestId: field('本次意图的唯一标识，建议使用 UUID。网络超时后以相同标识和参数重试。', 200),
  deviceId: field('执行设备编号，来自 butler_devices。', 128),
  workspaceId: field('设备上已授权的项目编号，来自 butler_devices。', 128),
  harness: field('该设备已登记的执行器名称。demo 只运行固定自检。', 128),
  title: field('任务标题。', 200),
  brief: field('具体要求及边界。', 4000),
  acceptance: field('验收要求。', 4000),
};

function schema(properties, required = Object.keys(properties)) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export const inputs = {
  devices: schema({}),
  list: schema({}),
  show: schema({ runId }),
  dispatch: schema(dispatch, ['requestId', 'deviceId', 'workspaceId', 'harness', 'title']),
  cancel: schema({ runId }),
};

function validate(method, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TeamError('INVALID_INPUT', '工具参数必须为对象。');
  }
  const { required, properties } = inputs[method];
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw new TeamError('INVALID_FIELD', '缺少参数 ' + key);
  }
  const result = {};
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw new TeamError('INVALID_FIELD', '未知参数 ' + key);
    const { maxLength } = properties[key];
    if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
      throw new TeamError('INVALID_FIELD', key + ' 需要 1 至 ' + maxLength + ' 个字符。');
    }
    result[key] = value.trim();
  }
  return result;
}

function baseURL(endpoint) {
  let url;
  try { url = new URL(endpoint); } catch {
    throw new TeamError('INVALID_ENDPOINT', '请设置有效的 BUTLER_ENDPOINT。');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) {
    throw new TeamError('INVALID_ENDPOINT', '仅允许 HTTPS 或本机回环 HTTP。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TeamError('INVALID_ENDPOINT', '服务地址不能包含凭据、查询参数或片段。');
  }
  return url.href.replace(/\/+$/, '');
}

export function createButlerClient({ endpoint, token, timeoutMs = 10000 }) {
  const base = baseURL(endpoint);
  if (typeof token !== 'string' || !token.trim() || /[\r\n]/.test(token)) {
    throw new TeamError('INVALID_TOKEN', '请在环境变量 BUTLER_TOKEN 中配置访问密钥。');
  }

  async function request(route, body) {
    let response;
    let data;
    const headers = { 'x-team-token': token.trim() };
    if (body) headers['content-type'] = 'application/json';
    try {
      response = await fetch(base + route, {
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
        headers,
      });
      data = await response.json();
    } catch (error) {
      const timeout = error.name === 'TimeoutError' || error.name === 'AbortError';
      const message = timeout ? '连接大管家超时。' : '无法取得有效响应，请核对服务地址和连接。';
      throw new TeamError(timeout ? 'TIMEOUT' : 'REQUEST_FAILED', message);
    }
    if (!response.ok || data?.ok !== true) {
      const { code, message } = data?.error ?? {};
      throw new TeamError(typeof code === 'string' ? code : 'API_ERROR',
        typeof message === 'string' ? message : '大管家服务返回 HTTP ' + response.status);
    }
    return data;
  }

  return {
    async devices(args = {}) {
      validate('devices', args);
      const { devices } = await request('/v1/snapshot');
      return { ok: true, devices };
    },
    async list(args = {}) {
      validate('list', args);
      const { runs } = await request('/v1/snapshot');
      return { ok: true, runs };
    },
    async show(args) {
      const { runId } = validate('show', args);
      return request('/v1/runs/detail?runId=' + encodeURIComponent(runId));
    },
    async dispatch(args) {
      const body = validate('dispatch', args);
      try {
        const data = await request('/v1/runs', body);
        return { ...data, requestId: body.requestId };
      } catch (error) {
        if (['TIMEOUT', 'REQUEST_FAILED'].includes(error.code)) {
          error.message += ' 派发结果未确认，重试请沿用 requestId ' + body.requestId;
        }
        throw error;
      }
    },
    async cancel(args) {
      return request('/v1/runs/cancel', validate('cancel', args));
    },
  };
}

const flags = {
  'request-id': 'requestId', device: 'deviceId', workspace: 'workspaceId',
  harness: 'harness', title: 'title', brief: 'brief', acceptance: 'acceptance',
};

export async function runClient([method, ...args], config) {
  const client = createButlerClient(config);
  if (method === 'devices' || method === 'list') {
    if (args.length) throw new TeamError('USAGE', method + ' 不接受参数。');
    return client[method]();
  }
  if (method === 'show' || method === 'cancel') {
    if (args.length !== 1) throw new TeamError('USAGE', method + ' 需要一个执行编号。');
    return client[method]({ runId: args[0] });
  }
  if (method !== 'dispatch') throw new TeamError('USAGE', '可用命令为 devices、list、show、dispatch、cancel。');
  const options = Object.fromEntries(Object.keys(flags).map(key => [key, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args, options, strict: true, tokens: true });
  const names = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (names.length !== new Set(names).size) throw new TeamError('USAGE', '每个派发参数只能提供一次。');
  const body = Object.fromEntries(Object.entries(values).map(([key, value]) => [flags[key], value]));
  body.requestId ??= randomUUID();
  return client.dispatch(body);
}
