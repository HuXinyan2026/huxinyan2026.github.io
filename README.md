# 数字分身后端：EdgeOne Pages 边缘函数 · 部署指南

本目录就是 EdgeOne Pages 项目根目录，只做一件事：把 DeepSeek 的流式接口代理出去，
让前端页面在不暴露 `DEEPSEEK_API_KEY` 的前提下拿到 `text/event-stream`。

```
edgeone-pages/
└── functions/
    └── api/
        └── chat.js      →  路由 https://<你的域名>/api/chat   （POST）
```

> 目录名必须是 `functions/`（不是 `edge-functions/`），路由完全由文件名决定，
> 大小写敏感：`functions/api/chat.js` 只匹配 `/api/chat`。

---

## 一、两种部署方式，先选一种

| 方式 | 前端在哪 | 前端里 `TWIN_API` 填什么 | 说明 |
| --- | --- | --- | --- |
| **A（推荐）** | 整站搬到 EdgeOne Pages | `'/api/chat'` | 同域，无跨域、无预检开销，国内访问最快 |
| B | 留在 GitHub Pages | `'https://<项目>.edgeone.app/api/chat'` | 函数已开 CORS，跨域也能用 |

`index.html` 里对应的那几行：

```js
const TWIN_API = (function(){
  return '/api/chat';          // 方式 A
  // return 'https://xxx.edgeone.app/api/chat';   // 方式 B
})();
```

---

## 二、方式 A：整站部署到 EdgeOne Pages（推荐）

1. **复制前端文件**：把 `E:\个人主页\index.html` 复制到本目录根下（与 `functions/` 同级）。
2. 推到 GitHub：新建仓库（例如 `sindy-homepage`），提交 `index.html` + `functions/`。
3. 打开 [EdgeOne 控制台](https://console.cloud.tencent.com/edgeone/pages) → **Pages → 创建项目 → 导入 Git 仓库**，
   选中该仓库。
4. 构建配置：
   - **框架预设**：`无 / No Framework`（纯静态）
   - **构建命令**：留空
   - **输出目录**：`.`（仓库根目录）
   - **根目录**：`/`
5. 点 **开始部署**。完成后会拿到 `https://<hash>.edgeone.app` 之类的域名。
6. 去 **设置 → 环境变量** 添加（见第四节），然后 **重新部署** 一次。
7. 浏览器打开域名，滚到「数字分身」区块直接提问即可。

如果暂时不想搬站，只把函数放上来也完全可以：本目录不部署任何静态文件时，
访问 `/` 会 404，但 `/api/chat` 正常工作 —— 按方式 B 用即可。

---

## 三、方式 B：GitHub Pages + EdgeOne 只做代理

1. 在 EdgeOne Pages 新建一个项目，仓库里只放 `functions/api/chat.js`（可再放一个空白 `index.html`）。
2. 部署完成后记下域名，例如 `https://sindy-twin.edgeone.app`。
3. 回到 `E:\个人主页\index.html`，把 `TWIN_API` 改成：

   ```js
   return 'https://sindy-twin.edgeone.app/api/chat';
   ```

4. 推送 GitHub Pages。
5. 如果还想限制"只允许我的站点调用"，在环境变量里加 `ALLOWED_ORIGINS`（见下节）。

---

## 四、配置环境变量（关键一步）

控制台路径：

> Pages 项目 → **设置 / Settings** → **环境变量 / Environment Variables** → **添加**

| 变量名 | 值 | 是否必填 | 说明 |
| --- | --- | --- | --- |
| `DEEPSEEK_API_KEY` | `sk-xxxxxxxx`（DeepSeek 平台创建） | ✅ 必填 | 建议勾选"加密 / Secret"，加完只显示掩码 |
| `ALLOWED_ORIGINS` | `https://你的用户名.github.io` 或 `*` | 可选 | 逗号分隔多个；不填默认 `*` |

要点：

- 变量名必须一字不差：`DEEPSEEK_API_KEY`。
- **改完环境变量一定要重新部署（Redeploy）**，边缘节点的旧实例不会自动读新值。
- 环境变量只在函数里通过 `context.env.DEEPSEEK_API_KEY` 读取，永远不会下发到浏览器。
- API Key 在 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys) 创建；建议单独建一把
  只用于这个站点的 Key，方便随时吊销。

---

## 五、本地调试（可选，不用每次推到线上）

```powershell
npm i -g edgeone          # 安装 CLI
cd E:\Deepseek\edgeone-pages
edgeone pages init        # 已存在 functions/ 会跳过
edgeone pages link        # 关联线上项目，自动拉取环境变量
edgeone pages dev         # 起本地代理，默认 http://localhost:8088
```

然后浏览器开 `http://localhost:8088/api/chat` 会返回 405 提示 —— 说明路由通了。
前端调试时把 `TWIN_API` 临时改成 `http://localhost:8088/api/chat`。

---

## 六、验证部署是否成功

```powershell
curl.exe -N -X POST "https://<你的域名>/api/chat" `
  -H "Content-Type: application/json" `
  -d '{\"messages\":[{\"role\":\"user\",\"content\":\"你是谁？\"}]}'
```

- ✅ 成功：屏幕上逐字滚出 `data: {"choices":[{"delta":{"content":"我..."}}]}` 这样的行，最后 `data: [DONE]`。
- ❌ `{"error":"服务端未配置 DEEPSEEK_API_KEY"}` → 环境变量没配或没重新部署。
- ❌ `{"error":"API Key 无效或已过期..."}` → Key 写错/被吊销。
- ❌ `{"error":"模型名不被接受，检查 MODEL 常量"}` → 模型 ID 与账号权限不匹配。
- ❌ 浏览器控制台报 CORS → `ALLOWED_ORIGINS` 没包含当前域名（或先填 `*` 排除法）。

---

## 七、代码里的可调参数（`functions/api/chat.js` 顶部）

| 常量 | 默认 | 说明 |
| --- | --- | --- |
| `MODEL` | `'deepseek-v4-pro'` | 模型 ID 由服务端固定，前端传什么都不作数 |
| `THINKING` | `false` | 关掉思考模式 = 秒回、口语化；改成 `true` 会先输出思考再回答（更慢，且 `temperature` 失效） |
| `MAX_TOKENS` | `400` | 输出上限，System Prompt 要求 2-4 句话，够用 |
| `RATE_LIMIT` | `20 次 / 分钟 / IP` | 单实例内存限流，**重启即清零**，只能挡住最粗暴的刷 |

> 真正的限流请在 **EdgeOne → 安全防护 / WAF → 速率限制** 里为 `/api/chat` 配一条规则
> （例如 60 秒内单 IP 超过 30 次则拦截），并在 DeepSeek 平台设置消费上限/告警。

---

## 八、安全清单（上线前逐条过一遍）

- [ ] `index.html` 全文搜 `sk-`，确认没有任何 Key 残留。
- [ ] Key 只存在于 EdgeOne 环境变量，且是"加密"类型。
- [ ] `ALLOWED_ORIGINS` 收敛到自己的域名（不要长期留 `*`）。
- [ ] WAF 速率限制已开，DeepSeek 账户已设预算告警。
- [ ] System Prompt 里的边界话术已在页面上实测：问家庭隐私 / 政治敏感 / 评价同学，
      回答必须统一是"这个问题超出了我的回答范围，我们换个话题吧。"

---

## 九、字体与第三方资源（已全部本地化）

### 现状

| 资源 | 处理方式 | 体积 |
| --- | --- | --- |
| Space Grotesk 400/500/600/700 | **base64 内联**进 `index.html` 的 `<style id="fonts-local">`（Google 给的是可变字体，一份文件覆盖四个字重） | woff2 21.8 KB → base64 29.0 KB |
| Archivo Black 400 | 同上 | woff2 18.2 KB → base64 24.2 KB |
| Noto Sans SC 400/500/700/900 | **不再下载**，改用系统中文栈 | 0 |
| `fonts.googleapis.com` / `fonts.gstatic.com` 的 preconnect + stylesheet | **已删除**（全文检索 0 处） | — |

中文栈现在是：

```css
--font-zh:'PingFang SC','Hiragino Sans GB','HarmonyOS Sans SC','MiSans',
          'Source Han Sans SC','Noto Sans SC','Microsoft YaHei','WenQuanYi Micro Hei',sans-serif;
```

> 为什么不做 Noto Sans SC 内联：它要 4 个字重、每个字重全量 CJK 是 MB 级体积，
> 内联会让单文件涨到 10 MB 以上。而 Google 字体在国内本来就连不上，
> 访客实际看到的**一直是系统中文黑体**，改成显式系统栈后视觉零变化。

### 备用方案：外部 CSS + 同域字体文件

`fonts-inline.css` 和 `fonts/*.woff2` 是同一份数据的另一种组织形式。若你更想用外部文件
（可缓存、HTML 更小），把 `index.html` 里的：

```html
<style id="fonts-local"> …（约 54 KB base64）… </style>
```

换成：

```html
<link rel="stylesheet" href="fonts-inline.css">
```

两者都是同域请求，国内速度没问题；注意 **不要**再指回 Google 的 URL。

### 加载页不再可能卡死

原故障的机理是：`<link rel="stylesheet">` 指向 Google 时连接被 reset，样式表长期处于
"pending" 状态，而**内联脚本会被未完成的样式表阻塞执行**，于是进度条逻辑一行都没跑，
永远停在 `LOADING 0%`。

除了删掉外链，`index.html` 里还加了两道保险：

```js
function finishBoot(){ /* 幂等收尾：进度条 100% → 淡出遮罩 → 启动首屏动画 */ }
setTimeout(finishBoot, 3000);                                    // rAF 被挂起 / 任何资源拖住
window.addEventListener('load', () => setTimeout(finishBoot, 1200)); // load 之后再补一刀
```

### 仍存在的境外地址（非 CDN，供你决策）

`index.html` 里只剩一个境外域名：反馈表用的 **Supabase**（`https://keqiguxullmbowpgzyji.supabase.co`）。
国内访问可能慢甚至超时，但它是表单提交而非渲染依赖，**不会阻塞页面加载**，
失败时页面会自动给出"发邮件到 ancientmoo8@qq.com"的兜底链接。

要彻底国产化，可以再来一个 EdgeOne 函数 `functions/api/feedback.js` 把写入转发给 Supabase
（前端改成 POST `/api/feedback`），需要的话我直接加。
