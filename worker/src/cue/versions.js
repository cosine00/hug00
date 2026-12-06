/**
 * 文稿版本：人工新建版本 + 确认。
 *
 * 这个文件只做两件事，但两件事都对应着「不能出错」的原则：
 *
 *   1. 人工编辑一律「基于某版本另存新版本」。
 *      这里没有、将来也不该有「改某个版本正文」的函数 —— 原始转写和 AI 产物都是
 *      历史事实，改了就再也说不清哪句是原话。想改？复制一份人工版。
 *
 *   2. 确认是排他的。
 *      一篇录音只能有一个确认版本，且确认同时把 active 指过去。三句 SQL 放在一个
 *      batch 里跑（D1 的 batch 是事务），顺序是「先撤旧的、再设新的、最后改 active」——
 *      顺序反了会撞唯一索引，因为中间态会短暂出现两个 is_confirmed=1。
 */

import { batch, first, run } from '../db.js';
import { fail, json } from '../util.js';
import { loadRecording } from './recordings.js';
import { MAX_TRANSCRIPT_CHARS, normalizeTranscript, transcriptId } from './security.js';

/** 备注是给人看的短句，不占版面也不该被塞成第二篇正文。 */
const MAX_NOTE_CHARS = 500;

/** 版本号冲突时的重试次数。并发写同一篇录音很少见，三次足够。 */
const INSERT_RETRY = 3;

function isUniqueViolation(error) {
  return /UNIQUE constraint|constraint failed/i.test(String((error && error.message) || ''));
}

/**
 * 人工新建一个版本。
 *
 * 请求：{ parentVersionId, content, note? }
 * 返回：201 + 新版本（含 versionNo），前端拿它去刷新版本条。
 */
export async function createVersion(request, env, recordingIdValue) {
  const recording = await loadRecording(env, recordingIdValue);
  if (!recording) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, 'bad_json', '请求不是合法 JSON');
  }

  const content = normalizeTranscript(body && body.content);
  if (!content) return fail(400, 'empty_content', '正文是空的，存不成新版本');
  if (content.length > MAX_TRANSCRIPT_CHARS) {
    return fail(
      413,
      'content_too_large',
      `正文 ${content.length} 字，超过单份上限 ${MAX_TRANSCRIPT_CHARS} 字。请把这段录音拆开。`
    );
  }

  const parentId = String((body && body.parentVersionId) || '').trim();
  if (!parentId) {
    return fail(400, 'parent_required', '必须说明这一版是基于哪个版本改的');
  }

  const parent = await first(
    env,
    `SELECT id, recording_id, version_type FROM cue_transcript_versions WHERE id = ?`,
    [parentId]
  );
  if (!parent || parent.recording_id !== recording.id) {
    return fail(400, 'bad_parent', '来源版本不属于这篇录音');
  }

  const note = String((body && body.note) || '').trim().slice(0, MAX_NOTE_CHARS);

  // 版本号用「当前最大 +1」，靠 idx_cue_transcript_no 的唯一索引兜并发；
  // 撞了就重算一次，而不是先锁再算（D1 没有行锁可用）。
  for (let attempt = 0; attempt < INSERT_RETRY; attempt += 1) {
    const row = await first(
      env,
      `SELECT COALESCE(MAX(version_no), 0) AS n FROM cue_transcript_versions WHERE recording_id = ?`,
      [recording.id]
    );
    const versionNo = Number((row && row.n) || 0) + 1;
    const id = transcriptId();
    const now = Math.floor(Date.now() / 1000);

    try {
      await run(
        env,
        `INSERT INTO cue_transcript_versions
           (id, recording_id, version_no, version_type, content, char_count,
            parent_id, review_notes, model, prompt_version, prompt_text, flags, created_at)
         VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, '', '', '', '[]', ?)`,
        [id, recording.id, versionNo, content, content.length, parent.id, note, now]
      );
      // 人工改完就把它设成当前版本：人刚保存完，接着看的肯定是这一版。
      // 注意不动 is_confirmed —— 确认要人显式点，保存不等于认可。
      await run(
        env,
        `UPDATE cue_recordings SET active_transcript_id = ?, updated_at = ? WHERE id = ?`,
        [id, now, recording.id]
      );
      return json(
        {
          ok: true,
          version: {
            id,
            recordingId: recording.id,
            versionNo,
            versionType: 'manual',
            charCount: content.length,
            parentId: parent.id,
            isConfirmed: false,
            reviewNotes: note,
            createdAt: now,
          },
        },
        201
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
  }

  return fail(409, 'version_conflict', '同时有别的版本在写入这篇录音，请再试一次');
}

/**
 * 确认某个版本为这篇录音的正式文稿。
 *
 * 幂等：已经确认且 active 就是它，直接回 alreadyConfirmed，不重复写库。
 * 三句写操作在一个 batch 里，任何一句失败整批回滚，不会出现「旧的撤了新的没设上」。
 */
export async function confirmVersion(request, env, versionId) {
  const version = await first(
    env,
    `SELECT id, recording_id, version_no, is_confirmed FROM cue_transcript_versions WHERE id = ?`,
    [versionId]
  );
  if (!version) return fail(404, 'not_found', '这个版本不存在');

  const recording = await loadRecording(env, version.recording_id);
  if (!recording) return fail(404, 'not_found', '这条录音已经被删了，不能确认');

  const now = Math.floor(Date.now() / 1000);
  if (Number(version.is_confirmed) && recording.active_transcript_id === version.id) {
    return json({
      ok: true,
      alreadyConfirmed: true,
      versionId: version.id,
      recordingId: recording.id,
      confirmedAt: null,
    });
  }

  await batch(env, [
    // ① 先撤掉这篇录音里其他的确认（顺序不能和 ② 换，否则中间态撞唯一索引）
    {
      sql: `UPDATE cue_transcript_versions
               SET is_confirmed = 0, confirmed_at = NULL
             WHERE recording_id = ? AND is_confirmed = 1 AND id <> ?`,
      args: [recording.id, version.id],
    },
    // ② 再设这一个
    {
      sql: `UPDATE cue_transcript_versions SET is_confirmed = 1, confirmed_at = ? WHERE id = ?`,
      args: [now, version.id],
    },
    // ③ active 指过去：后续 AI 总结只认 active 且 confirmed 的那一版
    {
      sql: `UPDATE cue_recordings SET active_transcript_id = ?, updated_at = ? WHERE id = ?`,
      args: [version.id, now, recording.id],
    },
  ]);

  return json({
    ok: true,
    alreadyConfirmed: false,
    versionId: version.id,
    recordingId: recording.id,
    versionNo: version.version_no,
    confirmedAt: now,
  });
}
