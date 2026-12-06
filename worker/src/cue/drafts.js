/**
 * Beta 草稿 → Cue Studio 录音档案（「转为 AI 录音文稿」）。
 *
 * 和 imports.js 的区别只在「入口」：那边认设备令牌、给快捷指令用；这边认后台会话
 * （在 index.js 已经过 adminGate，含 CSRF），给 Beta 页面里的一个按钮用。
 * 落库的形状完全一样：一条 cue_recordings + 一条 version_type='original' 的文稿。
 *
 * 三条必须守住的
 * ─────────────
 * 1. **同一篇草稿只建一条主档**。import_id 固定成 `draft:<草稿 id>`，靠唯一索引兜底，
 *    连点两次、手机上断网重试，都不会长出第二条。
 * 2. **草稿改过也不覆盖原文**。主档的 raw_hash 和这次正文不一致就返回 409，
 *    一个字符都不写 —— 已经进来的原始转写是后续 AI 优化与复核的基准，被悄悄换掉
 *    等于前面看过的、确认过的东西全不算数。要新的那条，得由人明确点「另存一条」。
 * 3. **草稿本身不动**。这里只读前端传上来的标题和正文，既不删草稿也不发布，
 *    不改 write_drafts，也不碰 drafts.js 那条同步链路。
 *
 * 为什么 import_id 不用「来源+正文」兜底
 * ────────────────────────────────
 * imports.js 那样算是为了让同一份文件反复分享不重复；草稿有稳定的 id，
 * 用 id 更准，而且正文一变、键不变，才拦得住「同一篇的两份内容」。
 */

import { batch, first, run } from '../db.js';
import { fail, json } from '../util.js';
import {
  MAX_IMPORT_BODY_BYTES,
  MAX_TITLE_CHARS,
  MAX_TRANSCRIPT_CHARS,
  normalizeTranscript,
  recordingId,
  transcriptHash,
  transcriptId,
} from './security.js';

/** 草稿 id 是前端生成的 `d` + base36，长度短；这里只做形状校验，不猜它的规则。 */
const MAX_DRAFT_ID_CHARS = 80;

function cleanDraftId(value) {
  const id = String(value || '').trim();
  if (!id || id.length > MAX_DRAFT_ID_CHARS) return '';
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : '';
}

/** 主档的幂等键：一篇草稿一条，永远是这个值。 */
function primaryImportId(draftId) {
  return `draft:${draftId}`;
}

export async function importDraft(request, env) {
  if (request.method !== 'POST') {
    return fail(405, 'method_not_allowed', '草稿转换只接受 POST');
  }

  // 先看声明长度再读体：草稿正文可能很长，但没必要把几十 MB 读进内存再拒绝
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared && declared > MAX_IMPORT_BODY_BYTES) {
    return fail(413, 'payload_too_large', `请求体太大了（${Math.round(declared / 1024)}KB），单次转换上限约 ${Math.round(MAX_IMPORT_BODY_BYTES / 1024)}KB`);
  }

  let body;
  try {
    body = (await request.json()) || {};
  } catch {
    return fail(400, 'bad_json', '请求不是合法 JSON');
  }

  const draftId = cleanDraftId(body.draftId);
  if (!draftId) return fail(400, 'bad_draft_id', '没拿到草稿 ID，刷新页面再试一次');

  // 与 MyCue 导入同一套无损规范化：去 BOM、统一换行、去首尾空白，别的一个字不动
  const text = normalizeTranscript(body.content);
  if (!text) return fail(400, 'empty_transcript', '这篇草稿还没有正文，没东西可转');

  if (text.length > MAX_TRANSCRIPT_CHARS) {
    return fail(
      413,
      'transcript_too_large',
      `正文 ${text.length} 字，超过单份上限 ${MAX_TRANSCRIPT_CHARS} 字。请把这篇草稿拆成两篇分别转。`
    );
  }

  const title = (String(body.title || '').trim() || '未命名草稿').slice(0, MAX_TITLE_CHARS);
  const rawHash = await transcriptHash(text);
  const asNew = body.asNew === true;
  const now = Math.floor(Date.now() / 1000);

  const primaryId = primaryImportId(draftId);
  // 人明确要「另存一条」时换一个键：同一份内容再点一次仍然幂等，不同内容才是新的一条
  const importId = asNew ? `${primaryId}:${rawHash.slice(0, 12)}` : primaryId;

  const primary = await first(
    env,
    `SELECT id, title, raw_hash, char_count, deleted_at FROM cue_recordings WHERE import_id = ?`,
    [primaryId]
  );

  // 已经有主档，且这次不是「另存」：内容一样就当重复提交，内容不同就拦下来
  if (!asNew && primary) {
    if (primary.raw_hash === rawHash) {
      // 之前删过又重新转一次，多半是想要回来 —— 恢复而不是新建
      let restored = false;
      if (primary.deleted_at) {
        await run(env, `UPDATE cue_recordings SET deleted_at = NULL, updated_at = ? WHERE id = ?`, [now, primary.id]);
        restored = true;
      }
      return json(
        {
          ok: true,
          recordingId: primary.id,
          created: false,
          duplicate: true,
          restored,
          charCount: Number(primary.char_count) || text.length,
          title: primary.title,
          sourceDraftId: draftId,
        },
        200
      );
    }

    // 409 而不是「合并」或「覆盖」：让人自己决定，原文保持原样
    return json(
      {
        ok: false,
        error: {
          code: 'draft_changed',
          message: `这篇草稿改过了（已转过 ${Number(primary.char_count) || 0} 字，现在 ${text.length} 字）。已导入的原文不会被覆盖。`,
        },
        existingRecordingId: primary.id,
        existingCharCount: Number(primary.char_count) || 0,
        newCharCount: text.length,
        title: primary.title,
      },
      409
    );
  }

  const recId = recordingId();
  const verId = transcriptId();

  /**
   * 和 imports.js 同一个套路：两步写在一个 batch（D1 里是事务）——
   * 第一条靠唯一索引兜并发，第二条带 WHERE EXISTS，只有第一条真的插进去了才写文稿，
   * 免得并发请求留下一条没有原文的孤儿录音。
   */
  await batch(env, [
    {
      sql: `INSERT INTO cue_recordings
              (id, title, source_app, source_filename, recorded_at, duration_ms,
               import_id, raw_hash, char_count, source_draft_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(import_id) DO NOTHING`,
      args: [
        recId,
        title,
        'beta-draft',
        '',
        null,
        null,
        importId,
        rawHash,
        text.length,
        draftId,
        now,
        now,
      ],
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
    `SELECT id, title, char_count, deleted_at FROM cue_recordings WHERE import_id = ?`,
    [importId]
  );
  if (!existing) {
    return fail(500, 'import_failed', '保存失败，没有生成录音档案，请重试');
  }

  // 「另存一条」时同一份内容重复点：命中的是之前那条，恢复掉软删即可
  let restored = false;
  if (existing.deleted_at) {
    await run(env, `UPDATE cue_recordings SET deleted_at = NULL, updated_at = ? WHERE id = ?`, [now, existing.id]);
    restored = true;
  }

  const created = existing.id === recId;
  console.log('[cue] draft', created ? 'created' : restored ? 'restored' : 'duplicate', text.length, 'chars');

  return json(
    {
      ok: true,
      recordingId: existing.id,
      created,
      duplicate: !created && !restored,
      restored,
      charCount: Number(existing.char_count) || text.length,
      title: existing.title,
      sourceDraftId: draftId,
    },
    created ? 201 : 200
  );
}
