/**
 * KnowSeq（知识检索）· CloudBase 前端接入层
 * ---------------------------------------------------------------------------
 * 依赖：npm i @cloudbase/js-sdk
 * 作用：① 上传文件到云存储拿 fileID  ② 调云函数解析  ③ 长任务轮询
 *
 * 用法（React / Next.js 客户端组件里同样适用）：
 *   import { runPipeline } from '@/lib/knowseq-cloudbase';
 *   const tree = await runPipeline(file, { onStep: s => setStep(s) });
 *
 * 安全：这里只有 Publishable Key（可公开），DeepSeek 的 Key 只在云函数环境变量里。
 * ---------------------------------------------------------------------------
 */
import cloudbase from '@cloudbase/js-sdk';

/* ========================== 配置（只改这一块） ========================== */

export const CLOUD = {
  // 1) 环境 ID
  env: 'late-gecko-d7g95fuete4927ecb',

  // 2) 环境地域：必须与控制台一致，否则会报地域不匹配
  //    ap-shanghai（默认）/ ap-guangzhou / ap-singapore
  region: 'ap-shanghai',

  // 3) Publishable Key：控制台 → 云开发平台 → API Key 配置 生成
  //    注意：Publishable Key 只能生成一次且长期有效，可以安全地放在前端
  publishableKey: 'REPLACE_WITH_YOUR_PUBLISHABLE_KEY',

  // 4) 云函数 HTTP 网关地址
  //    同域（HTTP 网关把 /api 路由到云函数）→ 保持 '/api'
  //    不同域 → 写完整地址，例如 'https://xxx.ap-shanghai.app.tcloudbase.com/api'
  apiBase: '/api',

  // 5) 上传限制（与云函数 MAX_FILE_BYTES、存储安全规则保持一致）
  maxBytes: 20 * 1024 * 1024,
  acceptExt: ['pdf', 'png', 'jpg', 'jpeg', 'webp', 'txt', 'md'],

  // 6) 云存储目录前缀
  dir: 'knowseq',
};

/* ========================== SDK 初始化（懒加载，复用实例） ========================== */

let _app = null;
let _storage = null;

export function getApp() {
  if (_app) return _app;
  if (!CLOUD.publishableKey || CLOUD.publishableKey.indexOf('REPLACE_WITH') === 0) {
    throw new Error('请先在 CLOUD.publishableKey 里填入控制台生成的 Publishable Key');
  }
  _app = cloudbase.init({
    env: CLOUD.env,
    region: CLOUD.region,
    accessKey: CLOUD.publishableKey, // Publishable Key 鉴权，免登录
    timeout: 20000,
  });
  return _app;
}

function getStorage() {
  if (_storage) return _storage;
  const app = getApp();
  // v3 传统模式：app.storage.from() 返回内置云存储客户端
  _storage = app.storage.from();
  return _storage;
}

/* ========================== 工具 ========================== */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

/** CloudBase 云存储路径只允许 [0-9a-zA-Z] / ! - _ . * 与中文 */
function safeName(name) {
  return String(name || 'file')
    .replace(/[^\w\u4e00-\u9fa5.!*\-]/g, '_')
    .slice(-80);
}

function dayPath() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function api(path) {
  return CLOUD.apiBase.replace(/\/+$/, '') + path;
}

async function readJSON(res) {
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (e) {
    throw new Error(`接口返回的不是 JSON（HTTP ${res.status}）：${text.slice(0, 160)}`);
  }
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

/* ========================== ① 上传到云存储 ========================== */

/**
 * 上传文件，返回 fileID
 * @param {File} file
 * @param {(p:{phase:string, loaded?:number, total?:number})=>void} [onProgress]
 * @returns {Promise<{fileID:string, path:string, name:string, size:number}>}
 */
export async function uploadToCloud(file, onProgress) {
  if (!file) throw new Error('没有拿到文件');
  const ext = extOf(file.name);

  if (CLOUD.acceptExt.indexOf(ext) === -1) {
    throw new Error(`只支持 ${CLOUD.acceptExt.join(' / ')} 格式`);
  }
  if (file.size > CLOUD.maxBytes) {
    throw new Error(`文件 ${(file.size / 1024 / 1024).toFixed(1)}MB 超过上限 ${(
      CLOUD.maxBytes / 1024 / 1024
    ).toFixed(0)}MB`);
  }
  if (file.size === 0) throw new Error('文件是空的');

  const cloudPath = `${CLOUD.dir}/${dayPath()}/${Date.now()}-${safeName(file.name)}`;
  const storage = getStorage();

  onProgress && onProgress({ phase: 'uploading', loaded: 0, total: file.size });

  // v3 API：返回 { data, error }
  const { data, error } = await storage.upload(cloudPath, file, {
    contentType: file.type || 'application/octet-stream',
  });

  if (error) {
    // 常见原因：存储安全规则没放开 write / 没配 StoragesHttpApiAllow 策略
    throw new Error(
      `上传失败：${error.message || JSON.stringify(error)}（检查云存储安全规则与 StoragesHttpApiAllow 策略）`
    );
  }

  onProgress && onProgress({ phase: 'uploaded', loaded: file.size, total: file.size });

  const fileID = data.id || data.fileID;
  if (!fileID) throw new Error('上传成功但没有拿到 fileID');

  return { fileID, path: cloudPath, name: file.name, size: file.size };
}

/* ========================== ② 调云函数解析 ========================== */

/**
 * 提交解析任务
 * @param {{fileID:string, fileName:string, mode?:'auto'|'sync'|'async'}} p
 * @returns {Promise<{taskId:string, status:string, result?:object, sync?:boolean}>}
 */
export async function parseFile({ fileID, fileName, mode }) {
  const res = await fetch(api('/parse'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileID, fileName, mode: mode || 'auto' }),
  });
  return readJSON(res);
}

/** 查询任务状态 */
export async function getTask(taskId) {
  const res = await fetch(api(`/task?id=${encodeURIComponent(taskId)}`), {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  return readJSON(res);
}

/* ========================== ③ 轮询 ========================== */

/**
 * 轮询任务直到完成
 * @param {string} taskId
 * @param {{intervalMs?:number, maxIntervalMs?:number, maxMs?:number, onTick?:Function, signal?:AbortSignal}} [opts]
 * @returns {Promise<object>} 知识树
 */
export async function waitForTask(taskId, opts) {
  const o = Object.assign(
    { intervalMs: 1200, maxIntervalMs: 4000, maxMs: 5 * 60 * 1000, onTick: null, signal: null },
    opts || {}
  );

  const startedAt = Date.now();
  let delay = o.intervalMs;

  while (Date.now() - startedAt < o.maxMs) {
    if (o.signal && o.signal.aborted) throw new Error('已取消');

    let task;
    try {
      task = await getTask(taskId);
    } catch (e) {
      // 单次网络抖动不致命：记一次、继续轮询
      o.onTick && o.onTick({ status: 'retrying', error: e.message });
      await sleep(delay);
      continue;
    }

    o.onTick && o.onTick(task);

    if (task.status === 'done') return task.result;
    if (task.status === 'error') throw new Error(task.error || '解析失败');

    await sleep(delay);
    // 指数退避：1.2s → 1.7s → 2.4s → 3.3s → 4s（封顶）
    delay = Math.min(Math.round(delay * 1.4), o.maxIntervalMs);
  }

  throw new Error('解析超时（超过 5 分钟），请换一份更小的材料重试');
}

/* ========================== 一步到位 ========================== */

/**
 * 上传 → 解析 →（必要时）轮询，返回知识树
 * @param {File} file
 * @param {{onStep?:(s:{phase:string, [k:string]:any})=>void, mode?:string, signal?:AbortSignal}} [handlers]
 */
export async function runPipeline(file, handlers) {
  const h = handlers || {};
  const step = (phase, extra) => h.onStep && h.onStep(Object.assign({ phase }, extra || {}));

  // 1) 上传
  const up = await uploadToCloud(file, (p) => step(p.phase, p));
  step('uploaded', { fileID: up.fileID });

  // 2) 提交
  step('parsing');
  const parsed = await parseFile({ fileID: up.fileID, fileName: up.name, mode: h.mode || 'auto' });

  // 3) 短任务：直接拿到结果
  if (parsed.result) {
    step('done', { taskId: parsed.taskId });
    return parsed.result;
  }

  // 4) 长任务：轮询
  step('queued', { taskId: parsed.taskId });
  const tree = await waitForTask(parsed.taskId, {
    signal: h.signal,
    onTick: (t) => step(t.status || 'waiting', { task: t }),
  });
  step('done', { taskId: parsed.taskId });
  return tree;
}

export default {
  CLOUD,
  getApp,
  uploadToCloud,
  parseFile,
  getTask,
  waitForTask,
  runPipeline,
};
