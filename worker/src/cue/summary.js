/**
 * 阶段 3：把「已确认的正式文稿」变成一份纪要。
 *
 * 和阶段 2 的根本区别
 * ──────────────────
 * 优化是「原样整理」，产出一个新版本，输入输出一样长，所以必须分段；
 * 总结是「提炼」，产出一份几百字的纪要，一次请求就够 —— 不切段，也就没有
 * 分段账本、没有断点续跑，只有一条记录、一次调用。
 *
 * 为什么只允许已确认版本
 * ────────────────────
 * 未确认的稿子可能还带着听岔的人名、写错的金额。拿它去总结，错误会从「待核对的一行字」
 * 升级成「纪要里的一个结论」，而看纪要的人根本不知道底下有未核对的东西。
 * 所以入口就查 is_confirmed=1，没有就 409，让界面去提示「先确认一版」。
 *
 * 状态
 * ────
 *   running → done | failed
 * 一次调用要么成、要么败，没有中间态。failed 可以原地重试（保留 attempts 与上次的
 * 模型原文，方便分辨是模型编了数字还是网络断了）。
 */

import { all, first, run } from '../db.js';
import { fail, json, randomHex } from '../util.js';
import { callDeepSeek } from './model.js';
import {
  buildSummaryMessages,
  SUMMARY_MAX_OUTPUT_TOKENS,
  SUMMARY_PROMPT_VERSION,
  SUMMARY_SYSTEM_PROMPT,
  SUMMARY_TIMEOUT_MS,
} from './prompts.js';
import {
  buildSummaryMarkdown,
  compareNumericFacts,
  parseReview,
  parseSummaryOutput,
} from './quality.js';
import { loadRecording } from './recordings.js';

const DEFAULT_MODEL = 'deepseek-flash';

/** 认领租约：超过这么久还没结果，视为执行者已经死了，允许重新认领。 */
const LEASE_SECONDS = 180;

/** 失败时最多留多少字的模型原文（和分段表同一个口径）。 */
const RAW_OUTPUT_LIMIT = 2000;

/** 纪要超过原文这个比例，说明它不是纪要，是摘录。 */
const SUMMARY_TOO_LONG_RATIO = 0.5;

/**
 * 太短的文稿不套这个比例 —— 五分钟的对话整理出来两百字，纪要跟原文一样长是正常的，
 * 那不是「没压住」，是原文本来就短。
 */
const SUMMARY_TOO_LONG_MIN_CHARS = 1500;

/** 列表带几条就够：总结是「最新那份有用」，历史只用于回溯。 */
const LIST_LIMIT = 5;

/* ------------------------------ 序列化 ------------------------------ */

function serializeSummary(row, { withContent = true } = {}) {
  const summary = {
    id: row.id,
    recordingId: row.recording_id,
    sourceVersionId: row.source_version_id,
    status: row.status,
    model: row.model,
    promptVersion: row.prompt_version,
    charCount: Number(row.char_count || 0),
    srcChars: Number(row.src_chars || 0),
    review: parseReview(row.review),
    error: row.error || '',
    tokensIn: Number(row.tokens_in || 0),
    tokensOut: Number(row.tokens_out || 0),
    finishReason: row.finish_reason || '',
    attempts: Number(row.attempts || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at || null,
  };
  if (withContent) {
    summary.content = row.content || '';
    summary.data = parseSummaryData(row.data);
  }
  return summary;
}

/** data 列是 JSON 字符串。坏数据只影响排版，不该让整个详情页 500。 */
function parseSummaryData(raw) {
  try {
    const value = JSON.parse(raw || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

async function loadSummary(env, id) {
  if (!id) return null;
  return first(env, `SELECT * FROM cue_summaries WHERE id = ?`, [id]);
}

/* ------------------------------ 建一次总结 ------------------------------ */

/**
 * 建一次总结。
 *
 * 幂等有两层：
 *   · 同一版本已有一份成功总结 → 直接返回它（created:false），不再花钱；
 *   · 同一版本正在跑 → 返回那一条，不发第二次请求。
 * 只有「换一版源稿」或明确 force 才会新建。
 */
export async function createSummary(request, env, recordingIdValue) {
  const recording = await loadRecording(env, recordingIdValue);
  if (!recording) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }
  const force = Boolean(body && body.force);
  const requestedId = body && body.sourceVersionId ? String(body.sourceVersionId) : '';

  let source = null;
  if (requestedId) {
    const row = await first(
      env,
      `SELECT id, recording_id, version_no, content, is_confirmed FROM cue_transcript_versions WHERE id = ?`,
      [requestedId]
    );
    if (!row || row.recording_id !== recording.id) {
      return fail(404, 'not_found', '这个版本不在这条录音下');
    }
    if (!Number(row.is_confirmed)) {
      return fail(409, 'not_confirmed', '只有确认过的正式文稿才能生成总结，先点「确认这一版」');
    }
    source = row;
  } else {
    source = await first(
      env,
      `SELECT id, recording_id, version_no, content, is_confirmed FROM cue_transcript_versions
        WHERE recording_id = ? AND is_confirmed = 1 LIMIT 1`,
      [recording.id]
    );
    if (!source) {
      return fail(409, 'no_confirmed', '还没有确认的正式文稿。先在详情页点「确认这一版」，再生成总结');
    }
  }

  // 正在跑的那条：同一版本就直接复用，别的版本就告诉人「等一下」
  const running = await first(
    env,
    `SELECT * FROM cue_summaries WHERE recording_id = ? AND status = 'running' ORDER BY created_at DESC LIMIT 1`,
    [recording.id]
  );
  if (running) {
    if (running.source_version_id === source.id) {
      return json({ ok: true, created: false, reused: true, summary: serializeSummary(running) });
    }
    return fail(409, 'busy', '正在总结另一个版本，等它跑完再切版本');
  }

  if (!force) {
    const done = await first(
      env,
      `SELECT * FROM cue_summaries WHERE source_version_id = ? AND status = 'done'
        ORDER BY created_at DESC LIMIT 1`,
      [source.id]
    );
    if (done) {
      return json({ ok: true, created: false, reused: true, summary: serializeSummary(done) });
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const id = `sm-${randomHex(8)}`;
  const model = String(env.DEEPSEEK_MODEL || DEFAULT_MODEL);
  const content = String(source.content || '');

  await run(
    env,
    `INSERT INTO cue_summaries
       (id, recording_id, source_version_id, status, model, prompt_version, prompt_text,
        src_chars, attempts, created_at, updated_at)
     VALUES (?, ?, ?, 'running', ?, ?, ?, ?, 0, ?, ?)`,
    [id, recording.id, source.id, model, SUMMARY_PROMPT_VERSION, SUMMARY_SYSTEM_PROMPT, content.length, now, now]
  );

  const row = await loadSummary(env, id);
  return json({ ok: true, created: true, summary: serializeSummary(row) }, 201);
}

/* ------------------------------ 跑这一次 ------------------------------ */

/** 认领成功才调模型 —— 和分段表同一条铁律：不能先花钱再检查有没有别人做过。 */
async function claimSummary(env, id, owner) {
  const now = Math.floor(Date.now() / 1000);
  const staleBefore = now - LEASE_SECONDS;
  const changed = await run(
    env,
    `UPDATE cue_summaries
        SET status = 'running', claim_owner = ?, claimed_at = ?, attempts = attempts + 1,
            error = '', raw_output = '', finished_at = NULL, updated_at = ?
      WHERE id = ? AND status IN ('running', 'failed')
        AND (claim_owner = '' OR claimed_at < ?)`,
    [owner, now, now, id, staleBefore]
  );
  return changed.changes === 1;
}

async function markSummaryFailed(env, { id, owner, code, message, result }) {
  const now = Math.floor(Date.now() / 1000);
  await run(
    env,
    `UPDATE cue_summaries
        SET status = 'failed', error = ?, claim_owner = '', raw_output = ?,
            tokens_in = ?, tokens_out = ?, finish_reason = ?, updated_at = ?, finished_at = ?
      WHERE id = ? AND claim_owner = ?`,
    [
      `${code}: ${String(message || '').slice(0, 300)}`,
      String((result && result.content) || '').slice(0, RAW_OUTPUT_LIMIT),
      Number((result && result.tokensIn) || 0),
      Number((result && result.tokensOut) || 0),
      String((result && result.finishReason) || ''),
      now,
      now,
      id,
      // 认领已被别人接手时不要覆盖别人的结果
      owner,
    ]
  );
}

/** 只有结构上说得过去、数字也站得住的纪要才落 done。 */
export async function stepSummary(request, env, summaryIdValue) {
  const id = String(summaryIdValue || '');
  const row = await loadSummary(env, id);
  if (!row) return fail(404, 'not_found', '没有这次总结');
  if (row.status === 'done') return json({ ok: true, summary: serializeSummary(row) });

  const owner = randomHex(6);
  const claimed = await claimSummary(env, id, owner);
  if (!claimed) {
    const again = await loadSummary(env, id);
    if (again && again.status === 'done') return json({ ok: true, summary: serializeSummary(again) });
    return fail(409, 'busy', '这次总结正在跑，等它出结果');
  }

  const source = await first(
    env,
    `SELECT content, version_no FROM cue_transcript_versions WHERE id = ?`,
    [row.source_version_id]
  );
  if (!source) {
    await markSummaryFailed(env, { id, owner, code: 'missing_source', message: '源版本已经不在了' });
    return fail(409, 'missing_source', '这份总结对应的文稿版本已经不在了');
  }
  const recording = await first(env, `SELECT title FROM cue_recordings WHERE id = ?`, [row.recording_id]);
  const text = String(source.content || '');

  const result = await callDeepSeek(env, {
    model: row.model || DEFAULT_MODEL,
    messages: buildSummaryMessages({
      text,
      title: (recording && recording.title) || '',
      versionNo: Number(source.version_no || 0),
    }),
    maxTokens: SUMMARY_MAX_OUTPUT_TOKENS,
    timeoutMs: SUMMARY_TIMEOUT_MS,
  });

  if (!result.ok) {
    await markSummaryFailed(env, { id, owner, code: result.kind, message: result.message, result });
    const latest = await loadSummary(env, id);
    return json({ ok: true, failed: true, code: result.kind, message: result.message, summary: serializeSummary(latest) });
  }

  const parsed = parseSummaryOutput(result.content);
  if (!parsed.ok) {
    const message = parsed.error === 'empty_tldr' ? '模型没给出概述，只有零散的条目' : '模型没有返回合法的 JSON';
    await markSummaryFailed(env, { id, owner, code: parsed.error, message, result });
    const latest = await loadSummary(env, id);
    return json({ ok: true, failed: true, code: parsed.error, message, summary: serializeSummary(latest) });
  }

  const content = buildSummaryMarkdown(parsed.data);

  // 修订线：总结里每个数字都必须能在原文里找到。多出来的就是「编的」，
  // 一律写进 review，页面上单独列出来 —— 不拦，因为拦了也没法重试出正确结果。
  const review = [];
  const numeric = compareNumericFacts(text, content);
  for (const fact of numeric.hardExtra.slice(0, 10)) {
    review.push({
      type: 'number',
      value: fact.raw,
      message: `总结里出现了原文没有的数字「${fact.raw}」，核对一下是不是换算或合计出来的`,
    });
  }
  const ratio = text.length ? content.length / text.length : 1;
  if (text.length >= SUMMARY_TOO_LONG_MIN_CHARS && ratio > SUMMARY_TOO_LONG_RATIO) {
    review.push({
      type: 'too_long',
      ratio: Number(ratio.toFixed(3)),
      message: `纪要占原文 ${Math.round(ratio * 100)}%，更像摘录而不是纪要，看要不要再压一版`,
    });
  }

  const now = Math.floor(Date.now() / 1000);
  await run(
    env,
    `UPDATE cue_summaries
        SET status = 'done', content = ?, data = ?, review = ?, char_count = ?,
            tokens_in = ?, tokens_out = ?, finish_reason = ?, error = '',
            claim_owner = '', updated_at = ?, finished_at = ?
      WHERE id = ? AND claim_owner = ?`,
    [
      content,
      JSON.stringify(parsed.data),
      JSON.stringify(review),
      content.length,
      Number(result.tokensIn || 0),
      Number(result.tokensOut || 0),
      String(result.finishReason || ''),
      now,
      now,
      id,
      owner,
    ]
  );

  const latest = await loadSummary(env, id);
  return json({ ok: true, summary: serializeSummary(latest) });
}

/* ------------------------------ 读 ------------------------------ */

export async function getSummary(env, summaryIdValue) {
  const row = await loadSummary(env, String(summaryIdValue || ''));
  if (!row) return fail(404, 'not_found', '没有这次总结');
  return json({ ok: true, summary: serializeSummary(row) });
}

/** 某条录音的总结历史，新的在前。 */
export async function listSummaries(env, recordingIdValue) {
  const recording = await loadRecording(env, recordingIdValue);
  if (!recording) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  const rows = await all(
    env,
    `SELECT * FROM cue_summaries WHERE recording_id = ? ORDER BY created_at DESC LIMIT ?`,
    [recording.id, LIST_LIMIT]
  );

  const latestDone = rows.find((row) => row.status === 'done') || null;

  return json({
    ok: true,
    // 当前「有效」的那份：最新一条成功的总结。没有成功过就是 null。
    latest: latestDone ? serializeSummary(latestDone) : null,
    items: rows.map((row) => serializeSummary(row, { withContent: row.status === 'done' })),
    total: rows.length,
  });
}
