# Cue Studio 阶段 0：代码审查与接入验证报告

> 对应规格书 V1.1「阶段 0」交付物。
> 本阶段**只读**：没有改动任何生产代码。
> 审查日期：2026-12-05

---

## 一、结论先行

| 项 | 结论 |
|---|---|
| 能否按规格书增量开发 | 能，且不需要新建任何 Cloudflare 资源（阶段 1–4） |
| 复用 Worker / D1 / 鉴权 | 全部可直接复用，零改造 |
| R2 音频 | **不能复用现有桶**，需新开私有桶（阶段 5） |
| Beta 前端形态 | 与规格书设想不同：单文件 PWA，不是多页面后台 |
| 最大技术不确定项 | MyCue 分享 TXT 时能否拿到完整正文（只有你能在 iPhone 上验） |

---

## 二、现有项目结构

### 2.1 仓库分层

```
hug00/
├── layouts/            Hugo 模板（站点）
├── content/            文章
├── static/
│   ├── admin/index.html   独立后台控制台（9858 行，含评论/图床/设置）
│   ├── beta/index.html    Beta 写作 PWA（6736 行，CSS/JS 全内联）
│   ├── beta/sw.js         Service Worker
│   ├── js/                站点前端脚本（comments.js 等）
│   └── css/
├── worker/src/         Cloudflare Worker（6067 行，11 个模块）
└── tests/              node --test 测试（27 个文件，46 条通过）
```

两套后台并存：

- `static/admin/` —— 老控制台，管评论审核、图床、系统设置。
- `static/beta/` —— 新的写作 PWA，主屏可用，管草稿、发布、哔哔、运动记录、AI 润色。

**Cue Studio 应挂在 `static/beta/`**，因为：规格书里"AI 总结结果同步到博客草稿"（阶段 6）只有 Beta 端做得到；且 Beta 已内置会话与 CSRF 处理。

### 2.2 Beta 前端结构（关键差异）

规格书设想 `static/beta/js/cue/*.js` 多文件模块化，现实是：

- `index.html` 单文件，**CSS 与 JS 全部内联**，没有外链脚本。
- 页面切换靠 sheet（弹层抽屉）：`#sheetDocs`（文章）、`#sheetComments`（评论）、`#sheetSport`、`#sheetActions`、`#sheetPublish`。
- 首页空态 `#homePane` 里有两组入口：
  - 图标组 `.hp-links`：Memos / 博客主页 / 评论管理
  - 文字组 `#hpMenu`：草稿 / 最近发布 / 最近图片（`data-go` → `openDocsAt()`）

**一级导航的等价物就是 `#hpMenu`。** 往里面加第四行 `data-go="cue"` 即完成"一级导航新增 AI 录音"，不动其他三行，也不动编辑器主体。

### 2.3 Service Worker 缓存规则（必须知道的坑）

`sw.js` 当前策略：

| 路径 | 策略 |
|---|---|
| `/beta/`、`/beta/index.html` | 壳缓存：网络最多等 500ms，回不来先给旧壳，后台更新 |
| `/beta/*` 其余 | **缓存优先**，后台静默刷新 |
| `/css/*`、`/desk-index.json` | 网络优先，断网回缓存 |

后果：新增的 `/beta/js/cue.js`、`/beta/css/cue.css` 发布后，用户第一次打开拿到的仍是旧文件，第二次才是新的。

**对策**：Cue 的外部资源一律带 `?v=YYYYMMDD-NN` 版本号。缓存键含查询串，改版本号即绕开旧缓存。这与站点 `/js/*` 的 5 天强缓存是同一套手法，团队已经熟悉。

---

## 三、鉴权与 API 接入

### 3.1 现成的两条凭据通道

`worker/src/index.js` 的 `authorize(request, env)`：

1. `x-admin-token` 头 / `Authorization: Bearer` —— curl、迁移脚本、快捷指令。
2. **HttpOnly 会话 Cookie** —— 浏览器，30 天有效，D1 `admin_sessions` 落库，可撤销。

`adminGate(request, env)` 在此之上补一条：Cookie 通道的**写操作**必须带 `x-csrf-token`，否则 403。口令通道不查 CSRF（跨站请求加不了自定义头）。

**Cue 的所有 `/api/cue/*` 直接套 `adminGate`，不需要新写认证代码。**

### 3.2 前端已有完整请求封装

`static/beta/index.html:3219` 的 `api(path, options)`：

- 自动 `credentials: 'include'`
- 自动在有 `csrf` 时补 `x-csrf-token`
- 统一把 `{ok:false, error:{code,message}}` 转成异常

`API = 'https://comments.hux.ink'` 是写死的常量。Cue 模块直接调 `api('/api/cue/...')` 即可，跨域已有 CORS 白名单（`COMMENTS_ALLOWED_ORIGIN` 含 `https://hux.ink`）。

### 3.3 快捷指令导入必须用独立令牌

不能把 `COMMENTS_ADMIN_TOKEN` 交给 iPhone 快捷指令——那等于交出评论管理、图片删除、正式发文权限。

现有成熟模板：`worker/src/drafts.js`（Drafts → Beta 草稿）。它证明了这套模式在本项目里跑得通：

- 独立令牌，只在单个文件里比对，换不到会话 Cookie
- 幂等 ID（`dr-` + uuid）+ 内容指纹判重
- 写入用 CAS（`WHERE ... AND source_hash=?`），并发不覆盖
- 限流记账进 `integration_rates` 表（令牌指纹 + 分钟桶）

Cue 照抄这套，但令牌改为**页面内生成、可撤销、可看最近使用**（规格书 `cue_import_tokens` 表），而不是部署时写死的 secret。这样多设备、换手机都不用改配置、不用重新部署。

### 3.4 路由注册方式

`worker/src/index.js` 的 `route()` 是手写 if 链，一条路径一段判断。新增：

```js
if (path === '/api/cue/imports/text') return handleCueImport(request, env);   // 独立令牌，不走 adminGate
if (path.startsWith('/api/cue/')) { const gate = await adminGate(...); ... }
```

用前缀分流，Cue 内部再做二级路由，避免往 `index.js` 里塞十几段。

---

## 四、D1 与 R2 现状

### 4.1 D1

- 绑定名 `DB`，库名 `blog-comment`，线上 11 张表：`threads / comments / thread_stats / view_sessions / likes / comment_rate_events / settings / admin_sessions / write_drafts / integration_rates / _cf_KV`。
- 建表机制在 `worker/src/db.js`：
  - `SCHEMA[]` —— 全部 `CREATE TABLE IF NOT EXISTS`
  - `MIGRATIONS[]` —— 补列、补索引，重复报错忽略
  - `SCHEMA_VERSION` —— 当前 `'7'`。**加表必须升到 `'8'`**，否则老库走"版本一致就跳过"的捷径，新表永远建不出来。

Cue 的 7 张表加进 `SCHEMA[]`，版本升 `8`。不需要新建数据库。

**一个必须提前定的边界**：`content` / `input_text` / `output_text` 都是全文列。D1 对单行大小有限制（SQLite 层面默认单值上限约 1MB，D1 还会更严），而录音转写可能很长。设计上：

- 单个文稿版本建议不超过 ~300KB 字符，超出即写入 `cue_processing_chunks` 分块
- 导入接口对正文设硬上限并**明确报错**，绝不静默截断（规格书 1.2 的硬要求）
- 上限值在阶段 1 用真实长文实测后确定，而不是拍脑袋写死

### 4.2 R2

- 已有绑定 `MEDIA` → 桶 `image`，自定义域 `img.hux.ink`，**这是公开图床**。
- 规格书 5.2 要求音频私有访问，**不能复用这个桶**。

阶段 5 的做法：新建桶（如 `cue-audio`），Worker 内新增绑定（例如 `CUE_AUDIO`），走 `Range` 请求代理 + `adminGate` 鉴权。桶本身不配公开域名。阶段 1–4 完全不碰 R2。

### 4.3 Worker Secrets 现状

已配置：`COMMENTS_ADMIN_TOKEN`、`DEEPSEEK_API_KEY`、`GITHUB_TOKEN`、`FLAREMO_PAT`、`DRAFTS_INTEGRATION_TOKEN`、`R2_*`。

阶段 3 需要新增一个：`CUE_ENCRYPTION_KEY`（AI provider 的 API Key 加密主密钥，AES-GCM）。Worker 自带 WebCrypto，不需要额外依赖。

---

## 五、AI 调用现状与差距

现有 `worker/src/ai.js`（336 行）是**写文章用的润色**，特点：

- 端点硬编码 `api.deepseek.com`，模型名读 `DEEPSEEK_MODEL`
- 单轮、非流式、超时 60s、错误按状态码映射成人话
- isolate 内存限流（一分钟 8 次）
- 有 `unwrapFence()` 剥代码围栏、`checkProtected()` 体检链接/代码块是否被动过

**能复用的**：错误映射思路、超时与中止、去壳、结果空/截断判定、日志只记字数不记正文。

**不能复用的**：Cue 需要多服务商、自定义 base URL、加密存储的 key、按任务选模型。必须新建通用客户端（`worker/src/cue/providers.js`）。

### SSRF 防护的真实边界

规格书 7.12 要求"限制私有网络访问"。在 Workers 里要说明白：

- **做不到** DNS 解析后再校验 IP（运行时没有 DNS API，fetch 也不暴露对端地址）。
- **做得到**：强制 HTTPS、拒绝字面量私有 IP（`10.`/`172.16-31.`/`192.168.`/`127.`/`169.254.`/`::1`/`fc00::/7`）、拒绝带 userinfo 的 URL、`redirect: 'manual'` 不跟随跳转、域名黑名单（`localhost`、`*.local`、`*.internal`）。

这套能挡住绝大多数 SSRF 尝试。要写进代码注释，避免以后有人以为已经做到 IP 级隔离。

---

## 六、MyCue 导入链路验证

### 6.1 我这边已验证的部分

| 项 | 结果 |
|---|---|
| Worker 能否接收 HTTPS POST | 可以，`comments.hux.ink` 线上正常 |
| 无 Origin 的请求能否通过 | 可以，`originAllowed()` 对无 Origin 的请求放行（快捷指令属于此类） |
| 独立令牌 + 幂等导入模式是否跑通 | 是，Drafts 导入已在日常使用 |
| 请求体大小限制在哪一层做 | 建议 Worker 入口 `request.text()` 前先看 `content-length`，超限直接 413 |

### 6.2 只有你能验的部分（我在 Mac 上做不了）

请在 iPhone 上按顺序试，**任何一步拿到的内容变短都说明链路有问题**：

1. MyCue 录音 → 完成转写 → 详情 → 分享 → 选「文本 / TXT」。
2. 分享面板里找「快捷指令」，选一个测试用指令。
3. 指令内容：`接收文本输入` → `显示结果`（先别发请求）。
4. 对比：显示出来的字数 vs MyCue 里看到的字数。

判断标准：

- 字数一致 → 正文完整，走方案 A（整段 POST）。
- 字数变少、只剩开头一段 → MyCue 分享的是"预览"，需要改用「获取文件」路径，走方案 B（读文件，见下）。

**方案 B（若分享的是文件）**：指令里用 `获取文件` → `获取文件名` → `获取文件内容`（作为文本）。这条路的正文完整度通常优于"分享文本"，且天然能拿到文件名。

### 6.3 建议的导入接口契约（阶段 1 实现）

```
POST /api/cue/imports/text
Authorization: Bearer cue_<设备令牌>
Content-Type: application/json

{
  "importId":     "客户端生成的稳定 ID（同一份文件重发不变）",
  "sourceApp":    "mycue",
  "sourceFilename": "2026-12-05 会议.txt",
  "title":        "可选，省略则用文件名去扩展名",
  "transcriptText": "完整正文",
  "recordedAt":   1733385600,   // 可选，秒
  "durationMs":   1830000       // 可选
}
```

返回：

```
201 { ok:true, recordingId, transcriptId, created:true }
200 { ok:true, recordingId, transcriptId, created:false }   // 同 importId 重复提交
413 { ok:false, error:{ code:'transcript_too_large', message:'正文 X 字，上限 Y 字' } }
```

三个硬要求（对应规格书 1.2）：

1. `importId` 相同 → 不新建，返回原 recordingId。
2. 正文超限 → 413 明确报错，**不落库、不截断**。
3. 标题相同但 `importId` 不同 → 各自独立建档（不同录音可以同名）。

---

## 七、最小改动方案

### 7.1 文件清单（阶段 1–4）

**新增**

```
worker/src/cue/
├── index.js          前缀路由 + 统一错误处理
├── imports.js        快捷指令导入（独立令牌）
├── recordings.js     录音档案 CRUD
├── transcripts.js    文稿版本 + 确认
├── optimize.js       文稿优化任务
├── summarize.js      总结任务
├── prompts.js        提示词模板
├── providers.js      模型配置 + 加密 + 测试连接
├── ai-client.js      通用 Chat Completions 客户端
└── security.js       加密、SSRF 校验、令牌摘要

static/beta/js/cue.js      前端全部逻辑（单文件，带 ?v=）
static/beta/css/cue.css    样式（带 ?v=）

docs/cue-studio.md         模块文档（给以后的自己看）
```

**修改（每处都很小）**

| 文件 | 改动 |
|---|---|
| `worker/src/index.js` | 加 `import`，加 `/api/cue/*` 分流（约 15 行） |
| `worker/src/db.js` | `SCHEMA[]` 加 7 张表，`SCHEMA_VERSION` 7 → 8 |
| `worker/src/util.js` | 加 `uuid()`（现在没有） |
| `static/beta/index.html` | `#hpMenu` 加一行；`<script src="/beta/js/cue.js?v=...">`；`<link href="/beta/css/cue.css?v=...">`；入口打开 sheet |
| `static/beta/sw.js` | 把 cue.js / cue.css 加进 `BLOG_CSS` 同款预缓存（可选，不加也能跑） |

前端为什么不拆多文件：现有 Beta 是单文件架构，拆成 7 个 ES module 会引入加载顺序、SW 缓存、PWA 离线三类新问题，而收益只是"文件好看"。**一个 `cue.js`（预计 1500–2500 行）+ 一个 `cue.css` 更符合这个项目的现状。** 规格书 2.1 的"新增独立 JS、CSS 模块"我按"独立于现有编辑器代码"来理解，不按"拆成 7 个文件"。

### 7.2 表设计的三处收紧建议

规格书的表结构基本可用，我只建议三处调整：

| 原设计 | 建议 | 理由 |
|---|---|---|
| `cue_transcript_versions.content` 存全文 | 加 `char_count`、`content_bytes` 两列 | 列表页不必读全文（D1 按行读，读整行就带出全文），列表要显示"多少字"就得有冗余列 |
| `cue_processing_runs.prompt_snapshot` 无长度约束 | 明确上限（如 64KB）并在写入前校验 | 提示词快照是完整文本，失控时会撑爆行 |
| `cue_ai_providers` 只有 `api_key_ciphertext` / `api_key_iv` | 加 `key_fingerprint`（key 的 sha256 前 8 位） | UI 显示"已配置 sk-…a1b2"，且换 key 时能判断是否真的变了 |

### 7.3 与规格书的实施顺序偏差（建议）

规格书阶段 2（优化）与阶段 3（总结）都标 P0。但阶段 2 的复杂度远高于 3（版本链、人工确认、对照、待确认事项）。建议：

- **先把阶段 1 + 阶段 2 的"单版本"跑通**：导入 → 优化一次 → 确认 → 生成总结。这条链路能完整验证产品价值。
- 版本对比、多版本并存、重新优化，放到阶段 2 的后半段。它们不影响主链路的正确性，但会显著拖慢第一版上线。

理由：你现在的痛点是"MyCue 不能自定义提示词"，先把"优化 + 自定义提示词总结"跑起来，比"完美的版本管理"更早解决问题。

---

## 八、开工前需要你拍板的三件事

1. **导入方式**：先按方案 A（分享文本）实现接口，等你 iPhone 实测结果再决定是否加方案 B（读文件）。还是两条路都做？
2. **AI 服务商**：阶段 3 初始接哪家？现有 `DEEPSEEK_API_KEY` 已在线上，可以先拿它当第一个 provider 验证链路，再让你在 UI 里加别家。
3. **阶段 1 边界**：是否需要"先只做导入 + 列表 + 详情查看"，优化和总结留到下一轮？这样第一版能在一轮内交付并验收。

---

## 九、附：本次审查的事实清单

| 项 | 实测值 |
|---|---|
| Beta 前端规模 | 6736 行（单文件，CSS/JS 内联） |
| Worker 规模 | 6067 行 / 11 模块 |
| 线上 D1 表 | 11 张，无 cue 相关 |
| Schema 版本 | `'7'`（加表需升 8） |
| R2 绑定 | `MEDIA` → `image`（公开图床） |
| 测试 | 27 个文件，`node --test "tests/*.test.mjs"` 46 条全过 |
| 鉴权 | `authorize()` 双通道 + `adminGate()` CSRF |
| 前端请求封装 | `api()` @ `static/beta/index.html:3219` |
| CORS 白名单 | `https://hux.ink,https://www.hux.ink` |
| SW 缓存 | `/beta/*` cache-first，需 `?v=` 破缓存 |
