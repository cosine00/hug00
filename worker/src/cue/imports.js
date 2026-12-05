/**
 * MyCue → Cue Studio 的转写导入。
 *
 * 只做一件事：把一条完整的转写文本，变成一条录音档案 + 一条 original 版本。
 * 之后的优化、确认、总结都不在这里。
 *
 * 三个必须守住的东西
 * ─────────────────
 * 1. **不截断**。超长就 413，附上「多少字 / 上限多少字」，让人知道该怎么办。
 *    悄悄砍掉后半段是最坏的失败方式：导入看着成功，总结用的是残稿。
 * 2. **不重复**。importId 唯一索引兜底；客户端没给就用「来源+正文」算一个。
 *    网络重试、快捷指令连点两次、同一份文件分享两遍，都只会有一条。
 * 3. **不改写**。原文一个字符都不动，只做无损规范化（BOM / 换行 / 首尾空白）。
 *
 * 为什么单独一套令牌
 * ────────────────
 * 快捷指令跑在手机上，给 COMMENTS_ADMIN_TOKEN 等于把评论管理、图片删除、发文
 * 一起交出去。这里只认 cue_import_tokens 里的令牌，且这个令牌换不到会话 Cookie，
 * 也进不了任何一条需要 adminGate 的接口 —— 与 drafts.js 是同一个思路。
 */

import { all, batch, first, run } from '../db.js';
import { fail, json } from '../util.js';
import {
  fallbackImportId,
  generateToken,
  hashToken,
  MAX_IMPORT_BODY_BYTES,
  MAX_TITLE_CHARS,
  MAX_TRANSCRIPT_CHARS,
  normalizeTranscript,
  recordingId,
  transcriptHash,
  transcriptId,
} from './security.js';

/** 把「导入了多少」记在一个分钟桶里，防止令牌泄露后被拿去灌库。 */
const RATE_WINDOW_SECONDS = 60;
const RATE_MAX_HITS = 20;
const RATE_MAX_UNITS = 1200000; // 每个窗口内累计字符数

/** 从请求里取令牌。Authorization: Bearer 是快捷指令最顺手的方式。 */
function readToken(request) {
  const auth = request.headers.get('authorization') || '';
  const bearer = auth.replace(/^Bearer\s+/i, '').trim();
  if (bearer) return bearer;
  return (request.headers.get('x-cue-token') || '').trim();
}

/** 校验令牌，返回 token 记录或 null。撤销过的一律不认。 */
async function verifyToken(env, token) {
  if (!token || token.indexOf('cue_') !== 0) return null;
  const digest = await hashToken(token);
  const row = await first(
    env,
    `SELECT id, device_name, scopes, revoked_at FROM cue_import_tokens WHERE token_hash = ?`,
    [digest]
  );
  if (!row) return null;
  if (row.revoked_at) return null;
  return { ...row, digest };
}

/**
 * 记录令牌最近一次使用。
 *
 * 不每次导入都写：一张表一条记录，一分钟内改十几次没有意义，还平白多出写入量。
 * 60 秒内只更新一次，够看出「这台设备还在用」。
 */
async function touchToken(env, row) {
  const now = Math.floor(Date.now() / 1000);
  if (row.last_used_at && now - row.last_used_at < 60) return;
  await run(env, `UPDATE cue_import_tokens SET last_used_at = ? WHERE id = ?`, [now, row.id]);
}

/**
 * 分钟桶限流。借用 drafts 那张 integration_rates（字段是通用的「指纹 + 桶」），
 * 指纹前缀加 cue: 与 Drafts 的调用分开计数，互不影响。
 */
async function consumeRate(env, digest, units) {
  const bucket = Math.floor(Date.now() / 1000 / RATE_WINDOW_SECONDS);
  const fp = `cue:${String(digest).slice(0, 40)}`;

  await run(
    env,
    `INSERT INTO integration_rates (token_fp, bucket, hits, units)
       VALUES (?, ?, 1, ?)
       ON CONFLICT(token_fp, bucket) DO UPDATE SET
         hits = hits + 1,
         units = units + excluded.units`,
    [fp, bucket, units]
  );

  const row = await first(
    env,
    `SELECT hits, units FROM integration_rates WHERE token_fp = ? AND bucket = ?`,
    [fp, bucket]
  );
  if (!row) return { ok: true };
  if (Number(row.hits) > RATE_MAX_HITS) {
    return { ok: false, code: 'rate_limited', message: '一分钟内导入次数太多了，等一会儿再来' };
  }
  if (Number(row.units) > RATE_MAX_UNITS) {
    return { ok: false, code: 'rate_limited', message: '这一分钟的导入量太大了，分批来' };
  }
  return { ok: true };
}

/** 标题兜底：文件名去掉扩展名，再压掉多余空白。 */
function titleFromFilename(filename) {
  const base = String(filename || '').split(/[\\/]/).pop() || '';
  const trimmed = base.replace(/\.(txt|text|md|markdown)$/i, '').trim();
  return trimmed.slice(0, MAX_TITLE_CHARS);
}

/** 时间戳只接受合理的秒级值：未来一天以内、1970 年以后。 */
function saneTimestamp(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const now = Math.floor(Date.now() / 1000);
  if (n > now + 86400) return null;
  return Math.floor(n);
}

function saneDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  // 24 小时以上的单条录音基本是数据错误
  if (n > 86400000) return null;
  return Math.floor(n);
}

export async function handleCueImport(request, env) {
  if (request.method !== 'POST') {
    return fail(405, 'method_not_allowed', '导入接口只接受 POST');
  }

  const token = readToken(request);
  const auth = await verifyToken(env, token);
  if (!auth) {
    return fail(401, 'invalid_token', '导入令牌无效或已被撤销，去 Beta 的「AI 录音」页重新生成一个');
  }

  // 先看声明长度再读体：几十 MB 的请求不该被完整读进内存
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared && declared > MAX_IMPORT_BODY_BYTES) {
    return fail(413, 'payload_too_large', `请求体太大了（${Math.round(declared / 1024)}KB），单次导入上限约 ${Math.round(MAX_IMPORT_BODY_BYTES / 1024)}KB`);
  }

  const raw = await request.text();
  if (raw.length > MAX_IMPORT_BODY_BYTES) {
    return fail(413, 'payload_too_large', '请求体太大了，单次导入放不下');
  }

  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return fail(400, 'bad_json', '请求不是合法 JSON');
  }

  const text = normalizeTranscript(body.transcriptText || body.text);
  if (!text) return fail(400, 'empty_transcript', '没拿到转写正文');

  // 硬上限：超了就失败，不截断。文案要给出具体数字，人才知道怎么办。
  if (text.length > MAX_TRANSCRIPT_CHARS) {
    return fail(
      413,
      'transcript_too_large',
      `正文 ${text.length} 字，超过单份上限 ${MAX_TRANSCRIPT_CHARS} 字。请把这段录音拆成两段分别导入。`
    );
  }

  const limited = await consumeRate(env, auth.digest, text.length);
  if (!limited.ok) return fail(429, limited.code, limited.message);

  const sourceApp = String(body.sourceApp || 'mycue').slice(0, 40) || 'mycue';
  const sourceFilename = String(body.sourceFilename || '').slice(0, 300);
  const title = (String(body.title || '').trim() || titleFromFilename(sourceFilename) || '未命名录音').slice(0, MAX_TITLE_CHARS);
  const recordedAt = saneTimestamp(body.recordedAt);
  const durationMs = saneDuration(body.durationMs);

  const providedId = String(body.importId || '').trim().slice(0, 120).replace(/[^\w.:-]/g, '');
  const importId = providedId || (await fallbackImportId(sourceApp, text));
  const rawHash = await transcriptHash(text);
  const now = Math.floor(Date.now() / 1000);

  const recId = recordingId();
  const verId = transcriptId();

  /**
   * 两步写在一个 batch 里（D1 的 batch 是事务）：
   *   1. 录音不存在才插入；已存在（含软删）就什么也不做；
   *   2. 只有第 1 步真的插进去了（按新 id 查得到），才写 original 版本。
   * 第二条带 WHERE EXISTS 是防并发：两个请求同时带同一个 importId，
   * 一个成功、另一个的第一条被唯一索引忽略，此时它不该再写一条文稿版本。
   */
  await batch(env, [
    {
      sql: `INSERT INTO cue_recordings
              (id, title, source_app, source_filename, recorded_at, duration_ms,
               import_id, raw_hash, char_count, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(import_id) DO NOTHING`,
      args: [recId, title, sourceApp, sourceFilename, recordedAt, durationMs, importId, rawHash, text.length, now, now],
    },
    {
      sql: `INSERT INTO cue_transcript_versions
              (id, recording_id, version_no, version_type, content, char_count, created_at)
            SELECT ?, ?, 1, 'original', ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM cue_recordings WHERE id = ?)`,
      args: [verId, recId, text, text.length, now, recId],
    },
  ]);

  const existing = await first(
    env,
    `SELECT id, title, deleted_at, created_at FROM cue_recordings WHERE import_id = ?`,
    [importId]
  );
  if (!existing) {
    return fail(500, 'import_failed', '保存失败，没有生成录音档案，请重试');
  }

  // 之前被删掉的同一条：恢复而不是报错。
  // 用户重新分享一份自己删过的录音，多半就是想要回来。
  let restored = false;
  if (existing.deleted_at) {
    await run(env, `UPDATE cue_recordings SET deleted_at = NULL, updated_at = ? WHERE id = ?`, [now, existing.id]);
    restored = true;
  }

  const created = existing.id === recId;
  await touchToken(env, auth);

  console.log(
    '[cue] import',
    created ? 'created' : restored ? 'restored' : 'duplicate',
    text.length,
    'chars'
  );

  return json(
    {
      ok: true,
      recordingId: existing.id,
      created,
      restored,
      charCount: text.length,
      title: existing.title,
    },
    created ? 201 : 200
  );
}

/* ------------------------- 设备令牌（页面里调） -------------------------- */

/**
 * 列出设备。只给元信息，令牌本身永远不回传 —— 它只在生成那一刻出现一次。
 */
export async function listImportTokens(env) {
  const rows = await all(
    env,
    `SELECT id, device_name, scopes, created_at, last_used_at, revoked_at
       FROM cue_import_tokens ORDER BY created_at DESC`
  );
  return json({
    ok: true,
    items: rows.map((row) => ({
      id: row.id,
      deviceName: row.device_name,
      scopes: row.scopes,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at || null,
      revokedAt: row.revoked_at || null,
    })),
    total: rows.length,
  });
}

/**
 * 生成一枚设备令牌。
 *
 * 明文只在这一次响应里出现，之后库里只有 sha256 —— 页面刷新就再也看不到。
 * 所以前端必须在生成后立刻显示出来，让人当场贴进快捷指令。
 */
export async function createImportToken(request, env) {
  let body = {};
  try {
    body = (await request.json()) || {};
  } catch {
    body = {};
  }

  const deviceName = String(body.deviceName || '').trim().slice(0, 60) || '未命名设备';
  const token = generateToken();
  const digest = await hashToken(token);
  const id = `ci-${crypto.randomUUID()}`;
  const now = Math.floor(Date.now() / 1000);

  await run(
    env,
    `INSERT INTO cue_import_tokens (id, token_hash, device_name, scopes, created_at)
     VALUES (?, ?, ?, 'import', ?)`,
    [id, digest, deviceName, now]
  );

  return json({ ok: true, id, token, deviceName, createdAt: now }, 201);
}

/**
 * 撤销。不物理删：留一行带 revoked_at 的记录，
 * 「这台设备什么时候被停掉的」以后还能查。
 */
export async function revokeImportToken(env, id) {
  const row = await first(env, `SELECT id, revoked_at FROM cue_import_tokens WHERE id = ?`, [id]);
  if (!row) return fail(404, 'not_found', '没有这枚令牌');
  if (row.revoked_at) return json({ ok: true, revoked: true, already: true });

  const now = Math.floor(Date.now() / 1000);
  await run(env, `UPDATE cue_import_tokens SET revoked_at = ? WHERE id = ?`, [now, id]);
  return json({ ok: true, revoked: true, id });
}
