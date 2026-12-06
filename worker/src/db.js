/**
 * D1 适配层。
 * 把「绑定参数 → 执行 → 取结果」收敛成三个函数，业务层不直接碰 D1 API。
 */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS threads (
     key        TEXT PRIMARY KEY,
     url        TEXT,
     title      TEXT,
     created_at INTEGER NOT NULL DEFAULT (unixepoch()),
     updated_at INTEGER NOT NULL DEFAULT (unixepoch())
   )`,
  `CREATE TABLE IF NOT EXISTS comments (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     thread_key TEXT    NOT NULL,
     parent_id  INTEGER,
     root_id    INTEGER,
     nick       TEXT    NOT NULL,
     email      TEXT,
     email_hash TEXT,
     website    TEXT,
     content    TEXT    NOT NULL,
     ua         TEXT,
     region     TEXT,
     ip_hash    TEXT,
     status     TEXT    NOT NULL DEFAULT 'approved',
     is_admin   INTEGER NOT NULL DEFAULT 0,
     notify     INTEGER NOT NULL DEFAULT 1,
     pending_token TEXT,
     legacy_id  TEXT,
     parent_legacy_id TEXT,
     edit_token TEXT,
     notify_token TEXT,
     like_count INTEGER NOT NULL DEFAULT 0,
     is_top INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER,
     created_at INTEGER NOT NULL DEFAULT (unixepoch())
   )`,
  `CREATE INDEX IF NOT EXISTS idx_comments_thread ON comments (thread_key, status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_comments_root ON comments (root_id)`,
  `CREATE INDEX IF NOT EXISTS idx_comments_email ON comments (email_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_comments_created ON comments (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_comments_ip_time ON comments (ip_hash, created_at)`,
  // 注意：别在这里加 idx_comments_legacy —— 老库还没有 legacy_id 列，
  // CREATE INDEX 会直接抛 "no such column"，把整个建表流程带崩。
  // 带列的索引一律放 MIGRATIONS，那里是先加列再建索引。
  `CREATE TABLE IF NOT EXISTS settings (
     key   TEXT PRIMARY KEY,
     value TEXT
   )`,
  // 阅读量 / 点赞：与评论同库，省一个 KV
  `CREATE TABLE IF NOT EXISTS thread_stats (
     thread_key TEXT PRIMARY KEY,
     views      INTEGER NOT NULL DEFAULT 0,
     likes      INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL DEFAULT (unixepoch())
   )`,
  // 按会话去重：同一个 session 反复刷新只记一次
  `CREATE TABLE IF NOT EXISTS view_sessions (
     thread_key   TEXT    NOT NULL,
     session_hash TEXT    NOT NULL,
     created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
     PRIMARY KEY (thread_key, session_hash)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_view_sessions_created ON view_sessions (created_at)`,
  // 点赞按访客去重，可取消
  `CREATE TABLE IF NOT EXISTS likes (
     thread_key   TEXT    NOT NULL,
     visitor_hash TEXT    NOT NULL,
     created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
     PRIMARY KEY (thread_key, visitor_hash)
   )`,
  `CREATE TABLE IF NOT EXISTS comment_rate_events (
     actor_hash TEXT    NOT NULL,
     created_at INTEGER NOT NULL,
     nonce      TEXT    NOT NULL PRIMARY KEY
   )`,
  `CREATE INDEX IF NOT EXISTS idx_comment_rate_actor_time
     ON comment_rate_events (actor_hash, created_at)`,
  // 博主会话（HttpOnly Cookie 背后的那一半）。
  // 只存 session id 的 sha256：库被拖走也换不回可用的 Cookie。
  // token_fp 是签发时 COMMENTS_ADMIN_TOKEN 的指纹，换口令 = 所有会话立刻失效。
  `CREATE TABLE IF NOT EXISTS admin_sessions (
     id_hash      TEXT PRIMARY KEY,
     token_fp     TEXT NOT NULL,
     ip_hash      TEXT,
     ua           TEXT,
     created_at   INTEGER NOT NULL,
     last_seen_at INTEGER,
     expires_at   INTEGER NOT NULL,
     revoked_at   INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions (expires_at)`,
  // 撰写页草稿：本机仍然是工作副本，这张表只负责把草稿搬到另一台设备。
  // 时间戳统一用毫秒（前端 Date.now() 直传），排序和「谁新谁胜」都靠它。
  // source* 四列只给 Drafts 导入用，普通草稿留空（'' / NULL / 0），
  // 前面那个批量 upsert 压根不写它们，所以 Beta 端自己的同步动不到来源信息。
  `CREATE TABLE IF NOT EXISTS write_drafts (
     id           TEXT PRIMARY KEY,
     title        TEXT    NOT NULL DEFAULT '',
     body         TEXT    NOT NULL DEFAULT '',
     tags         TEXT    NOT NULL DEFAULT '[]',
     slug         TEXT    NOT NULL DEFAULT '',
     edit_path    TEXT,
     edit_name    TEXT,
     edit_url     TEXT,
     published_at INTEGER NOT NULL DEFAULT 0,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     deleted_at   INTEGER NOT NULL DEFAULT 0,
     source       TEXT    NOT NULL DEFAULT '',
     source_id    TEXT,
     source_hash  TEXT,
     source_at    INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE INDEX IF NOT EXISTS idx_write_drafts_updated ON write_drafts (updated_at)`,
  // 外部集成（目前只有 Drafts）的调用记账：按「令牌指纹 + 分钟桶」累加次数与字符数，
  // 用来做限流。只存指纹，存不下令牌；老窗口由 drafts.js 顺手删掉，表里只有几行。
  `CREATE TABLE IF NOT EXISTS integration_rates (
     token_fp TEXT    NOT NULL,
     bucket   INTEGER NOT NULL,
     hits     INTEGER NOT NULL DEFAULT 0,
     units    INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (token_fp, bucket)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_integration_rates_bucket ON integration_rates (bucket)`,
  // ── Cue Studio（AI 录音文稿工作台）────────────────────────────────
  // 三层数据刻意分开：录音档案 → 文稿版本 → （后续的）AI 处理任务。
  // 原始转写进来就是一条 version_type='original' 的版本，之后任何优化都只新增版本，
  // 绝不 UPDATE 原文 —— 「原始文稿不被覆盖」这条靠数据结构保证，不靠代码自觉。
  `CREATE TABLE IF NOT EXISTS cue_recordings (
     id                   TEXT PRIMARY KEY,
     title                TEXT    NOT NULL DEFAULT '',
     source_app           TEXT    NOT NULL DEFAULT '',
     source_filename      TEXT    NOT NULL DEFAULT '',
     recorded_at          INTEGER,
     duration_ms          INTEGER,
     import_id            TEXT    NOT NULL,
     raw_hash             TEXT    NOT NULL DEFAULT '',
     active_transcript_id TEXT,
     char_count           INTEGER NOT NULL DEFAULT 0,
     -- 来源草稿：Beta 草稿箱里那一篇的 id。'' 表示不是从草稿转过来了，
     -- 而是 MyCue / 设备令牌直接导入的。
     source_draft_id      TEXT    NOT NULL DEFAULT '',
     created_at           INTEGER NOT NULL DEFAULT (unixepoch()),
     updated_at           INTEGER NOT NULL DEFAULT (unixepoch()),
     deleted_at           INTEGER
   )`,
  // import_id 唯一：快捷指令重发、网络重试都不会长出第二条录音。
  // 软删之后同一条再导入会被这个索引挡住 —— 那里走「恢复」而不是「报错」，见 imports.js。
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cue_recordings_import ON cue_recordings (import_id)`,
  `CREATE INDEX IF NOT EXISTS idx_cue_recordings_created ON cue_recordings (deleted_at, created_at)`,
  `CREATE TABLE IF NOT EXISTS cue_transcript_versions (
     id            TEXT PRIMARY KEY,
     recording_id  TEXT    NOT NULL,
     version_no    INTEGER NOT NULL,
     version_type  TEXT    NOT NULL DEFAULT 'original',
     content       TEXT    NOT NULL,
     char_count    INTEGER NOT NULL DEFAULT 0,
     parent_id     TEXT,
     source_run_id TEXT,
     review_notes  TEXT,
     is_confirmed  INTEGER NOT NULL DEFAULT 0,
     confirmed_at  INTEGER,
     created_at    INTEGER NOT NULL DEFAULT (unixepoch())
   )`,
  // 版本号在录音内唯一：并发插入时靠它拿真实版本序号，不靠前端算
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cue_transcript_no ON cue_transcript_versions (recording_id, version_no)`,
  `CREATE INDEX IF NOT EXISTS idx_cue_transcript_rec ON cue_transcript_versions (recording_id, created_at)`,
  // 快捷指令的设备令牌。只存 sha256，和 admin_sessions 一个套路：
  // 库被拖走也换不回能用的令牌。撤销 = 置 revoked_at，不物理删（留审计）。
  `CREATE TABLE IF NOT EXISTS cue_import_tokens (
     id           TEXT PRIMARY KEY,
     token_hash   TEXT    NOT NULL,
     device_name  TEXT    NOT NULL DEFAULT '',
     scopes       TEXT    NOT NULL DEFAULT 'import',
     created_at   INTEGER NOT NULL DEFAULT (unixepoch()),
     last_used_at INTEGER,
     revoked_at   INTEGER
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_cue_import_tokens_hash ON cue_import_tokens (token_hash)`,
  // ── Cue Studio 阶段 2：AI 优化的运行时账面 ─────────────────────────
  // 为什么必须两张表：一次优化要拆成很多段、跨很多次请求完成，中间结果得活到下一次请求。
  // 全塞进 run 表一列会撞 D1 单行 2MB 上限；chunk 表一段一行，永远不会超。
  //
  // run = 一次优化任务。prompt_text 存的是「创建任务那一刻」的完整提示词快照，
  // 之后哪怕代码里的提示词改了、部署了新版，这个 run 的每一段都还用它 —— 保证同一
  // 次任务里所有分段用的是同一版提示词（这条靠数据库存快照保证，不靠代码自觉）。
  `CREATE TABLE IF NOT EXISTS cue_processing_runs (
     id                TEXT PRIMARY KEY,
     recording_id      TEXT    NOT NULL,
     source_version_id TEXT    NOT NULL,
     status            TEXT    NOT NULL DEFAULT 'running',
     model             TEXT    NOT NULL DEFAULT '',
     prompt_version    TEXT    NOT NULL DEFAULT '',
     prompt_text       TEXT    NOT NULL DEFAULT '',
     total_chunks      INTEGER NOT NULL DEFAULT 0,
     done_chunks       INTEGER NOT NULL DEFAULT 0,
     failed_chunks     INTEGER NOT NULL DEFAULT 0,
     total_chars       INTEGER NOT NULL DEFAULT 0,
     error             TEXT    NOT NULL DEFAULT '',
     -- 跑完之后产出的版本 id。放在这里，进度接口不用再回表按 source_run_id 反查。
     version_id        TEXT    NOT NULL DEFAULT '',
     created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
     updated_at        INTEGER NOT NULL DEFAULT (unixepoch()),
     finished_at       INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS idx_cue_runs_rec ON cue_processing_runs (recording_id, created_at)`,
  // chunk = 一段的账。status 五态：pending / processing / done / failed / unknown。
  // unknown 专给「上游可能已经算完但没拿到结果」（超时、连接断）——和普通 failed 分开，
  // 因为前者要告诉人「这段可能已经花过钱、结果不确定」，不能当没发生过。
  // claim_owner + claimed_at 是防重的核心：认领必须在调 DeepSeek 之前原子完成。
  `CREATE TABLE IF NOT EXISTS cue_processing_chunks (
     run_id        TEXT    NOT NULL,
     idx           INTEGER NOT NULL,
     src_start     INTEGER NOT NULL DEFAULT 0,
     src_end       INTEGER NOT NULL DEFAULT 0,
     status        TEXT    NOT NULL DEFAULT 'pending',
     content       TEXT    NOT NULL DEFAULT '',
     flags         TEXT    NOT NULL DEFAULT '[]',
     -- 压缩比例与「这段需要重点复核」的说明单独放，不混进 flags：
     -- flags 是「正文里哪句话拿不准」，review 是「这段整体有没有被压过头」，两回事。
     ratio         REAL    NOT NULL DEFAULT 0,
     review        TEXT    NOT NULL DEFAULT '[]',
     char_count    INTEGER NOT NULL DEFAULT 0,
     tokens_in     INTEGER NOT NULL DEFAULT 0,
     tokens_out    INTEGER NOT NULL DEFAULT 0,
     finish_reason TEXT    NOT NULL DEFAULT '',
     attempts      INTEGER NOT NULL DEFAULT 0,
     claim_owner   TEXT    NOT NULL DEFAULT '',
     claimed_at    INTEGER NOT NULL DEFAULT 0,
     error         TEXT    NOT NULL DEFAULT '',
     -- 失败时模型吐出来的原文（截断存）。没有它就只能看见「哪条判定没过」，
     -- 看不见「模型到底写了什么」—— 分不清是模型改错了还是质检误伤，也没法复盘。
     raw_output    TEXT    NOT NULL DEFAULT '',
     created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
     updated_at    INTEGER NOT NULL DEFAULT (unixepoch()),
     PRIMARY KEY (run_id, idx)
   )`,
  `CREATE INDEX IF NOT EXISTS idx_cue_chunks_status ON cue_processing_chunks (run_id, status)`,
  // ── Cue Studio 阶段 3：总结 ───────────────────────────────────────
  // 为什么单独一张表而不是再塞进 cue_transcript_versions：
  // 总结不是「文稿的另一个版本」—— 它不能被编辑、不能拿来当正文、也不进版本链。
  // 混进版本表会让「原文/优化/人工」这条链多出一个语义完全不同的节点。
  //
  // source_version_id 必须是**已确认**的那一版：总结只能从正式稿出发，
  // 这条约束由服务端检查（库里存的是当时用的那一版，事后换确认也不改它）。
  `CREATE TABLE IF NOT EXISTS cue_summaries (
     id                TEXT PRIMARY KEY,
     recording_id      TEXT    NOT NULL,
     source_version_id TEXT    NOT NULL,
     status            TEXT    NOT NULL DEFAULT 'running',
     model             TEXT    NOT NULL DEFAULT '',
     prompt_version    TEXT    NOT NULL DEFAULT '',
     prompt_text       TEXT    NOT NULL DEFAULT '',
     -- content 是给人看、给人复制的 Markdown；data 是同一份内容的结构化版本，
     -- 前端拿它排版卡片。两份都存是刻意的冗余：改前端不用重跑模型。
     content           TEXT    NOT NULL DEFAULT '',
     data              TEXT    NOT NULL DEFAULT '{}',
     review            TEXT    NOT NULL DEFAULT '[]',
     char_count        INTEGER NOT NULL DEFAULT 0,
     src_chars         INTEGER NOT NULL DEFAULT 0,
     tokens_in         INTEGER NOT NULL DEFAULT 0,
     tokens_out        INTEGER NOT NULL DEFAULT 0,
     finish_reason     TEXT    NOT NULL DEFAULT '',
     raw_output        TEXT    NOT NULL DEFAULT '',
     attempts          INTEGER NOT NULL DEFAULT 0,
     claim_owner       TEXT    NOT NULL DEFAULT '',
     claimed_at        INTEGER NOT NULL DEFAULT 0,
     error             TEXT    NOT NULL DEFAULT '',
     created_at        INTEGER NOT NULL DEFAULT (unixepoch()),
     updated_at        INTEGER NOT NULL DEFAULT (unixepoch()),
     finished_at       INTEGER
   )`,
  `CREATE INDEX IF NOT EXISTS idx_cue_summaries_rec ON cue_summaries (recording_id, created_at)`,
];

// 已有库（CREATE TABLE 不会补列）需要单独加字段，报「重复列」时忽略即可
const MIGRATIONS = [
  `ALTER TABLE comments ADD COLUMN pending_token TEXT`,
  // 老 id 留下来，迁移分多批提交时也能靠它把父子关系接回去
  `ALTER TABLE comments ADD COLUMN legacy_id TEXT`,
  // 父评论的老 id 也存一份：父评论可能比子评论晚导入（Twikoo 导出不是按时间排的），
  // 有它就能在后续任何一次导入时把挂错的楼层重新挂回去
  `ALTER TABLE comments ADD COLUMN parent_legacy_id TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_comments_legacy ON comments (thread_key, legacy_id)`,
  // 改自己评论的凭据：只回给提交人，不进列表接口
  `ALTER TABLE comments ADD COLUMN edit_token TEXT`,
  `ALTER TABLE comments ADD COLUMN notify_token TEXT`,
  `ALTER TABLE comments ADD COLUMN like_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE comments ADD COLUMN is_top INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE comments ADD COLUMN updated_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_comments_ip_time ON comments (ip_hash, created_at)`,
  // Drafts 导入要记住「这篇草稿是从哪份 Drafts 文稿来的、上次导进来的是什么内容」。
  // source_hash 是上次导入时的内容指纹，用来判断 Beta 端有没有被独立修改过 ——
  // 不依赖任何一端的时间，两端时钟对不上也不会误判。
  `ALTER TABLE write_drafts ADD COLUMN source TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE write_drafts ADD COLUMN source_id TEXT`,
  `ALTER TABLE write_drafts ADD COLUMN source_hash TEXT`,
  `ALTER TABLE write_drafts ADD COLUMN source_at INTEGER NOT NULL DEFAULT 0`,
  // 草稿转录音要看得出「这条是从哪篇草稿来的」。
  // 注意顺序：先加列，再建带这个列的索引 —— 老库里 CREATE INDEX 碰到不存在的列会
  // 直接抛 "no such column"，把整条建表流程带崩（和上面 legacy_id 那个坑一样）。
  `ALTER TABLE cue_recordings ADD COLUMN source_draft_id TEXT NOT NULL DEFAULT ''`,
  `CREATE INDEX IF NOT EXISTS idx_cue_recordings_draft ON cue_recordings (source_draft_id)`,
  // 阶段 2：版本要能自证「谁生成的、用什么提示词、标了哪些待确认」。
  // 四列全给默认值 —— 老数据（阶段 1 的原始转写）加完列照样能读，不需要回填。
  `ALTER TABLE cue_transcript_versions ADD COLUMN model TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE cue_transcript_versions ADD COLUMN prompt_version TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE cue_transcript_versions ADD COLUMN prompt_text TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE cue_transcript_versions ADD COLUMN flags TEXT NOT NULL DEFAULT '[]'`,
  // 待复核说明（压缩比例异常、数字对不上等）也单独一列，flags 只放「原文里哪句话拿不准」
  `ALTER TABLE cue_transcript_versions ADD COLUMN review TEXT NOT NULL DEFAULT '[]'`,
  // 「一次优化任务只产出一个版本」的索引放在 migrateCueStage2 里建：
  // source_run_id 是 v8 就有的列，理论上不会有重复，但万一历史数据脏了，
  // 直接在这里建索引会让整条迁移抛错、之后每个请求 500 —— 那种错要在代码里看清楚。
  // 「一篇录音只有一个确认版本」的索引不在这里建：它要求建之前先清掉历史脏数据，
  // 纯 SQL 表达不了这个顺序，所以放到 migrateCueStage2() 里（先查冲突再建索引）。
  // v11：失败的分段也要能复盘 —— 存模型原始输出（截断），并记下这次失败的 token 用量。
  `ALTER TABLE cue_processing_chunks ADD COLUMN raw_output TEXT NOT NULL DEFAULT ''`,
];

// 每个 isolate 只跑一次建表；失败则重置，下一请求重试
let schemaReady = false;
let schemaPromise = null;

// 「历史待审评论已放行过」的标记键
const NO_REVIEW_FLAG = 'migrate:no-review';
const SCHEMA_VERSION_KEY = 'schema:version';
// 加表/加列都要升版本号，否则老库会走「版本一致就跳过建表」的捷径，
// 新表永远建不出来（首次请求直接 no such table）。
// v6：write_drafts 多了 source / source_id / source_hash / source_at 四列（Drafts 导入用）
// v7：新增 integration_rates（Drafts 令牌的分钟级限流记账）
// v8：新增 cue_recordings / cue_transcript_versions / cue_import_tokens（Cue Studio 阶段 1）
// v9：cue_recordings 多了 source_draft_id（Beta 草稿「转为 AI 录音文稿」要能反查来源）
// v10：cue_transcript_versions 多了 model / prompt_version / prompt_text / flags；
//      新增 cue_processing_runs / cue_processing_chunks；补「一篇录音只有一个确认版本」唯一索引；
//      回填 active_transcript_id（只补空值）
// v11：cue_processing_chunks 多了 raw_output（失败时模型输出的截断存档，用于复盘/区分误伤）
// v12：新增 cue_summaries（阶段 3 总结：来源版本 + 模型/提示词快照 + Markdown/结构化双份内容）
const SCHEMA_VERSION = '12';

function normalizeArgs(args) {
  return args.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

/**
 * 阶段 2 的迁移里，纯 SQL 表达不了的那几步。
 *
 * 三步的顺序是有依赖的，不能乱：
 *   ① 先清「一篇录音多个确认版本」的历史脏数据 —— 否则 ② 的索引建不上，整条迁移抛错；
 *   ② 再建部分唯一索引 —— 从数据库层兜住「只能有一个确认版本」，代码只负责给人话错误；
 *   ③ 最后回填 active_transcript_id —— 只补空值，且绝不顺手把谁标成「已确认」。
 *
 * 全程只改 is_confirmed / confirmed_at / active_transcript_id 三个状态位，
 * 不碰任何 content、char_count —— 原始文稿永久保留这条不能靠自觉，迁移脚本也得守住。
 */
async function migrateCueStage2(env) {
  // ① 去重：同一录音有多条 is_confirmed=1 时，只留版本号最大的那条。
  //    用「先查 id 列表、再按 id 逐条更新」，不用 UPDATE ... WHERE id <> (SELECT ...)：
  //    同表子查询边更新边读的结果在 SQLite 里没有保证，显式列 id 才是确定的。
  let conflicts = 0;
  try {
    const rows = await env.DB.prepare(
      `SELECT id, recording_id, version_no
         FROM cue_transcript_versions
        WHERE is_confirmed = 1
        ORDER BY recording_id, version_no DESC`
    ).all();
    const seen = new Set();
    const droppedRows = [];
    for (const row of (rows && rows.results) || []) {
      if (seen.has(row.recording_id)) {
        droppedRows.push(row);
      } else {
        seen.add(row.recording_id);
      }
    }
    conflicts = new Set(droppedRows.map((row) => row.recording_id)).size;
    for (const row of droppedRows) {
      await env.DB.prepare(
        `UPDATE cue_transcript_versions SET is_confirmed = 0, confirmed_at = NULL WHERE id = ?`
      ).bind(row.id).run();
    }
    if (conflicts) {
      console.warn(
        `[schema] cue 确认版本去重：${conflicts} 条录音存在多个确认版本，共取消 ${droppedRows.length} 个版本的确认，各录音保留版本号最大的一条`
      );
    }
  } catch (error) {
    const message = String((error && error.message) || '');
    if (!/no such table/i.test(message)) throw error;
  }

  // ② 一篇录音只能有一个确认版本。
  //    部分索引（WHERE is_confirmed = 1）而不是普通唯一索引：未确认的版本可以有任意多条。
  try {
    await env.DB.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_cue_transcript_confirmed
         ON cue_transcript_versions (recording_id) WHERE is_confirmed = 1`
    ).run();
  } catch (error) {
    const message = String((error && error.message) || '');
    if (!/already exists|unique constraint/i.test(message)) throw error;
  }

  // ②.5 一次优化任务只产出一个版本：并发装配时靠它兜住，第二个人直接读已存在的那个。
  //     建不上（历史数据有重复）就只告警、不阻断 —— 迁移半途失败会让每个请求都 500，
  //     而重复的 source_run_id 远比这轻。
  try {
    await env.DB.prepare(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_cue_transcript_run
         ON cue_transcript_versions (source_run_id) WHERE source_run_id IS NOT NULL`
    ).run();
  } catch (error) {
    const message = String((error && error.message) || '');
    if (/unique constraint/i.test(message)) {
      console.warn('[schema] cue source_run_id 有重复历史数据，跳过「一次任务一个版本」的唯一索引');
    } else if (!/already exists/i.test(message)) {
      throw error;
    }
  }

  // ③ 回填 active：只补空的，优先已确认版本，其次版本号最大的。
  //    「不得将原始版本自动标记为已确认」—— 这里只写 active_transcript_id，不写 is_confirmed。
  try {
    const result = await env.DB.prepare(
      `UPDATE cue_recordings SET active_transcript_id = (
         SELECT v.id FROM cue_transcript_versions v
          WHERE v.recording_id = cue_recordings.id
          ORDER BY v.is_confirmed DESC, v.version_no DESC LIMIT 1)
        WHERE (active_transcript_id IS NULL OR active_transcript_id = '')
          AND EXISTS (SELECT 1 FROM cue_transcript_versions v WHERE v.recording_id = cue_recordings.id)`
    ).run();
    const changed = Number((result && result.meta && result.meta.changes) || 0);
    if (changed) console.log(`[schema] cue active_transcript_id 回填 ${changed} 条（仅空值）`);
  } catch (error) {
    const message = String((error && error.message) || '');
    if (!/no such table|no such column/i.test(message)) throw error;
  }
}

/** 仅供测试：清掉「本 isolate 已建表」的缓存，让下一份库能真实跑一遍迁移。 */
export function resetSchemaCache() {
  schemaReady = false;
  schemaPromise = null;
}

export async function ensureSchema(env) {
  if (schemaReady) return true;
  if (!env || !env.DB) throw new Error('D1 binding "DB" is missing (check wrangler.toml)');
  if (env.COMMENTS_AUTO_MIGRATE === '0') return true;

  if (!schemaPromise) {
    schemaPromise = (async () => {
      // 大多数冷启动只做一次轻量版本读取，避免每个 isolate 都重复跑整套 DDL。
      try {
        const version = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`)
          .bind(SCHEMA_VERSION_KEY)
          .first();
        if (version && String(version.value) === SCHEMA_VERSION) {
          schemaReady = true;
          return true;
        }
      } catch {
        // 新库还没有 settings 表，继续执行完整建表。
      }
      for (const sql of SCHEMA) {
        await env.DB.prepare(sql).run();
      }
      for (const sql of MIGRATIONS) {
        try {
          await env.DB.prepare(sql).run();
        } catch (error) {
          const message = String((error && error.message) || '');
          // 列已存在就跳过，其余错误继续抛出
          if (!/duplicate column|already exists/i.test(message)) throw error;
        }
      }
      // Cue 阶段 2 的收尾：去重 → 唯一索引 → 回填 active（顺序不能换，原因见函数注释）
      await migrateCueStage2(env);
      // 一次性数据修正：去掉审核之前压着的 pending 评论会永远看不到，这里统一放行。
      // 用 settings 里的标记只跑一次，别在每次冷启动都扫一遍全表。
      const done = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`)
        .bind(NO_REVIEW_FLAG)
        .first();
      if (!done) {
        await env.DB.prepare(
          `UPDATE comments SET status = 'approved', pending_token = NULL WHERE status = 'pending'`
        ).run();
        await env.DB.prepare(
          `INSERT INTO settings (key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).bind(NO_REVIEW_FLAG, String(Math.floor(Date.now() / 1000))).run();
      }
      await env.DB.prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      ).bind(SCHEMA_VERSION_KEY, SCHEMA_VERSION).run();
      schemaReady = true;
      return true;
    })().catch((error) => {
      schemaPromise = null;
      throw error;
    });
  }
  return schemaPromise;
}

/** 返回行数组 */
export async function all(env, sql, args = []) {
  const result = await env.DB.prepare(sql).bind(...normalizeArgs(args)).all();
  return result.results || [];
}

/** 返回第一行或 null */
export async function first(env, sql, args = []) {
  const row = await env.DB.prepare(sql).bind(...normalizeArgs(args)).first();
  return row || null;
}

/** 执行写入，返回 { changes, lastId } */
export async function run(env, sql, args = []) {
  const result = await env.DB.prepare(sql).bind(...normalizeArgs(args)).run();
  const meta = result.meta || {};
  return {
    changes: Number(meta.changes || 0),
    lastId: Number(meta.last_row_id || 0),
  };
}

/** 批量写入（D1 会放进同一个事务） */
export async function batch(env, statements) {
  const prepared = statements.map((s) => s.sql && s.args
    ? env.DB.prepare(s.sql).bind(...normalizeArgs(s.args))
    : env.DB.prepare(s));
  return env.DB.batch(prepared);
}
