/* CloudBase 云函数本地冒烟测试：用内存版 SDK 桩 + fetch 桩跑通主流程
 * 运行：node tests/smoke.js     （不需要安装任何依赖） */
'use strict';
const path = require('path');
const fs = require('fs');

process.env.DEEPSEEK_API_KEY = 'sk-test';
process.env.SYNC_TEXT_LIMIT = '1200';
process.env.SCF_FUNCTION_NAME = 'knowseq';

const sandbox = path.join(__dirname, 'sandbox');
const stubDir = path.join(sandbox, 'node_modules', '@cloudbase', 'node-sdk');
fs.mkdirSync(stubDir, { recursive: true });
// 每次都从真实云函数目录拷一份进来，测的就是要部署的那份代码
fs.copyFileSync(path.join(__dirname, '..', 'functions', 'knowseq', 'index.js'), path.join(sandbox, 'index.js'));

/* ---------------- 1. @cloudbase/node-sdk 桩 ---------------- */
const store = new Map();
const downloads = new Map();

const stubSrc = `
const store = globalThis.__store;
const downloads = globalThis.__downloads;
exports.SYMBOL_CURRENT_ENV = 'SYMBOL_CURRENT_ENV';
exports.init = function () {
  return {
    database: function () {
      return {
        collection: function (name) {
          return {
            add: async function (doc) {
              const d = doc && doc.data ? doc.data : doc;
              globalThis.__addCalls++;
              store.set(d._id, Object.assign({}, d));
              return { id: d._id };
            },
            doc: function (id) {
              return {
                update: async function (patch) {
                  const p = patch && patch.data ? patch.data : patch;
                  globalThis.__updateCalls++;
                  const cur = store.get(id) || { _id: id };
                  store.set(id, Object.assign({}, cur, p));
                  return { updated: 1 };
                },
                get: async function () { return { data: [store.get(id)] }; }
              };
            },
            where: function (q) {
              return {
                limit: function () {
                  return {
                    get: async function () {
                      const hit = store.get(q._id);
                      return { data: hit ? [hit] : [] };
                    }
                  };
                }
              };
            }
          };
        }
      };
    },
    downloadFile: async function (opt) {
      const buf = downloads.get(opt.fileID);
      if (!buf) { throw new Error('storage: file not found'); }
      return { fileContent: buf };
    }
  };
};
`;
fs.writeFileSync(path.join(stubDir, 'index.js'), stubSrc);
fs.writeFileSync(
  path.join(stubDir, 'package.json'),
  JSON.stringify({ name: '@cloudbase/node-sdk', version: '0.0.0-stub', main: 'index.js' })
);

globalThis.__store = store;
globalThis.__downloads = downloads;
globalThis.__addCalls = 0;
globalThis.__updateCalls = 0;

/* ---------------- 2. fetch 桩：模拟 DeepSeek ---------------- */
const TREE = {
  title: '操作系统进程管理',
  summary: '测试用总结。',
  tree: [
    {
      title: '进程与线程',
      summary: '基本单位',
      points: ['进程是资源分配单位', '线程是调度单位'],
      children: [{ title: '上下文切换', points: ['保存/恢复寄存器'] }],
    },
  ],
  concepts: [{ name: 'PCB', definition: '进程控制块', difficulty: '基础' }],
  questions: [{ q: '进程和线程的区别？', a: '资源 vs 调度', level: '基础' }],
};
let fetchCalls = 0;
globalThis.fetch = async (url, init) => {
  fetchCalls++;
  if (url.indexOf('/chat/completions') === -1) throw new Error('unexpected url ' + url);
  const body = JSON.parse(init.body);
  if (body.model !== 'deepseek-v4-pro') throw new Error('model 不对: ' + body.model);
  if (!body.response_format || body.response_format.type !== 'json_object') throw new Error('缺 json_object');
  const content = JSON.stringify(TREE);
  return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content } }] }) };
};

/* ---------------- 3. 载入被测函数 ---------------- */
const fn = require(path.join(sandbox, 'index.js'));

let bad = 0;
const ok = (m) => console.log('ok  - ' + m);
const fail = (m) => { bad++; console.error('FAIL: ' + m); };
const eq = (a, b, m) =>
  a === b ? ok(m + ' = ' + JSON.stringify(a)) : fail(m + ' 期望 ' + JSON.stringify(b) + ' 实际 ' + JSON.stringify(a));

function ev(method, p, opts) {
  const o = opts || {};
  return {
    httpMethod: method,
    path: p,
    headers: o.headers || { origin: 'https://late-gecko-d7g95fuete4927ecb.tcloudbaseapp.com' },
    queryStringParameters: o.query || {},
    body: o.body ? JSON.stringify(o.body) : null,
    isBase64Encoded: false,
  };
}
const json = (r) => JSON.parse(r.body);

(async () => {
  /* 1) 健康检查 */
  let r = await fn.main(ev('GET', '/api/parse'), {});
  let d = json(r);
  eq(r.statusCode, 200, '健康检查状态码');
  eq(d.service, 'knowseq', '健康检查 service');
  if (!r.headers['Access-Control-Allow-Origin']) fail('缺 CORS 头'); else ok('CORS 头存在');

  /* 2) OPTIONS 预检 */
  r = await fn.main(ev('OPTIONS', '/api/parse'), {});
  eq(r.statusCode, 204, 'OPTIONS 状态码');

  /* 3) fileID 非法 */
  r = await fn.main(ev('POST', '/api/parse', { body: { fileID: 'http://evil/x.pdf', fileName: 'x.pdf' } }), {});
  eq(r.statusCode, 400, '非法 fileID 被拦下');

  /* 4) 文件不存在 */
  r = await fn.main(ev('POST', '/api/parse', { body: { fileID: 'cloud://env.a/none.txt', fileName: 'none.txt' } }), {});
  eq(r.statusCode, 400, '云存储查不到文件');

  /* 5) 短文本：同步返回知识树 */
  const shortTxt = '进程是资源分配的基本单位。线程是 CPU 调度的基本单位。上下文切换需要保存寄存器。';
  downloads.set('cloud://env.a/short.txt', Buffer.from(shortTxt, 'utf8'));
  r = await fn.main(ev('POST', '/api/parse', { body: { fileID: 'cloud://env.a/short.txt', fileName: 'short.txt' } }), {});
  d = json(r);
  eq(r.statusCode, 200, '短文本状态码');
  eq(d.status, 'done', '短文本同步完成');
  eq(d.sync, true, '短文本 sync 标记');
  eq(d.result.title, '操作系统进程管理', '返回了知识树 title');
  eq(d.result.tree[0].children[0].title, '上下文切换', '嵌套层级正确');
  eq(d.result.meta.sourceType, 'text', 'meta.sourceType');
  const shortTaskId = d.taskId;
  if (!/^[0-9a-f-]{36}$/.test(shortTaskId)) fail('taskId 不是 uuid：' + shortTaskId); else ok('taskId 是 uuid');

  /* 6) 任务查询 */
  r = await fn.main(ev('GET', '/api/task', { query: { id: shortTaskId } }), {});
  d = json(r);
  eq(r.statusCode, 200, '任务查询状态码');
  eq(d.status, 'done', '任务查询 status');
  if (!d.result) fail('任务查询没带 result'); else ok('任务查询带 result');

  /* 7) 任务不存在 */
  r = await fn.main(ev('GET', '/api/task', { query: { id: 'not-exist' } }), {});
  eq(r.statusCode, 404, '不存在的任务返回 404');

  /* 8) 不支持的类型 */
  downloads.set('cloud://env.a/x.docx', Buffer.from('x'));
  r = await fn.main(ev('POST', '/api/parse', { body: { fileID: 'cloud://env.a/x.docx', fileName: 'x.docx' } }), {});
  eq(r.statusCode, 415, '.docx 返回 415');
  d = json(r);
  if (!/暂不支持/.test(d.error)) fail('415 的文案不对：' + d.error); else ok('415 文案：' + d.error);

  /* 9) 长文本 + 强制 async：分片 map-reduce，且自调用失败时降级同步 */
  const longTxt = Array.from(
    { length: 240 },
    (_, i) => `第${i + 1}段：进程调度算法、内存分页、文件系统索引、并发控制与死锁避免。`
  ).join('\n\n');
  if (longTxt.length <= 1200) throw new Error('测试用长文本不够长：' + longTxt.length);
  downloads.set('cloud://env.a/long.txt', Buffer.from(longTxt, 'utf8'));
  fetchCalls = 0;
  r = await fn.main(
    ev('POST', '/api/parse', { body: { fileID: 'cloud://env.a/long.txt', fileName: 'long.txt', mode: 'async' } }),
    {}
  );
  d = json(r);
  eq(r.statusCode, 200, '长文本状态码');
  eq(d.status, 'done', '自调用不可用时降级为同步完成');
  eq(d.degraded, true, '带 degraded 标记');
  if (fetchCalls < 3) fail('长文本没有走分片（fetch 次数 ' + fetchCalls + '）');
  else ok('长文本走了分片 map-reduce，fetch ' + fetchCalls + ' 次');
  eq(store.get(d.taskId).status, 'done', '长任务库内状态');

  /* 10) worker 入口 */
  const workerTaskId = 'worker-test-1';
  store.set(workerTaskId, {
    _id: workerTaskId,
    fileID: 'cloud://env.a/short.txt',
    fileName: 'short.txt',
    ext: 'txt',
    status: 'queued',
  });
  r = await fn.main({ kind: 'worker', taskId: workerTaskId }, {});
  eq(r.ok, true, 'worker 入口返回 ok');
  eq(store.get(workerTaskId).status, 'done', 'worker 写完 done');

  /* 11) worker 失败时把 error 写库 */
  store.set('worker-bad', {
    _id: 'worker-bad',
    fileID: 'cloud://env.a/missing.txt',
    fileName: 'm.txt',
    ext: 'txt',
    status: 'queued',
  });
  r = await fn.main({ kind: 'worker', taskId: 'worker-bad' }, {});
  eq(r.ok, false, 'worker 失败返回 ok:false');
  const badTask = store.get('worker-bad');
  eq(badTask.status, 'error', '失败也写回 error 状态');
  if (!badTask.error) fail('error 字段为空'); else ok('error 字段：' + String(badTask.error).slice(0, 40));

  /* 12) 缺 Key 时给出明确错误（重新 require 一份，让 CONFIG 重新读取环境变量） */
  const savedKey = process.env.DEEPSEEK_API_KEY;
  const fresh = path.join(sandbox, 'nokey.js');
  fs.copyFileSync(path.join(sandbox, 'index.js'), fresh);
  delete process.env.DEEPSEEK_API_KEY;
  delete require.cache[require.resolve(fresh)];
  const fn2 = require(fresh);
  downloads.set('cloud://env.a/k.txt', Buffer.from('hello', 'utf8'));
  r = await fn2.main(ev('POST', '/api/parse', { body: { fileID: 'cloud://env.a/k.txt', fileName: 'k.txt' } }), {});
  d = json(r);
  if (r.statusCode !== 500) fail('缺 Key 应报 500，实际 ' + r.statusCode);
  else ok('缺 Key 时状态码 500：' + String(d.error).slice(0, 40));
  process.env.DEEPSEEK_API_KEY = savedKey;

  console.log(
    bad
      ? '\n' + bad + ' 项失败'
      : '\n全部通过（add ' + globalThis.__addCalls + ' 次 / update ' + globalThis.__updateCalls + ' 次）'
  );
  process.exitCode = bad ? 1 : 0;
})().catch((e) => {
  console.error('测试崩溃：', e);
  process.exitCode = 1;
});
