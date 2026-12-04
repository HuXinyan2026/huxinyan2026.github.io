/**
 * KnowSeq（知识检索）· CloudBase 云函数
 * ---------------------------------------------------------------------------
 * 函数类型：**普通事件函数**（不要选「Web 函数」，否则运行环境不会注入 TENCENTCLOUD_* 临时密钥）
 * 暴露方式：HTTP 网关 → 路由 → 关联本函数
 *
 * 路由：
 *   POST /api/parse    { fileID, fileName, mode?: 'auto'|'sync'|'async' }
 *                      → 小文件直接返回知识树；大文件返回 taskId
 *   GET  /api/task?id=xxx            → 查询任务状态 / 结果
 *   GET  /api/parse                  → 健康检查（浏览器直接打开就能看到服务活着）
 *   POST /api/parse  body:{taskId, run:true}  → 兜底：手动驱动执行（SCF 自调用失败时用）
 *
 * 环境变量（云函数 → 函数配置 → 环境变量）：
 *   DEEPSEEK_API_KEY   必填，DeepSeek 的 Key（绝不要写进代码）
 *   DEEPSEEK_MODEL     选填，默认 deepseek-v4-pro
 *   DEEPSEEK_BASE_URL  选填，默认 https://api.deepseek.com
 *   LLM_TIMEOUT_MS     选填，单次大模型调用超时，默认 60000
 *   SYNC_TEXT_LIMIT    选填，正文不超过这个字数就同步返回，默认 12000
 *   MAX_FILE_BYTES     选填，单文件上限，默认 20MB
 *   SCF_FUNCTION_NAME  选填，本函数名（用于异步自调用），默认 knowseq
 *   TCB_REGION         选填，环境地域，默认取 TENCENTCLOUD_REGION 或 ap-shanghai
 *
 * 数据库集合：knowseq_tasks（权限设为「仅管理端可读写」，前端一律通过本函数访问）
 * ---------------------------------------------------------------------------
 */
'use strict';

const crypto = require('crypto');
const cloud = require('@cloudbase/node-sdk');

const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV });
const db = app.database();

/* ========================== 配置 ========================== */

const CONFIG = {
  apiKey: process.env.DEEPSEEK_API_KEY || '',
  apiBase: (process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com').replace(/\/+$/, ''),
  model: process.env.DEEPSEEK_MODEL || 'deepseek-v4-pro',
  llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS || 60000),
  syncTextLimit: Number(process.env.SYNC_TEXT_LIMIT || 12000),
  maxFileBytes: Number(process.env.MAX_FILE_BYTES || 20 * 1024 * 1024),
  chunkSize: 6000,       // 长文档分片字数
  maxChunks: 8,          // 最多处理的片数，超出截断（防爆费用）
  collection: 'knowseq_tasks',
  functionName: process.env.SCF_FUNCTION_NAME || 'knowseq',
  region: process.env.TCB_REGION || process.env.TENCENTCLOUD_REGION || 'ap-shanghai',
};

const PDF_EXT = ['pdf'];
const IMG_EXT = ['png', 'jpg', 'jpeg', 'webp', 'bmp'];

/* ========================== 小工具 ========================== */

class AppError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status || 500;
    this.extra = extra || null;
  }
}

const now = () => Date.now();
const uuid = () => crypto.randomUUID();

function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function corsHeaders(event) {
  const origin =
    (event && event.headers && (event.headers.origin || event.headers.Origin)) || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

function reply(event, statusCode, data) {
  return {
    statusCode,
    headers: Object.assign(
      { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      corsHeaders(event)
    ),
    body: JSON.stringify(data),
  };
}

function ok(event, data, statusCode) {
  return reply(event, statusCode || 200, Object.assign({ ok: true }, data));
}

function fail(event, statusCode, message, extra) {
  return reply(event, statusCode, Object.assign({ ok: false, error: message }, extra || {}));
}

function parseBody(event) {
  let raw = event.body;
  if (raw == null) return {};
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw || '{}');
  } catch (e) {
    throw new AppError(400, '请求体不是合法 JSON');
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ========================== 数据库（任务表） ========================== */

async function dbCreate(id, doc) {
  const payload = Object.assign({ _id: id }, doc);
  try {
    await db.collection(CONFIG.collection).add(payload);
  } catch (e) {
    // 少数环境要求 { data: ... } 包裹
    await db.collection(CONFIG.collection).add({ data: payload });
  }
  return id;
}

async function dbPatch(id, patch) {
  try {
    await db.collection(CONFIG.collection).doc(id).update(patch);
  } catch (e) {
    await db.collection(CONFIG.collection).doc(id).update({ data: patch });
  }
  return true;
}

async function dbGet(id) {
  const res = await db.collection(CONFIG.collection).where({ _id: id }).limit(1).get();
  const list = (res && res.data) || [];
  return list[0] || null;
}

/* ========================== 云存储 ========================== */

async function downloadFromStorage(fileID) {
  let res;
  try {
    res = await app.downloadFile({ fileID });
  } catch (e) {
    throw new AppError(400, '云存储下载失败：' + (e.message || e));
  }
  if (!res || !res.fileContent) throw new AppError(404, '文件不存在或已被删除');
  const buf = Buffer.isBuffer(res.fileContent) ? res.fileContent : Buffer.from(res.fileContent);
  if (buf.length > CONFIG.maxFileBytes) {
    throw new AppError(413, `文件 ${(buf.length / 1024 / 1024).toFixed(1)}MB 超过上限 ${(
      CONFIG.maxFileBytes / 1024 / 1024
    ).toFixed(0)}MB`);
  }
  if (buf.length === 0) throw new AppError(400, '文件是空的');
  return buf;
}

/* ========================== 文本提取 ========================== */

async function extractText(buffer, ext, fileName) {
  // 1) PDF
  if (PDF_EXT.indexOf(ext) > -1) {
    let pdfParse;
    try {
      // 直接引内部实现，避开 pdf-parse 入口里的调试分支（会去读 test/data 目录）
      pdfParse = require('pdf-parse/lib/pdf-parse.js');
    } catch (e) {
      pdfParse = require('pdf-parse');
    }
    const parsed = await pdfParse(buffer);
    const text = cleanText(parsed.text || '');
    if (!text) {
      throw new AppError(
        422,
        '这份 PDF 没有可提取的文字（大概率是扫描件/图片版），请改用图片上传走 OCR'
      );
    }
    return { text, pages: parsed.numpages || 0, sourceType: 'pdf' };
  }

  // 2) 纯文本 / Markdown
  if (ext === 'txt' || ext === 'md' || ext === 'markdown' || ext === 'csv') {
    return { text: cleanText(buffer.toString('utf8')), pages: 0, sourceType: 'text' };
  }

  // 3) 图片 → OCR
  if (IMG_EXT.indexOf(ext) > -1) {
    const ocr = await ocrImage(buffer);
    if (!ocr.text) {
      throw new AppError(
        422,
        ocr.reason ||
          'OCR 没有识别出文字。检查：①是否装了 tencentcloud-sdk-nodejs-ocr；②函数是否有调用 OCR 的权限'
      );
    }
    return { text: cleanText(ocr.text), pages: 1, sourceType: 'ocr' };
  }

  throw new AppError(415, `暂不支持的文件类型：.${ext || '未知'}（支持 pdf / png / jpg / txt / md）`);
}

function cleanText(raw) {
  return String(raw || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ---------- 腾讯云 OCR（可选依赖，装不上就优雅降级） ---------- */

function tcCredential() {
  const secretId = process.env.TENCENTCLOUD_SECRETID;
  const secretKey = process.env.TENCENTCLOUD_SECRETKEY;
  const token = process.env.TENCENTCLOUD_SESSIONTOKEN;
  if (!secretId || !secretKey) return null;
  return token ? { secretId, secretKey, token } : { secretId, secretKey };
}

async function ocrImage(buffer) {
  let tencentcloud;
  try {
    tencentcloud = require('tencentcloud-sdk-nodejs-ocr');
  } catch (e) {
    return { text: '', reason: '未安装 OCR 依赖：请在函数目录 npm i tencentcloud-sdk-nodejs-ocr' };
  }
  const credential = tcCredential();
  if (!credential) {
    return { text: '', reason: '拿不到腾讯云临时密钥（请确认这是普通事件函数，而不是 Web 函数）' };
  }

  const OcrClient = tencentcloud.ocr.v20181119.Client;
  const client = new OcrClient({
    credential,
    region: CONFIG.region,
    profile: { httpProfile: { endpoint: 'ocr.tencentcloudapi.com', reqTimeout: 20 } },
  });

  const res = await client.GeneralAccurateOCR({ ImageBase64: buffer.toString('base64') });
  const lines = (res.TextDetections || []).map((t) => t.DetectedText).filter(Boolean);
  return { text: lines.join('\n') };
}

/* ========================== DeepSeek ========================== */

const TREE_SYSTEM_PROMPT = `你是「知序 KnowSeq」的知识结构化引擎，任务是把学习材料整理成可直接用于复习的知识树。

硬性要求：
1. 只输出 JSON 对象，不要输出解释、前后缀、Markdown 代码块。
2. JSON 结构必须严格如下：
{
  "title": "材料标题，不超过 20 字",
  "summary": "3-5 句话的整体概括",
  "tree": [
    {
      "title": "一级知识点",
      "summary": "一句话说明它解决什么问题",
      "points": ["可直接背诵的要点，每句不超过 40 字"],
      "children": [
        { "title": "二级知识点", "points": ["要点"] }
      ]
    }
  ],
  "concepts": [
    { "name": "术语", "definition": "一句话解释", "difficulty": "基础" }
  ],
  "questions": [
    { "q": "自测问题", "a": "答案要点", "level": "基础" }
  ]
}
3. tree 2-4 层，每层 2-6 个节点；children 可为空数组。
4. concepts 6-15 条，questions 5-10 条；difficulty / level 只能取「基础」「进阶」「难点」「综合」。
5. 只使用材料里出现的信息，不要补充材料外的常识；材料信息不足时宁可减少节点，也不要编造。
6. 中文输出，术语可保留英文原文。`;

function extractJSON(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try {
    return JSON.parse(s);
  } catch (e) {
    /* 继续尝试截取 */
  }
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start > -1 && end > start) {
    const sliced = s.slice(start, end + 1);
    try {
      return JSON.parse(sliced);
    } catch (e) {
      /* 最后再试一次：去掉尾随逗号 */
      try {
        return JSON.parse(sliced.replace(/,\s*([}\]])/g, '$1'));
      } catch (e2) {
        /* ignore */
      }
    }
  }
  throw new AppError(502, '大模型没有返回合法 JSON：' + s.slice(0, 120));
}

/**
 * 调用 DeepSeek（OpenAI 兼容），要求返回 JSON 对象
 */
async function chatJSON(userContent, options) {
  const opt = options || {};
  if (!CONFIG.apiKey) {
    throw new AppError(500, '云函数环境变量缺少 DEEPSEEK_API_KEY');
  }

  const body = {
    model: CONFIG.model,
    stream: false,
    // 结构化输出必须靠 prompt 兜底 + json_object 双保险
    response_format: { type: 'json_object' },
    // 关思考模式：知识树是抽取任务，不需要长链推理，关掉快很多
    thinking: { type: 'disabled' },
    temperature: 0.2,
    max_tokens: opt.maxTokens || 3000,
    messages: [
      { role: 'system', content: opt.system || TREE_SYSTEM_PROMPT },
      { role: 'user', content: userContent },
    ],
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.llmTimeoutMs);

  let res;
  try {
    res = await fetch(CONFIG.apiBase + '/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + CONFIG.apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new AppError(504, '大模型调用超时');
    throw new AppError(502, '调用大模型失败：' + (e.message || e));
  } finally {
    clearTimeout(timer);
  }

  const raw = await res.text();
  if (!res.ok) {
    let hint = '';
    if (res.status === 401) hint = '（API Key 无效，注意 DeepSeek 的 Key 形如 sk-xxxx）';
    if (res.status === 402) hint = '（账户余额不足）';
    if (res.status === 429) hint = '（触发限流，稍后重试）';
    throw new AppError(res.status === 429 ? 429 : 502, `大模型返回 ${res.status}${hint}`, {
      detail: raw.slice(0, 300),
    });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new AppError(502, '大模型响应不是 JSON');
  }
  const content =
    data && data.choices && data.choices[0] && data.choices[0].message
      ? data.choices[0].message.content
      : '';
  return extractJSON(content);
}

/* ========================== 知识树生成 ========================== */

function normalizeTree(obj) {
  const out = obj && typeof obj === 'object' ? obj : {};
  const tree = Array.isArray(out.tree) ? out.tree : [];

  const walk = (nodes, depth) =>
    (Array.isArray(nodes) ? nodes : [])
      .filter((n) => n && (n.title || n.name))
      .slice(0, 8)
      .map((n, i) => ({
        id: `${depth}-${i}`,
        title: String(n.title || n.name).slice(0, 60),
        summary: n.summary ? String(n.summary).slice(0, 200) : '',
        points: (Array.isArray(n.points) ? n.points : [])
          .slice(0, 8)
          .map((p) => String(p).slice(0, 80)),
        children: depth < 3 ? walk(n.children, depth + 1) : [],
      }));

  return {
    title: String(out.title || '未命名材料').slice(0, 40),
    summary: String(out.summary || '').slice(0, 600),
    tree: walk(tree, 0),
    concepts: (Array.isArray(out.concepts) ? out.concepts : []).slice(0, 25).map((c) => ({
      name: String((c && (c.name || c.term)) || '').slice(0, 40),
      definition: String((c && (c.definition || c.desc)) || '').slice(0, 200),
      difficulty: String((c && c.difficulty) || '基础').slice(0, 8),
    })),
    questions: (Array.isArray(out.questions) ? out.questions : []).slice(0, 20).map((q) => ({
      q: String((q && (q.q || q.question)) || '').slice(0, 200),
      a: String((q && (q.a || q.answer)) || '').slice(0, 400),
      level: String((q && q.level) || '基础').slice(0, 8),
    })),
  };
}

function splitChunks(text, size) {
  const paragraphs = text.split(/\n{2,}/);
  const chunks = [];
  let cur = '';
  for (const p of paragraphs) {
    if ((cur + '\n\n' + p).length > size && cur) {
      chunks.push(cur);
      cur = p;
    } else {
      cur = cur ? cur + '\n\n' + p : p;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

/**
 * 生成知识树。短文本一次到位；长文本走 map-reduce（分片提要点 → 合并成树）。
 */
async function buildKnowledgeTree(input) {
  const { text, fileName, sourceType, pages } = input;
  const head = `材料文件名：${fileName || '未命名'}\n材料类型：${sourceType}\n`;

  if (text.length <= CONFIG.syncTextLimit) {
    const obj = await chatJSON(
      `${head}\n请把下面的材料整理成知识树并输出 JSON：\n\n<<<材料开始>>>\n${text}\n<<<材料结束>>>`,
      { maxTokens: 3500 }
    );
    return finishTree(obj, { sourceType, pages, chars: text.length, chunks: 1 });
  }

  // 长文档：先分片抽取，再合并
  const chunks = splitChunks(text, CONFIG.chunkSize).slice(0, CONFIG.maxChunks);
  const outlines = [];

  for (let i = 0; i < chunks.length; i++) {
    const partial = await chatJSON(
      `${head}\n这是整份材料的第 ${i + 1}/${chunks.length} 段。请只针对本段抽取结构化要点。\n` +
        `输出 JSON：{"topic":"本段主题","points":["要点"],"concepts":[{"name":"","definition":""}]}\n\n` +
        `<<<材料开始>>>\n${chunks[i]}\n<<<材料结束>>>`,
      { maxTokens: 1500, system: '你是学习材料的结构化抽取引擎，只输出 JSON，不要输出任何解释。' }
    );
    outlines.push(partial);
    await sleep(120); // 轻微间隔，避免触发限流
  }

  const merged = await chatJSON(
    `${head}\n下面是同一份材料各段落抽取出的要点（JSON 数组）。` +
      `请把它们合并成一棵完整的知识树，去重、归并同类、按逻辑层级重排，输出最终 JSON。\n\n` +
      `${JSON.stringify(outlines).slice(0, 40000)}`,
    { maxTokens: 4000 }
  );

  return finishTree(merged, {
    sourceType,
    pages,
    chars: text.length,
    chunks: chunks.length,
    truncated: text.length > CONFIG.chunkSize * chunks.length,
  });
}

function finishTree(obj, meta) {
  const tree = normalizeTree(obj);
  tree.meta = Object.assign({ generatedAt: now() }, meta);
  if (!tree.tree.length) {
    throw new AppError(422, '大模型没能从材料里提炼出知识点，换一份更完整的材料再试');
  }
  return tree;
}

/* ========================== 任务编排 ========================== */

async function createTask(fileID, fileName, ext) {
  const taskId = uuid();
  await dbCreate(taskId, {
    fileID,
    fileName: fileName || '',
    ext,
    status: 'pending',
    createdAt: now(),
    updatedAt: now(),
  });
  return taskId;
}

/**
 * 异步自调用：用 SCF 的 InvocationType=Event 触发本函数跑重活。
 * 这样 HTTP 请求可以立刻返回 taskId，前端轮询拿结果，彻底规避超时。
 */
async function invokeWorkerAsync(taskId) {
  let tencentcloud;
  try {
    tencentcloud = require('tencentcloud-sdk-nodejs-scf');
  } catch (e) {
    throw new Error('未安装 tencentcloud-sdk-nodejs-scf');
  }
  const credential = tcCredential();
  if (!credential) throw new Error('拿不到腾讯云临时密钥');

  const ScfClient = tencentcloud.scf.v20180416.Client;
  const client = new ScfClient({
    credential,
    region: CONFIG.region,
    profile: { httpProfile: { endpoint: 'scf.tencentcloudapi.com', reqTimeout: 15 } },
  });

  await client.Invoke({
    FunctionName: CONFIG.functionName,
    InvocationType: 'Event', // ← 异步触发，函数超时可以配到 900s
    ClientContext: JSON.stringify({ kind: 'worker', taskId }),
  });
}

/**
 * 真正干重活的地方（异步 worker 与同步兜底共用）
 */
async function processTask(taskId) {
  await dbPatch(taskId, { status: 'running', updatedAt: now() });
  const startedAt = now();

  try {
    const task = await dbGet(taskId);
    if (!task) throw new AppError(404, '任务不存在');

    const buffer = await downloadFromStorage(task.fileID);
    await dbPatch(taskId, { status: 'extracting', bytes: buffer.length, updatedAt: now() });

    const extracted = await extractText(buffer, task.ext, task.fileName);
    await dbPatch(taskId, {
      status: 'thinking',
      chars: extracted.text.length,
      pages: extracted.pages || 0,
      updatedAt: now(),
    });

    const tree = await buildKnowledgeTree({
      text: extracted.text,
      fileName: task.fileName,
      sourceType: extracted.sourceType,
      pages: extracted.pages,
    });

    await dbPatch(taskId, {
      status: 'done',
      result: tree,
      costMs: now() - startedAt,
      updatedAt: now(),
    });
    return tree;
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    await dbPatch(taskId, {
      status: 'error',
      error: message,
      costMs: now() - startedAt,
      updatedAt: now(),
    });
    throw err;
  }
}

/* ========================== HTTP 处理器 ========================== */

async function handleParse(event, body) {
  // 兜底驱动模式：前端发现任务一直 pending，可以带 run:true 再打一次
  if (body && body.run && body.taskId) {
    const tree = await processTask(body.taskId);
    return ok(event, { taskId: body.taskId, status: 'done', result: tree });
  }

  const fileID = body && body.fileID;
  if (!fileID || !/^cloud:\/\//.test(fileID)) {
    throw new AppError(400, 'fileID 缺失或格式不对（应以 cloud:// 开头）');
  }
  const fileName = String(body.fileName || '');
  const ext = extOf(fileName) || extOf(fileID);
  if (!ext) throw new AppError(400, '无法判断文件类型，请传 fileName');

  const mode = body.mode === 'sync' || body.mode === 'async' ? body.mode : 'auto';
  const taskId = await createTask(fileID, fileName, ext);

  // ① 先同步抽文本（快，1-3 秒），这样能判断要不要走异步
  let extracted;
  try {
    const buffer = await downloadFromStorage(fileID);
    await dbPatch(taskId, { status: 'extracting', bytes: buffer.length, updatedAt: now() });
    extracted = await extractText(buffer, ext, fileName);
    await dbPatch(taskId, { chars: extracted.text.length, updatedAt: now() });
  } catch (err) {
    await dbPatch(taskId, {
      status: 'error',
      error: err.message || String(err),
      updatedAt: now(),
    });
    throw err;
  }

  // mode 显式指定时以调用方为准；auto 则按正文字数判断
  const needAsync =
    mode === 'async'
      ? true
      : mode === 'sync'
        ? false
        : extracted.text.length > CONFIG.syncTextLimit;

  // ② 短任务：直接算完返回
  if (!needAsync) {
    const tree = await buildKnowledgeTree({
      text: extracted.text,
      fileName,
      sourceType: extracted.sourceType,
      pages: extracted.pages,
    });
    await dbPatch(taskId, {
      status: 'done',
      result: tree,
      chars: extracted.text.length,
      pages: extracted.pages || 0,
      sourceType: extracted.sourceType,
      updatedAt: now(),
    });
    return ok(event, { taskId, status: 'done', result: tree, sync: true });
  }

  // ③ 长任务：丢给异步 worker，立刻返回 taskId
  await dbPatch(taskId, {
    status: 'queued',
    chars: extracted.text.length,
    updatedAt: now(),
  });

  try {
    await invokeWorkerAsync(taskId);
    return ok(event, { taskId, status: 'queued', chars: extracted.text.length }, 202);
  } catch (e) {
    // 自调用失败（权限/依赖缺失）→ 在本请求里硬算，前端轮询照样能拿到结果
    console.warn('[knowseq] 异步触发失败，降级为同步执行：', e.message);
    await dbPatch(taskId, { asyncFallback: String(e.message || e), updatedAt: now() });
    const tree = await processTask(taskId);
    return ok(event, { taskId, status: 'done', result: tree, sync: true, degraded: true });
  }
}

async function handleTask(event, query) {
  const id = (query && (query.id || query.taskId)) || '';
  if (!id) throw new AppError(400, '缺少 id 参数');
  const task = await dbGet(id);
  if (!task) throw new AppError(404, '任务不存在（或已过期清理）');

  const payload = {
    taskId: task._id,
    status: task.status,
    fileName: task.fileName,
    chars: task.chars || 0,
    pages: task.pages || 0,
    costMs: task.costMs || 0,
    updatedAt: task.updatedAt || 0,
  };
  if (task.status === 'done') payload.result = task.result;
  if (task.status === 'error') payload.error = task.error;
  return ok(event, payload);
}

/* ========================== 入口 ========================== */

exports.main = async (event, context) => {
  // ① 异步 worker（SCF Event 调用没有 httpMethod）
  if (event && event.kind === 'worker' && event.taskId) {
    try {
      await processTask(event.taskId);
      return { ok: true, taskId: event.taskId };
    } catch (e) {
      console.error('[knowseq] worker 失败', event.taskId, e);
      return { ok: false, error: e.message || String(e) };
    }
  }

  // ② HTTP 请求
  const method = String(event.httpMethod || 'GET').toUpperCase();
  const path = String(event.path || event.rawPath || '/');
  const query = event.queryStringParameters || {};

  try {
    if (method === 'OPTIONS') {
      return { statusCode: 204, headers: corsHeaders(event), body: '' };
    }

    if (method === 'GET') {
      if (/\/task(\/|$)/i.test(path) || query.id || query.taskId) {
        return await handleTask(event, query);
      }
      // 健康检查
      return ok(event, {
        service: 'knowseq',
        status: 'alive',
        model: CONFIG.model,
        time: new Date().toISOString(),
        routes: ['POST /api/parse', 'GET /api/task?id='],
      });
    }

    if (method === 'POST') {
      const body = parseBody(event);
      if (/\/task(\/|$)/i.test(path)) return await handleTask(event, body);
      return await handleParse(event, body);
    }

    throw new AppError(405, '不支持的请求方法：' + method);
  } catch (err) {
    const status = err instanceof AppError ? err.status : 500;
    if (status >= 500) console.error('[knowseq] 处理失败', err);
    return fail(event, status, err.message || String(err), err.extra);
  }
};
