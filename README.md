# KnowSeq（知识检索）· CloudBase 迁移包

```
cloudbase/
├── functions/knowseq/
│   ├── index.js          ← 云函数：取文件 → 抽文本/OCR → DeepSeek → 知识树（同步 + 异步双通道）
│   └── package.json      ← 依赖清单（pdf-parse / node-sdk / SCF / OCR）
├── web/
│   ├── knowseq-cloudbase.js  ← 前端接入层：上传云存储 + 调云函数 + 轮询（ESM，可被 Next/Vite 直接 import）
│   └── example.html          ← 零依赖自测页：先跑通链路，再去改业务代码
└── tests/
    └── smoke.js          ← 本地冒烟测试（内存桩，30 条断言，不需要装依赖）
```

环境：`late-gecko-d7g95fuete4927ecb`（下文用 `<ENV>` 代指）

---

## 0. 整体流程（先对齐认知）

```
浏览器                          云函数 knowseq                    外部
──────                          ───────────────                  ─────
1. upload(云存储) ─────────────► 拿到 fileID
2. POST /api/parse {fileID} ───► 下载文件 → 抽文本(pdf/txt)
                                  ├─ 文本 ≤ 12000 字 → 调 DeepSeek → 直接返回知识树
                                  └─ 文本更长 → 写库(status=queued) → 异步触发自己 → 立刻返回 taskId
3. GET /api/task?id=xxx ───────► 读库返回 status/result（前端 1.2s→4s 退避轮询）
                                                    ↘ DeepSeek /chat/completions（服务端持有 Key）
```

为什么这么设计：**HTTP 网关的同步请求要等函数跑完**，而 100 页 PDF 的抽文本 + 大模型生成很容易破 60s。
所以「短任务直返、长任务进库 + 异步自调用（`InvocationType=Event`，函数超时可配到 900s）」，
前端只认一个 taskId，轮询拿结果——彻底绕开超时。

任务状态机：`pending → extracting → queued → running → thinking → done | error`

---

## 第一步：关于「鼠标点击翻页」

我把 KnowSeq 源码翻了一遍（`components/` 17 个组件、`app/api/` 11 个路由、`lib/` 17 个模块）：

- 全局监听只有两处，都是**键盘 Esc**：`components/Lightbox.tsx:19`、`components/Modal.tsx:38`
- `Lightbox` 的 `onClick` 是「点遮罩关闭」，内容区都 `stopPropagation` 了，**不是翻页**
- 全项目搜 `nextPage / setPage / 下一页` 只命中课件分页的**按钮**文案，没有「点空白翻页」

**所以 KnowSeq 里没有这个逻辑。** 唯一存在「鼠标点一下页面就翻页」的是你的**个人主页**
（`E:\个人主页\index.html`）——之前那个 `pointerup → DW.next(1)` 的翻页引擎。我已经按你的要求删掉了：

```js
// 改前
window.addEventListener('pointerup', e => {
  if(Math.hypot(e.clientX - dX, e.clientY - dY) > 8) return;
  if(performance.now() - dT > 700) return;
  burst(e.clientX, e.clientY);
  if(!isInteractive(e.target)) nextPage();     // ← 点空白就翻页
});

// 改后（只留点击流星特效）
window.addEventListener('pointerup', e => {
  if(Math.hypot(e.clientX - dX, e.clientY - dY) > 8) return;
  if(performance.now() - dT > 700) return;
  burst(e.clientX, e.clientY);                 // 不再翻页
});
```

同时删掉了随之无用的 `nextPage()`、`KEEP`、`isInteractive()`。备份：`index.backup-20261205-055850.html`。

> 如果你说的是**另一个部署版本**（不是 `E:\deepwork\.deepworks\tmp\KnowSeq` 这套 Next.js 源码），
> 在那个项目里按这三个关键词搜，10 秒就能定位，然后删掉那行调用即可：
> `onClick` + `nextPage` / `setPage` / `scrollTo(0, pageY)`；或者搜 `wheel` / `pointerup` 找全局监听。

---

## 第二步：前端接入（上传 + 调用 + 轮询）

### 2.1 引入 SDK

**方式 A：npm（推荐，你的 Next.js / Vite 项目直接用）**

```bash
npm i @cloudbase/js-sdk
```

```js
import cloudbase from '@cloudbase/js-sdk';

const app = cloudbase.init({
  env: 'late-gecko-d7g95fuete4927ecb',
  region: 'ap-shanghai',                 // ⚠️ 必须和控制台「环境 → 地域」一致
  accessKey: 'YOUR_PUBLISHABLE_KEY',     // 控制台 → API Key 配置（可公开，非密钥）
  timeout: 20000,
});
```

**方式 B：纯 HTML 用 CDN 全量包**（腾讯自己的域名，国内可达）

```html
<script src="https://static.cloudbase.net/cloudbase-js-sdk/3.11.2/cloudbase.full.js"></script>
<script>
  const app = cloudbase.init({ env: 'late-gecko-d7g95fuete4927ecb', accessKey: 'YOUR_PUBLISHABLE_KEY' });
</script>
```

> `Publishable Key` 不是 SecretKey：它只代表「匿名角色」，可以放在前端。
> 但它 **只能生成一次、长期有效、不能删除**，生成后请立刻保存。

### 2.2 上传到云存储拿 fileID

```js
const storage = app.storage.from();              // v3 传统模式：内置云存储
const cloudPath = `knowseq/20261205/${Date.now()}-${file.name}`;

const { data, error } = await storage.upload(cloudPath, file, {
  contentType: file.type || 'application/octet-stream',
});
if (error) throw new Error(error.message);

const fileID = data.id;        // ← cloud://xxx.xxx/knowseq/.../xxx.pdf
```

v2 老写法（能用，但新代码建议用上面的）：

```js
const { fileID } = await app.uploadFile({ cloudPath, filePath: file });
```

> 传统 `upload()` 没有进度回调（单请求）。要真实进度条得走 `createSignedUploadUrl()` + XHR，
> 或者改用 PG 模式的 `uploadResumable({onProgress})`。示例页里用的是「上传中…」的定性提示。

### 2.3 调云函数 + 同步返回 / 异步轮询

```js
// 提交
const res = await fetch('/api/parse', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ fileID, fileName: file.name, mode: 'auto' }),
});
const data = await res.json();
if (data.ok === false) throw new Error(data.error);

// ① 短任务：直接就有结果
if (data.result) return data.result;

// ② 长任务：拿 taskId 轮询（1.2s 起，×1.4 退避，封顶 4s，最长 5 分钟）
let delay = 1200;
const started = Date.now();
while (Date.now() - started < 5 * 60 * 1000) {
  await new Promise(r => setTimeout(r, delay));
  delay = Math.min(Math.round(delay * 1.4), 4000);

  const t = await (await fetch(`/api/task?id=${data.taskId}`)).json();
  if (t.status === 'done') return t.result;
  if (t.status === 'error') throw new Error(t.error);
}
throw new Error('解析超时');
```

轮询间隔为什么这么定：抽文本 + 大模型首 token 一般 3–10s，1.2s 起步能在 5s 内就拿到第一次结果；
随任务变久逐步退避到 4s，避免 30 次/分钟的无效请求打满 HTTP 网关限频。

**上面全部封装好了**：`web/knowseq-cloudbase.js` 导出 `uploadToCloud / parseFile / getTask / waitForTask / runPipeline`，
一行搞定：

```js
import { runPipeline, CLOUD } from '@/lib/knowseq-cloudbase';

CLOUD.publishableKey = 'YOUR_PUBLISHABLE_KEY';   // 或直接改文件里的常量

const tree = await runPipeline(file, {
  onStep: ({ phase, task }) => {
    // uploading → uploaded → parsing → queued → running/thinking → done
    setStatus(phase);
  },
});
```

Next.js 里注意两点：这个模块只能在**客户端组件**里 import（`'use client'`）；并且要关掉 API 路由做纯静态导出时，
`next.config.mjs` 加 `output: 'export'`，把 `app/api/**` 删掉/移出构建。

### 2.4 先自测再改业务代码

`web/example.html` 是个纯静态自测页：填 Publishable Key → 选文件 → 点开始，会打印每一步状态和最终知识树。
建议先把它传到静态托管跑通，再去改 KnowSeq 的业务组件。

---

## 第三步：云函数部署

### 3.1 依赖

`functions/knowseq/package.json` 已写好：

| 包 | 作用 | 必需 |
| --- | --- | --- |
| `@cloudbase/node-sdk` | 云存储 `downloadFile` + 云数据库 `database()` | ✅ |
| `pdf-parse@1.1.1` | PDF 抽文字（`require('pdf-parse/lib/pdf-parse.js')` 绕过它的调试分支） | ✅ |
| `tencentcloud-sdk-nodejs-scf` | 异步自调用 `Invoke({InvocationType:'Event'})` | ✅（缺了会自动降级同步） |
| `tencentcloud-sdk-nodejs-ocr` | 图片 OCR（`GeneralAccurateOCR`） | 可选（缺了图片任务会返回提示） |

代码里对 OCR / SCF 两个包都做了 `try{ require }catch{}`，**少装哪个都能正常启动**，只是对应能力降级。

> 想换 OCR 方案：也可以把图片先交给大模型视觉能力，但 `deepseek-v4-pro` 不支持 Vision
> （`deepseek-flash` 支持）。所以这里用腾讯云 OCR，一次调用约 0.0x 元，走内网。

### 3.2 上传代码（三种方式，任选）

**A. 控制台 zip 上传（最稳）**

```bash
cd cloudbase/functions/knowseq
npm install --omit=dev        # 生成 node_modules（Node 18 环境，x64 Linux 依赖无二进制风险）
# 把 index.js / package.json / package-lock.json / node_modules 打成 zip
```
然后：控制台 → 云函数 → 新建/上传函数 → 选 zip → 运行环境 **Nodejs18.15**。

**B. CLI**

```bash
npm i -g @cloudbase/cli
tcb login
tcb fn deploy knowseq --dir ./cloudbase/functions/knowseq
```

**C. 在线编辑器**：只适合先跑通（`node_modules` 装不了 `pdf-parse`，PDF 会失败；txt/图片路径可用）。

### 3.3 ⚠️ 函数类型必须是「普通事件函数」

云开发控制台建函数时有两种形态：

| 类型 | 运行环境注入 `TENCENTCLOUD_SECRETID/KEY` | 本项目 |
| --- | --- | --- |
| **普通事件函数**（默认） | ✅ 有（临时密钥） | **用这个** |
| Web 函数（HTTP 服务，监听端口） | ❌ **不注入** | 不要用 |

官方文档明确写了：Web 云函数里 SDK 会报 `getCredential failed / secretId or secretKey not found`。
本函数依赖「事件函数 + HTTP 网关路由」这套组合，别选错。

### 3.4 建议的函数参数

| 项 | 建议值 | 原因 |
| --- | --- | --- |
| 运行环境 | Nodejs18.15 / Nodejs20 | 代码用了全局 `fetch` 与 `crypto.randomUUID()` |
| 内存 | 512 MB（PDF 大文件给 1024 MB） | pdf-parse 吃内存 |
| 超时时间 | **300 s** | 同步路径 + 异步 worker 共用这一个配置 |

---

## 第四步：控制台配置（这四件事，照做即可）

### 4.1 HTTP 网关：给云函数开公网访问

入口：<https://tcb.cloud.tencent.com/dev?#/env/http-access>（2026 年 6 月起「HTTP 访问服务」已改名 **HTTP 网关**）

1. **路由管理 → 新建**
   - 域名：先选「默认域名」（形如 `<ENV>.ap-shanghai.app.tcloudbase.com`）
   - 触发路径：`/api`
   - 关联资源类型：**云函数**
   - 具体实例：`knowseq`
   - 版本：`$LATEST`
2. **跨域设置**：把静态托管的域名加进白名单（如果前端和网关同域可跳过）
   - 若前后端同域（推荐）：再建一条路由，域名选**静态托管的域名**、路径 `/api`，这样浏览器请求 `/api/parse` 就是同源，无 CORS
3. **公网访问控制**：环境级开关，确认是「开启」状态（在「访问来源控制」里）
4. 验证：浏览器直接打开 `https://<域名>/api/parse`，返回：

```json
{"ok":true,"service":"knowseq","status":"alive","model":"deepseek-v4-pro", ...}
```

> 默认域名只用于开发测试，浏览器直连会出现「访问提示中间页」，**生产环境要绑已备案的自定义域名**。

### 4.2 超时时间

控制台 → 云函数 → `knowseq` → **函数配置**（有的版本叫「版本与配置」）→ 超时时间：

- 范围 **1 ~ 900 秒**，默认 3 秒（太短，PDF 一定超时）
- 本项目设 **300 秒**：短任务几秒返回；长任务在异步 worker 里有 300s 预算，够处理 100+ 页
- 内存顺手调到 512 MB

改完点「保存」并**重新部署一次**才生效。

### 4.3 环境变量 `DEEPSEEK_API_KEY`

控制台 → 云函数 → `knowseq` → **函数配置 → 环境变量 → 新增**：

| Key | Value | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | `sk-xxxxxxxx` | 必填，勾选「加密」 |
| `DEEPSEEK_MODEL` | `deepseek-v4-pro` | 选填 |
| `SYNC_TEXT_LIMIT` | `12000` | 选填，≤ 该字数同步返回 |
| `MAX_FILE_BYTES` | `20971520` | 选填，20MB |
| `SCF_FUNCTION_NAME` | `knowseq` | 选填，异步自调用用；函数名不一致时必须改 |
| `TCB_REGION` | `ap-shanghai` | 选填，和环境地域一致 |

**改完必须重新部署**，旧实例不会读新变量。

> 🔴 两个提醒：
> 1. 你贴给我的那个 Key 是 **UUID 形式**（`xxxxxxxx-xxxx-...`），而 **DeepSeek 的 Key 是 `sk-` 开头**。
>    如果调用返回 401，去 <https://platform.deepseek.com/api_keys> 重新生成一把。
> 2. 那把 Key 已经出现在聊天记录里，**建议直接吊销重发**，只配进环境变量（本仓库任何文件里都没有它）。

### 4.4 云存储安全规则（允许上传 + 限制大小）

控制台 → 云存储 → **权限设置 → 自定义安全规则**：

```json
{
  "read": "auth != null",
  "write": "auth != null && resource.size <= 20971520 && /^knowseq\\//.test(resource.path)"
}
```

含义：登录态（Publishable Key 即匿名角色，`auth != null` 成立）可读写；单文件 ≤ 20MB；
只允许写 `knowseq/` 目录。

三点注意：

1. 改完规则 **1–3 分钟**才生效。
2. 安全规则**不支持取反**，所以只能白名单式列出目录（上面用 `^knowseq\/`）。
3. 如果控制台提示 `resource.size` 不被识别（部分老环境），退化成：

```json
{ "read": "auth != null", "write": "auth != null && /^knowseq\\//.test(resource.path)" }
```

   真正的体积兜底在云函数里：`index.js` 的 `MAX_FILE_BYTES` 会在下载后二次校验，超限直接 413。

另外，v3 SDK 走的是云存储 HTTP API，去 **身份认证 → 权限控制 → 策略管理** 确认
`StoragesHttpApiAllow` 对「注册用户 / 匿名」是放开的，否则前端上传会 403。

### 4.5 云数据库集合

新建集合 `knowseq_tasks`（本函数会自动写入，但集合要先存在）：

- 权限：**仅管理端可读写**（`{"read": false, "write": false}`）——前端一律通过云函数访问，不直连数据库
- 建议加个 TTL/定时清理：任务表会把知识树 JSON 一起存进去，长期不清理会涨。可以加一个每天跑一次的
  定时触发器云函数删掉 7 天前的记录（需要的话我给你写）。

---

## 安全与成本

- **Key**：只在云函数环境变量里，前端只有 Publishable Key。前端代码里搜 `sk-` 应该为 0。
- **限频**：HTTP 网关 → 路由 → 限频设置，建议 `/api/parse` 单 IP 5 次/分钟、总 QPS 20。
- **文件**：默认不删上传的原文件（需要保留原件复核）。想省存储就在 `processTask` 成功后加
  `app.deleteFile({ fileList: [task.fileID] })`。
- **成本**：主要就是 DeepSeek token。20 页 PDF ≈ 1.2 万字 ≈ 一次 1.5 万 token 输入 + 3 千输出，
  `deepseek-v4-pro` 峰时约 1.32 美元/百万输入 token，也就是**一次几分钱**。云函数调用与存储基本可忽略。

---

## 排错对照表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 前端上传 403 / `Permission denied` | 存储安全规则或 `StoragesHttpApiAllow` 策略 | 见 4.4 |
| 云函数报 `getCredential failed` | 建成了 **Web 函数** | 重建为普通事件函数（3.3） |
| 打开 `/api/parse` 返回 404 无路由 | HTTP 网关没配路由，或路径不是前缀 | 路径配 `/api`（前缀匹配，`/api/parse` 会命中） |
| 返回 500「缺少 DEEPSEEK_API_KEY」 | 环境变量没配 / 没重新部署 | 4.3 |
| 返回 401（API Key 无效） | Key 写错或不是 `sk-` 开头 | 重新生成 |
| 返回 422「PDF 没有可提取的文字」 | 扫描件 | 改用图片走 OCR |
| 返回 422「OCR 没有识别出文字」 | 没装 `tencentcloud-sdk-nodejs-ocr` 或没权限 | `npm i` 后重传，或换图片更清晰的版本 |
| 返回 502「大模型没有返回合法 JSON」 | 输出被 max_tokens 截断 | 调小 `SYNC_TEXT_LIMIT`，或把 `maxTokens` 调大 |
| 前端一直 `queued` 不动 | 异步自调用失败（缺 SCF 包/权限） | 看函数日志里的 `异步触发失败`；也可用兜底：`POST /api/parse {taskId, run:true}` 手动驱动 |
| 前端 CORS 报错 | 跨域白名单没加 / 路由没开跨域 | 4.1 第 2 点 |

---

## 本地自测

```bash
node tests/smoke.js
```

用内存版 `@cloudbase/node-sdk` 桩 + `fetch` 桩，覆盖 30 条断言：健康检查、OPTIONS 预检、
fileID 校验、文件不存在、短文本同步返回、任务查询、404、不支持类型、长文本分片 + 降级、
worker 入口、worker 失败回写、缺 Key 文案。**改完代码先跑它**，能挡掉大部分低级错误。

```bash
node -e "require('./functions/knowseq/index.js')"   # 需要先 npm i
```

---

## 上线验证清单

- [ ] `/api/parse` 直接打开返回 `"status":"alive"`
- [ ] 用 `web/example.html` 传一个 5 页 PDF → 几秒内出知识树（同步通道）
- [ ] 传一个 50 页 PDF → 返回 taskId，前端轮询 → 最终 done（异步通道）
- [ ] 传一张截图 → OCR 出文字 → 知识树
- [ ] 传一个 25MB 文件 → 前端拦下 / 云函数返回 413（不是白屏）
- [ ] 云函数日志里没有 `getCredential failed`
- [ ] 前端 bundle 里搜 `sk-` → 0 处
- [ ] 任务表 `knowseq_tasks` 里有 `status: done` 的记录
