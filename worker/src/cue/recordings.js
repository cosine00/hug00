/**
 * 录音档案的读接口。
 *
 * 阶段 1 只做「看」和「整理」：列表、搜索、详情、改标题、删除。
 * 优化与总结在后面的阶段，这里不预留半成品接口 —— 宁可没有，也不要有返回假数据的桩。
 *
 * 一条原则：列表永远不读全文。
 * D1 按行取数，`content` 和行一起读出来就是几百 KB × N 条。所以列表只查摘要字段，
 * 全文单独按版本 id 取；`char_count` 早就冗余在表里，列表想显示字数不用回头读正文。
 */

import { all, first, run } from '../db.js';
import { fail, json } from '../util.js';
import { MAX_TITLE_CHARS } from './security.js';

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/**
 * LIKE 里的通配符要转义掉，否则搜「100%」会把 % 当成通配符，搜出一堆无关的东西。
 * 转义符用反斜杠，SQL 里配 ESCAPE '\'。
 */
function likePattern(input) {
  const value = String(input || '').trim();
  if (!value) return '';
  return '%' + value.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
}

function serializeRecording(row) {
  return {
    id: row.id,
    title: row.title,
    sourceApp: row.source_app,
    sourceFilename: row.source_filename,
    recordedAt: row.recorded_at || null,
    durationMs: row.duration_ms || null,
    charCount: row.char_count || 0,
    activeTranscriptId: row.active_transcript_id || null,
    // 从 Beta 草稿转过来的会带上来源草稿 id；MyCue 直接导入的是空串
    sourceDraftId: row.source_draft_id || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // 阶段 1 只有原始转写；字段先留着，后面加优化稿时前端不用改结构
    versions: Number(row.versions || 0),
    status: Number(row.confirmed || 0) > 0 ? 'confirmed' : 'raw',
  };
}

/** flags 存的是 JSON 字符串。坏数据不该让整个详情页 500，解析失败就当空数组。 */
function parseFlags(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/**
 * 版本条要的东西一次给全：谁生成的（model / promptVersion）、标了哪些待确认（flags）、
 * 是不是当前版本（isActive）、有没有被确认（isConfirmed）。
 */
function serializeVersion(row, currentId) {
  return {
    id: row.id,
    versionNo: row.version_no,
    versionType: row.version_type,
    charCount: row.char_count,
    parentId: row.parent_id || null,
    sourceRunId: row.source_run_id || null,
    reviewNotes: row.review_notes || '',
    model: row.model || '',
    promptVersion: row.prompt_version || '',
    flags: parseFlags(row.flags),
    review: parseFlags(row.review),
    isConfirmed: Boolean(row.is_confirmed),
    confirmedAt: row.confirmed_at || null,
    isActive: Boolean(currentId && row.id === currentId),
    createdAt: row.created_at,
  };
}

/* --------------------------------- 列表 ---------------------------------- */

export async function listRecordings(env, url) {
  const params = url.searchParams;
  const query = String(params.get('q') || '').trim();
  const pattern = likePattern(query);
  const limit = Math.min(Math.max(Number(params.get('limit')) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const offset = Math.max(Number(params.get('offset')) || 0, 0);

  const where = ['r.deleted_at IS NULL'];
  const args = [];
  if (pattern) {
    where.push(`(r.title LIKE ? ESCAPE '\\' OR r.source_filename LIKE ? ESCAPE '\\')`);
    args.push(pattern, pattern);
  }
  // 阶段 1 还没有优化稿，这个筛选先只区分「有原始 / 无原始」，接口形态先定下来
  const status = String(params.get('status') || '').trim();
  if (status === 'empty') {
    where.push(`NOT EXISTS (SELECT 1 FROM cue_transcript_versions v WHERE v.recording_id = r.id)`);
  } else if (status === 'raw') {
    where.push(`EXISTS (SELECT 1 FROM cue_transcript_versions v WHERE v.recording_id = r.id)`);
  }

  const clause = where.join(' AND ');
  const rows = await all(
    env,
    `SELECT r.id, r.title, r.source_app, r.source_filename, r.recorded_at, r.duration_ms,
            r.char_count, r.active_transcript_id, r.source_draft_id, r.created_at, r.updated_at,
            (SELECT count(*) FROM cue_transcript_versions v WHERE v.recording_id = r.id) AS versions,
            (SELECT count(*) FROM cue_transcript_versions v
               WHERE v.recording_id = r.id AND v.is_confirmed = 1) AS confirmed
       FROM cue_recordings r
      WHERE ${clause}
      ORDER BY COALESCE(r.recorded_at, r.created_at) DESC
      LIMIT ? OFFSET ?`,
    [...args, limit, offset]
  );

  const totalRow = await first(
    env,
    `SELECT count(*) AS n FROM cue_recordings r WHERE ${clause}`,
    args
  );

  return json({
    ok: true,
    items: rows.map(serializeRecording),
    total: Number((totalRow && totalRow.n) || 0),
    hasMore: rows.length === limit,
    query,
  });
}

/* --------------------------------- 详情 ---------------------------------- */

async function loadRecording(env, id) {
  if (!id) return null;
  return first(
    env,
    `SELECT * FROM cue_recordings WHERE id = ? AND deleted_at IS NULL`,
    [id]
  );
}

/** 供 versions.js 复用：它要确认「版本所属的录音还在」。 */
export { loadRecording };

export async function getRecording(env, id) {
  const row = await loadRecording(env, id);
  if (!row) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  const versions = await all(
    env,
    `SELECT id, version_no, version_type, char_count, parent_id, source_run_id,
            review_notes, model, prompt_version, flags, review, is_confirmed, confirmed_at, created_at
       FROM cue_transcript_versions
      WHERE recording_id = ?
      ORDER BY version_no`,
    [row.id]
  );

  // 当前版本：优先 active，其次最新一条。前端拿它去取全文。
  const current =
    row.active_transcript_id ||
    (versions.length ? versions[versions.length - 1].id : null);
  // 「当前工作版本」和「已确认的正式版本」是两件事：
  // 人工另存新版之后 active 会移过去，但上一份的确认不该被悄悄撤掉。
  const confirmed = versions.find((v) => Number(v.is_confirmed) === 1);

  return json({
    ok: true,
    recording: serializeRecording({ ...row, versions: versions.length, confirmed: versions.filter((v) => v.is_confirmed).length }),
    versions: versions.map((v) => serializeVersion(v, current)),
    currentVersionId: current,
    activeVersionId: row.active_transcript_id || '',
    confirmedVersionId: confirmed ? confirmed.id : '',
  });
}

export async function listTranscripts(env, recordingId) {
  const row = await loadRecording(env, recordingId);
  if (!row) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  const versions = await all(
    env,
    `SELECT id, version_no, version_type, char_count, parent_id, model, prompt_version,
            is_confirmed, confirmed_at, created_at
       FROM cue_transcript_versions
      WHERE recording_id = ?
      ORDER BY version_no`,
    [row.id]
  );

  const current =
    row.active_transcript_id ||
    (versions.length ? versions[versions.length - 1].id : null);

  return json({
    ok: true,
    versions: versions.map((v) => ({
      id: v.id,
      versionNo: v.version_no,
      versionType: v.version_type,
      charCount: v.char_count,
      parentId: v.parent_id || null,
      model: v.model || '',
      promptVersion: v.prompt_version || '',
      isConfirmed: Boolean(v.is_confirmed),
      confirmedAt: v.confirmed_at || null,
      isActive: Boolean(current && v.id === current),
      createdAt: v.created_at,
    })),
  });
}

/** 单版本全文。复制、导出、对比都走这里。 */
export async function getTranscript(env, id) {
  const row = await first(
    env,
    `SELECT v.*, r.title AS recording_title, r.deleted_at AS recording_deleted
       FROM cue_transcript_versions v
       JOIN cue_recordings r ON r.id = v.recording_id
      WHERE v.id = ?`,
    [id]
  );
  if (!row || row.recording_deleted) return fail(404, 'not_found', '这份文稿不存在，或者所属录音已被删除');

  return json({
    ok: true,
    transcript: {
      id: row.id,
      recordingId: row.recording_id,
      recordingTitle: row.recording_title,
      versionNo: row.version_no,
      versionType: row.version_type,
      content: row.content,
      charCount: row.char_count,
      parentId: row.parent_id || null,
      reviewNotes: row.review_notes || '',
      model: row.model || '',
      promptVersion: row.prompt_version || '',
      flags: parseFlags(row.flags),
      review: parseFlags(row.review),
      isConfirmed: Boolean(row.is_confirmed),
      confirmedAt: row.confirmed_at || null,
      createdAt: row.created_at,
    },
  });
}

/* ------------------------------- 改 / 删 -------------------------------- */

export async function updateRecording(request, env, id) {
  const row = await loadRecording(env, id);
  if (!row) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, 'bad_json', '请求不是合法 JSON');
  }

  const title = String((body && body.title) || '').trim();
  if (!title) return fail(400, 'empty_title', '标题不能为空');
  if (title.length > MAX_TITLE_CHARS) {
    return fail(400, 'title_too_long', `标题最多 ${MAX_TITLE_CHARS} 个字`);
  }

  const now = Math.floor(Date.now() / 1000);
  await run(env, `UPDATE cue_recordings SET title = ?, updated_at = ? WHERE id = ?`, [title, now, row.id]);

  return json({ ok: true, recording: serializeRecording({ ...row, title, updated_at: now }) });
}

/**
 * 删除 = 软删。
 *
 * 不物理删的理由：文稿版本、之后的 AI 处理记录都挂在它下面，硬删要连着清一堆表，
 * 而且删错就没得救。软删之后列表和详情都看不到，但数据还在，真要恢复是改一个字段。
 */
export async function deleteRecording(env, id) {
  const row = await loadRecording(env, id);
  if (!row) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  const now = Math.floor(Date.now() / 1000);
  await run(env, `UPDATE cue_recordings SET deleted_at = ?, updated_at = ? WHERE id = ?`, [now, now, row.id]);

  return json({ ok: true, deleted: true, id: row.id });
}
