# Cue Studio · AI 录音（阶段 1）

> 阶段 1 范围：MyCue 转写导入 + 录音档案列表 / 搜索 / 详情 / 改名 / 删除。
> AI 优化与总结在阶段 2、3，本阶段**没有任何**半成品按钮。

---

## 一、它是干什么的

MyCue 负责录音和语音识别，但它的 AI 总结不能自定义提示词，转写原文又带着大量口水词、
没有标点、术语常错。直接拿原文去总结，总结质量会被带偏。

Cue Studio 补的是中间那段：**原始转写原样存下来 → 之后交给 AI 整理 → 再基于整理稿总结**。

三层数据从第一天就分开存，不共用一份：

| 层 | 表 | 谁写的 | 能不能改 |
|---|---|---|---|
| 录音档案 | `cue_recordings` | 导入接口 | 标题可改，其余不动 |
| 文稿版本 | `cue_transcript_versions` | 导入写 v1（original） | **永不覆盖**，之后只新增版本 |
| AI 处理 | 阶段 2 起 | — | — |

「原始文稿不被覆盖」这条靠数据结构保证，不靠代码自觉：导入只 INSERT，没有任何 UPDATE
路径碰 `content`。

---

## 二、文件在哪

```
worker/src/cue/
├── index.js        二级路由（收到时已经过 adminGate）
├── imports.js      MyCue 导入 + 设备令牌
├── recordings.js   录音档案读接口
└── security.js     令牌摘要、正文上限、指纹

static/beta/
├── js/cue.js       前端全部逻辑（列表 / 详情 / 设备令牌）
├── css/cue.css     样式
└── index.html      只加了：一行菜单入口、一个 sheet 外壳、两处资源引用

tests/
├── cue-import.test.mjs       14 条：幂等、超限、规范化、限流、撤销
└── cue-recordings.test.mjs   19 条：鉴权、CSRF、列表、详情、令牌
```

改前端两个资源时**必须改 `?v=`**（`/beta/js/cue.js?v=20261205-01`）：Service Worker
对 `/beta/*` 是缓存优先，不换版本号线上看不到新版。

---

## 三、接口

除导入外，全部要后台身份（管理口令头，或浏览器里的 HttpOnly 会话 Cookie + CSRF）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/cue/imports/text` | **设备令牌**，不认后台口令 |
| GET | `/api/cue/recordings` | `?q=&limit=&offset=&status=` |
| GET | `/api/cue/recordings/:id` | 档案 + 版本列表 |
| PATCH | `/api/cue/recordings/:id` | 只改标题 |
| DELETE | `/api/cue/recordings/:id` | 软删 |
| GET | `/api/cue/recordings/:id/transcripts` | 版本列表 |
| GET | `/api/cue/transcripts/:id` | 单版本全文 |
| GET / POST | `/api/cue/import-tokens` | 列设备 / 生成令牌（明文只返回一次） |
| DELETE | `/api/cue/import-tokens/:id` | 撤销 |

### 导入请求

```http
POST /api/cue/imports/text
Authorization: Bearer cue_xxxxxxxx
Content-Type: application/json

{
  "importId": "可选，不给就按「来源+正文」算一个",
  "sourceApp": "mycue",
  "sourceFilename": "2026-12-05 财务周会.txt",
  "title": "可选，不给就用文件名去扩展名",
  "transcriptText": "完整正文",
  "recordedAt": 1733385600,
  "durationMs": 1830000
}
```

响应：

| 状态 | 含义 |
|---|---|
| 201 | 新建成功 |
| 200 | 同 `importId` 已存在（`created:false`）；或之前删过、这次恢复了（`restored:true`） |
| 400 | 正文为空 / JSON 不合法 |
| 401 | 令牌无效或已撤销 |
| 413 | 正文超过 200000 字 —— **报错，不截断** |
| 429 | 一分钟内超过 20 次，或累计超过 120 万字符 |

---

## 四、快捷指令怎么配（iPhone）

一次性准备：Beta 首页 →「AI 录音」→「导入令牌」→ 填个设备名 → 生成。
那一串 `cue_…` **只显示这一次**，关掉就取不回来，先复制。

然后：

1. 快捷指令 App → 新建快捷指令
2. 点顶部详情（ⓘ）→ 打开「在共享表单中显示」→ 接收类型只勾「文本」
3. 加动作「获取快捷指令输入」
4. 加动作「获取 URL 内容」：
   - URL：`https://comments.hux.ink/api/cue/imports/text`
   - 方法：**POST**
   - 请求头：`Authorization` = `Bearer cue_你的令牌`
   - 请求体：**JSON**，加一个字段 `transcriptText`，值选「快捷指令输入」
5. 后面接「显示通知」，方便确认这次进了没有

保存后，在 MyCue 录音详情里分享文本 → 分享面板滑到「快捷指令」→ 选它。

**先验一件事**：第一版只按「分享文本」设计。如果导入后字数明显少于 MyCue 里看到的，
说明 MyCue 分享的是预览而不是全文 —— 那就改用「获取文件 → 获取文件内容」，接口不用改，
只是快捷指令里换一个取值动作，把文件内容喂给 `transcriptText`。

---

## 五、几个刻意的取舍

**超限就报错，不截断。** 一段两万字的录音被砍掉后半段，导入显示成功、界面上看着正常，
但之后所有总结都基于残稿，而人根本发现不了。宁可 413，让人看到「超过 200000 字」。

**失败不留半条记录。** 录音档案和 original 版本写在同一个 `batch` 里（D1 的 batch 是事务），
第二条带 `WHERE EXISTS`，并发时也不会生出一个没有正文的孤儿档案。

**删了还能救。** 删除是软删（`deleted_at`）。同一条录音再导入一次，会恢复原档而不是报错
—— 用户重新分享一份自己删过的东西，多半就是想要回来。

**设备令牌和后台口令完全隔离。** 快捷指令跑在手机上，给它 `COMMENTS_ADMIN_TOKEN` 等于
把评论管理、图片删除、发文一起交出去。`cue_` 令牌换不到会话 Cookie，也进不了任何一条
需要 `adminGate` 的接口。

**列表永不读全文。** D1 按行取数，`content` 跟着行一起出来就是几百 KB × N 条。
字数早就冗余在 `char_count` 里，列表想显示不用回头读正文。

---

## 六、继续开发阶段 2 要动的点

1. **表**：加 `cue_prompts`、`cue_ai_providers`、`cue_processing_runs`、`cue_processing_chunks`，
   `SCHEMA_VERSION` 升到 9。`cue_transcript_versions` 已经留好 `parent_id` / `source_run_id` /
   `review_notes` / `is_confirmed`，不用改表结构。
2. **密钥**：`npx wrangler secret put CUE_ENCRYPTION_KEY`（AES-GCM 主密钥）。
   首个 provider 可以直接复用线上已有的 `DEEPSEEK_API_KEY` 验证链路。
3. **通用 AI 客户端**：`worker/src/cue/ai-client.js`。现有 `worker/src/ai.js` 是硬编码
   DeepSeek 的单用途润色，只能借它的错误映射、超时中止、去壳思路，不能直接复用。
4. **SSRF**：自定义 base URL 必须强制 HTTPS、拒绝字面量私有 IP、`redirect:'manual'` 不跟随跳转。
   Workers 没有 DNS API，做不到「解析后校验 IP」，别在注释里写成已经做到了。
5. **长文**：超过单行安全上限的文稿要进 `cue_processing_chunks`，超限一律报错。

---

## 七、已知边界

- 阶段 1 不支持音频，R2 一个字节都没用。音频是阶段 5，需要新开**私有**桶
  （现有 `MEDIA` 绑的是公开图床 `img.hux.ink`，不能混用）。
- 单份转写上限 200000 字符（约 600KB UTF-8）。用真实长文实测后再调，调的时候同步改
  `security.js` 和前端提示文案。
- 详情页切换版本会回到顶部，长文读一半切版本会丢滚动位置。阶段 2 做对比视图时一并处理。
- 没有全文搜索，只有标题 / 文件名 LIKE。真需要时再上 FTS5。
