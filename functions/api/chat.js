/**
 * EdgeOne Pages Function · DeepSeek 流式代理
 * ------------------------------------------------------------------
 * 路由：POST /api/chat        （文件路径：functions/api/chat.js）
 * 环境变量：DEEPSEEK_API_KEY  （在 Pages 控制台 → 设置 → 环境变量里配置）
 *
 * 作用：
 *   1. 把 API Key 留在边缘节点上，前端页面永远看不到它；
 *   2. 把 DeepSeek 的 SSE 流原样透传给浏览器，前端才能做打字机效果；
 *   3. 固定模型、限制长度、附带 CORS，防止被当成免费网关乱用。
 *
 * 请求体（前端发来的）：
 *   { "messages": [ {"role":"system","content":"..."}, {"role":"user","content":"..."} ] }
 * 响应：
 *   Content-Type: text/event-stream   （DeepSeek 原始 SSE，逐块 flush）
 * ------------------------------------------------------------------
 */

/** 模型：DeepSeek OpenAI 兼容接口的模型 ID */
const MODEL = 'deepseek-v4-pro';

/** DeepSeek OpenAI 兼容 Base URL（不要带 /v1，官方就是根路径 + /chat/completions） */
const BASE_URL = 'https://api.deepseek.com';
const CHAT_PATH = '/chat/completions';

/** 思考模式：数字分身要"秒回 + 口语化"，关掉更合适；想让它先想再答就改成 true */
const THINKING = false;

/** 输出上限：System Prompt 要求 2-4 句话，400 足够，也避免被刷长文 */
const MAX_TOKENS = 400;

/** 输入侧护栏 */
const MAX_MESSAGES = 25;      // 消息条数上限
const MAX_ONE_CHARS = 4000;   // 单条内容字数上限
const MAX_TOTAL_CHARS = 8000; // 全部内容字数上限

/** 软限流（单实例内存计数，best-effort；真正的限流请用 EdgeOne WAF 速率规则） */
const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT = 20;
const hits = new Map(); // ip -> {count, reset}

/* ------------------------------------------------------------------ 工具 */

function corsHeaders(origin, allowList) {
  const allowAll = allowList.indexOf('*') > -1;
  const ok = allowAll || (origin && allowList.indexOf(origin) > -1);
  const h = {
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
  if (ok) h['Access-Control-Allow-Origin'] = allowAll ? '*' : origin;
  return h;
}

function json(status, body, extra) {
  return new Response(JSON.stringify(body), {
    status,
    headers: Object.assign(
      { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
      extra || {}
    ),
  });
}

function clientIp(request) {
  const h = request.headers;
  return (
    h.get('cf-connecting-ip') ||
    h.get('x-real-ip') ||
    (h.get('x-forwarded-for') || '').split(',')[0].trim() ||
    'unknown'
  );
}

function tooFast(ip) {
  const now = Date.now();
  const rec = hits.get(ip);
  if (!rec || now > rec.reset) {
    hits.set(ip, { count: 1, reset: now + RATE_WINDOW_MS });
    if (hits.size > 5000) hits.clear(); // 防止内存无限增长
    return false;
  }
  rec.count += 1;
  return rec.count > RATE_LIMIT;
}

/** 把前端传来的 messages 清洗成上游能接受的样子 */
function sanitizeMessages(input) {
  if (!Array.isArray(input) || input.length === 0) {
    return { error: 'messages 必须是非空数组' };
  }
  if (input.length > MAX_MESSAGES) {
    return { error: '对话太长了，刷新页面重新开始吧' };
  }

  const out = [];
  let total = 0;

  for (const m of input) {
    if (!m || typeof m !== 'object') return { error: '消息格式不对' };
    const role = m.role;
    if (role !== 'system' && role !== 'user' && role !== 'assistant') {
      return { error: '不支持的消息角色：' + String(role) };
    }
    const content = typeof m.content === 'string' ? m.content.trim() : '';
    if (!content) continue;
    if (content.length > MAX_ONE_CHARS) return { error: '单条消息太长了' };
    total += content.length;
    if (total > MAX_TOTAL_CHARS) return { error: '对话内容过长，刷新页面重新开始吧' };
    out.push({ role, content });
  }

  if (!out.length) return { error: '没有可发送的内容' };
  if (out[out.length - 1].role !== 'user') return { error: '最后一条消息必须来自用户' };

  // 只保留第一条 system（System Prompt 常量），后面混进来的 system 一律丢弃
  const firstSystem = out[0].role === 'system' ? out[0] : null;
  const rest = out.filter((m, i) => (firstSystem ? i > 0 : true) && m.role !== 'system');
  return { messages: firstSystem ? [firstSystem].concat(rest) : rest };
}

/** 上游错误 → 人话 */
function upstreamHint(status, raw) {
  const s = String(raw || '');
  if (status === 401) return 'API Key 无效或已过期（检查 DEEPSEEK_API_KEY）';
  if (status === 402) return 'DeepSeek 账户余额不足';
  if (status === 429) return '请求太频繁了，稍等几秒再问';
  if (status === 400 && /model/i.test(s)) return '模型名不被接受，检查 MODEL 常量';
  if (status >= 500) return 'DeepSeek 服务端暂时不可用';
  return '上游返回 ' + status;
}

/* ------------------------------------------------------------------ 处理 */

export async function onRequestPost(context) {
  const { request, env } = context;
  const allowList = String((env && env.ALLOWED_ORIGINS) || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const cors = corsHeaders(request.headers.get('origin') || '', allowList);

  // 1) 环境变量
  const apiKey = env && env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    return json(500, { error: '服务端未配置 DEEPSEEK_API_KEY' }, cors);
  }

  // 2) 软限流
  if (tooFast(clientIp(request))) {
    return json(429, { error: '问得有点快，休息一下再试～' }, cors);
  }

  // 3) 解析与校验
  let payload;
  try {
    payload = await request.json();
  } catch (e) {
    return json(400, { error: '请求体不是合法 JSON' }, cors);
  }

  const checked = sanitizeMessages(payload && payload.messages);
  if (checked.error) return json(400, { error: checked.error }, cors);

  // 4) 转发到 DeepSeek（模型在这里固定，前端传什么都不作数）
  const body = {
    model: MODEL,
    messages: checked.messages,
    stream: true,
    thinking: { type: THINKING ? 'enabled' : 'disabled' },
    max_tokens: MAX_TOKENS,
  };
  // 关掉思考模式时 temperature 才生效；开思考模式就别传了
  if (!THINKING) body.temperature = 0.8;

  let upstream;
  try {
    upstream = await fetch(BASE_URL + CHAT_PATH, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + apiKey,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
    });
  } catch (e) {
    return json(502, { error: '连接 DeepSeek 失败：' + String((e && e.message) || e) }, cors);
  }

  // 5) 上游报错：把原因带回来（但绝不带上 Key）
  if (!upstream.ok) {
    let raw = '';
    try {
      raw = await upstream.text();
    } catch (e) {
      /* ignore */
    }
    return json(
      upstream.status,
      {
        error: upstreamHint(upstream.status, raw),
        status: upstream.status,
        detail: raw.slice(0, 300),
      },
      cors
    );
  }

  // 6) 原样透传 SSE 流
  return new Response(upstream.body, {
    status: 200,
    headers: Object.assign({}, cors, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no', // 防止中间层缓冲，保证逐字到达
    }),
  });
}

/** 跨域预检：前端带 Content-Type: application/json 会先发 OPTIONS */
export async function onRequestOptions(context) {
  const { request, env } = context;
  const allowList = String((env && env.ALLOWED_ORIGINS) || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return new Response(null, {
    status: 204,
    headers: corsHeaders(request.headers.get('origin') || '', allowList),
  });
}

/** 其它方法统一 405（同时方便浏览器直接打开检查是否部署成功） */
export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === 'OPTIONS') return onRequestOptions(context);
  if (request.method === 'POST') return onRequestPost(context);

  const allowList = String((env && env.ALLOWED_ORIGINS) || '*')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return json(
    405,
    { error: 'Method Not Allowed', hint: '请用 POST 调用 /api/chat' },
    corsHeaders(request.headers.get('origin') || '', allowList)
  );
}
