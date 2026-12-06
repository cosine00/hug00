/**
 * AI 文稿优化：任务（run）→ 分段（chunk）→ 逐段调用 → 拼装成新版本。
 *
 * 为什么拆成「任务 + 多段 + 多次请求」而不是一次请求跑完
 * ────────────────────────────────────────────────────
 * 20 万字的稿子产出 30 万 token，没有任何一次 HTTP 请求能等到它生成完。
 * 所以按 6000 字切段，一段一次请求，每段结果立刻落库：
 *   · 中途超时/断网只丢当前段，已完成的段不用重跑（断点续跑）；
 *   · 每段都不长，失败重试便宜，也不会把整篇卡在一次长请求上。
 *
 * 防重的核心是「先认领、再调用」
 * ─────────────────────────────
 * 认领是一条带条件的 UPDATE（status + attempts 双条件），改到了才允许调 DeepSeek。
 * 不能反过来——先调 AI、回来再检查有没有别人做过，那等于白花一次钱。
 *
 * 状态约定
 * ────────
 *   run:    running | blocked | done | failed | cancelled
 *           blocked = 有段落被判「内容不合格」，自动流程停下，等人决定重试还是取消
 *   chunk:  pending | processing | done | failed | unknown | rejected | cancelled
 *           failed / unknown 可自动重试；rejected 要人点一次重试；unknown 专指
 *           「上游可能已经算完、但我们没拿到结果」（超时、连接断），和普通失败分开记。
 *
 * 一条铁律：只有全部段落都 done 才会拼装版本；取消、失败、被拦下的任务，
 * 一个字节都不会写进 cue_transcript_versions。
 */

import { all, batch, first, run } from '../db.js';
import { fail, json, randomHex } from '../util.js';
import { CONTEXT_CHARS, planChunks } from './chunk.js';
import {
  buildOptimizeUserMessage,
  OPTIMIZE_MAX_OUTPUT_TOKENS,
  OPTIMIZE_SYSTEM_PROMPT,
  OPTIMIZE_TIMEOUT_MS,
  PROMPT_VERSION,
} from './prompts.js';
import {
  compareNumericFacts,
  LENGTH_FLOOR,
  LENGTH_PASS,
  lengthBand,
  lengthRatio,
  locateFlags,
  parseOptimizeOutput,
  parseReview,
} from './quality.js';
import { loadRecording } from './recordings.js';
import { transcriptId } from './security.js';

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEFAULT_MODEL = 'deepseek-flash';

/** 认领租约：processing 超过这么久没结果，视为执行者已经死了，允许别人接手。 */
const LEASE_SECONDS = 180;
/** 同一段最多自动试几次（含首次）。到顶就转成 rejected，等人决定。 */
const MAX_AUTO_ATTEMPTS = 2;

/** 失败时最多留多少字的模型原文。够看清它改了什么，又不会把单行撑爆（D1 单值上限 2MB）。 */
const RAW_OUTPUT_LIMIT = 2000;

/** 优化是「照着原文整理」，温度要低：越高越容易自作主张。 */
const TEMPERATURE = 0.2;

/* ------------------------------ 序列化 ------------------------------ */

function serializeRun(row) {
  return {
    id: row.id,
    recordingId: row.recording_id,
    sourceVersionId: row.source_version_id,
    status: row.status,
    model: row.model,
    promptVersion: row.prompt_version,
    totalChunks: Number(row.total_chunks || 0),
    doneChunks: Number(row.done_chunks || 0),
    failedChunks: Number(row.failed_chunks || 0),
    totalChars: Number(row.total_chars || 0),
    error: row.error || '',
    versionId: row.version_id || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at || null,
  };
}

function serializeChunk(row) {
  return {
    index: Number(row.idx),
    status: row.status,
    attempts: Number(row.attempts || 0),
    charCount: Number(row.char_count || 0),
    srcChars: Number(row.src_end) - Number(row.src_start),
    ratio: Number(row.ratio || 0),
    error: row.error || '',
    // 失败复盘用：模型这次到底写了什么（已在写库时截断）。前端不展示，留给 API 使用方。
    rawOutput: String(row.raw_output || ''),
    tokensIn: Number(row.tokens_in || 0),
    tokensOut: Number(row.tokens_out || 0),
    flagCount: parseReview(row.flags).length,
    reviewCount: parseReview(row.review).length,
  };
}

/* ------------------------------ 读进度 ------------------------------ */

async function loadRun(env, runId) {
  if (!runId) return null;
  return first(env, `SELECT * FROM cue_processing_runs WHERE id = ?`, [runId]);
}

async function progressOf(env, runId) {
  const rows = await all(
    env,
    `SELECT idx, status, attempts, char_count, ratio, error, flags, review, src_start, src_end,
            raw_output, tokens_in, tokens_out
       FROM cue_processing_chunks WHERE run_id = ? ORDER BY idx`,
    [runId]
  );
  const counts = { pending: 0, processing: 0, done: 0, failed: 0, unknown: 0, rejected: 0, cancelled: 0 };
  let doneChars = 0;
  for (const row of rows) {
    counts[row.status] = (counts[row.status] || 0) + 1;
    if (row.status === 'done') doneChars += Number(row.char_count || 0);
  }
  return { chunks: rows.map(serializeChunk), counts, doneChars, total: rows.length };
}

/** 把段落计数写回 run，并按当前情况决定 run 该处于什么状态。 */
async function syncRun(env, runRow) {
  const progress = await progressOf(env, runRow.id);
  const { counts, doneChars } = progress;
  const now = Math.floor(Date.now() / 1000);
  const pendingWork = counts.pending + counts.processing;
  const retryable = counts.failed + counts.unknown;

  // 还有待办或还能自动重试 → 继续 running；只剩「被判不合格」的段 → blocked 等人
  const status = counts.rejected > 0 && pendingWork === 0 && retryable === 0 ? 'blocked' : 'running';

  await run(
    env,
    `UPDATE cue_processing_runs
        SET status = ?, done_chunks = ?, failed_chunks = ?, updated_at = ?
      WHERE id = ? AND status IN ('running', 'blocked')`,
    [status, counts.done, counts.failed + counts.unknown + counts.rejected, now, runRow.id]
  );

  return { progress, status };
}

/* ------------------------------ 建任务 ------------------------------ */

/** 挑源版本：请求指定 > 当前 active > 最新一条。 */
async function resolveSourceVersion(env, recording, requestedId) {
  if (requestedId) {
    const row = await first(
      env,
      `SELECT id, recording_id, content FROM cue_transcript_versions WHERE id = ?`,
      [requestedId]
    );
    if (!row || row.recording_id !== recording.id) return null;
    return row;
  }
  if (recording.active_transcript_id) {
    const row = await first(
      env,
      `SELECT id, recording_id, content FROM cue_transcript_versions WHERE id = ?`,
      [recording.active_transcript_id]
    );
    if (row && row.recording_id === recording.id) return row;
  }
  return first(
    env,
    `SELECT id, recording_id, content FROM cue_transcript_versions
      WHERE recording_id = ? ORDER BY version_no DESC LIMIT 1`,
    [recording.id]
  );
}

/**
 * 建一个优化任务。
 *
 * 幂等：同一录音已有 running / blocked 的任务，直接把它返回（reused），
 * 不再新建 —— 否则连点两下就是两份钱、两个版本。
 */
export async function createOptimizeRun(request, env, recordingIdValue) {
  const recording = await loadRecording(env, recordingIdValue);
  if (!recording) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  const existing = await first(
    env,
    `SELECT * FROM cue_processing_runs
      WHERE recording_id = ? AND status IN ('running', 'blocked')
      ORDER BY created_at DESC LIMIT 1`,
    [recording.id]
  );
  if (existing) {
    const progress = await progressOf(env, existing.id);
    return json({ ok: true, reused: true, run: serializeRun(existing), chunks: progress.chunks, counts: progress.counts });
  }

  const source = await resolveSourceVersion(env, recording, String((body && body.sourceVersionId) || '').trim());
  if (!source) return fail(400, 'bad_source', '找不到要优化的文稿版本');
  if (!String(source.content || '').trim()) return fail(400, 'empty_source', '这一版正文是空的，没什么可优化');

  const plan = planChunks(source.content);
  if (!plan.length) return fail(400, 'empty_source', '这一版正文是空的，没什么可优化');

  const runId = `run-${crypto.randomUUID()}`;
  const model = String(env.DEEPSEEK_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL;
  const now = Math.floor(Date.now() / 1000);

  // 提示词快照固定在任务上：这个任务的每一段都用这一刻的提示词，
  // 中途改了代码、重新部署，也不会让同一个任务的段落用上两种提示词。
  const statements = [
    {
      sql: `INSERT INTO cue_processing_runs
              (id, recording_id, source_version_id, status, model, prompt_version, prompt_text,
               total_chunks, done_chunks, failed_chunks, total_chars, error, version_id,
               created_at, updated_at, finished_at)
            VALUES (?, ?, ?, 'running', ?, ?, ?, ?, 0, 0, ?, '', '', ?, ?, NULL)`,
      args: [runId, recording.id, source.id, model, PROMPT_VERSION, OPTIMIZE_SYSTEM_PROMPT, plan.length, source.content.length, now, now],
    },
    ...plan.map((chunk) => ({
      sql: `INSERT INTO cue_processing_chunks
              (run_id, idx, src_start, src_end, status, content, flags, ratio, review, char_count, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'pending', '', '[]', 0, '[]', 0, ?, ?)`,
      args: [runId, chunk.index, chunk.start, chunk.end, now, now],
    })),
  ];
  await batch(env, statements);

  const created = await loadRun(env, runId);
  const progress = await progressOf(env, runId);
  return json(
    {
      ok: true,
      reused: false,
      run: serializeRun(created),
      chunks: progress.chunks,
      counts: progress.counts,
    },
    201
  );
}

/* ------------------------------ 读任务 ------------------------------ */

export async function getRun(env, runId) {
  const runRow = await loadRun(env, runId);
  if (!runRow) return fail(404, 'not_found', '这个优化任务不存在');
  const progress = await progressOf(env, runId);
  return json({
    ok: true,
    run: serializeRun(runRow),
    chunks: progress.chunks,
    counts: progress.counts,
    doneChars: progress.doneChars,
  });
}

/**
 * 这篇录音最近一次优化任务 —— 刷新页面 / 换设备回来时靠它把进度接上。
 *
 * 不做「按录音建任务」之外的第二个状态源：前端只信这里读到的 status，
 * 不自己在本地记「我上次跑到第几段」，否则两头一旦不同步就会重复调上游。
 */
export async function listRuns(env, recordingIdValue) {
  const recording = await loadRecording(env, recordingIdValue);
  if (!recording) return fail(404, 'not_found', '这条录音不存在，或者已经被删了');

  const runRow = await first(
    env,
    `SELECT * FROM cue_processing_runs WHERE recording_id = ? ORDER BY created_at DESC LIMIT 1`,
    [recording.id]
  );
  if (!runRow) return json({ ok: true, run: null, chunks: [], counts: null });

  const progress = await progressOf(env, runRow.id);
  return json({
    ok: true,
    run: serializeRun(runRow),
    chunks: progress.chunks,
    counts: progress.counts,
    doneChars: progress.doneChars,
  });
}

/* ------------------------------ 认领分段 ------------------------------ */

/**
 * 认领下一段：先选候选，再用「status + attempts」双条件更新。
 * 改到了才算认领成功；改不到说明别人刚抢走，换一段再来。
 * 只有认领成功才允许调 DeepSeek —— 这一条是防重复扣费的根。
 */
async function claimChunk(env, runId) {
  const now = Math.floor(Date.now() / 1000);
  const staleBefore = now - LEASE_SECONDS;

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = await first(
      env,
      `SELECT idx, status, attempts, src_start, src_end
         FROM cue_processing_chunks
        WHERE run_id = ?
          AND (status = 'pending' OR status = 'failed' OR status = 'unknown'
               OR (status = 'processing' AND claimed_at < ?))
        ORDER BY idx LIMIT 1`,
      [runId, staleBefore]
    );
    if (!candidate) return null;

    const owner = `${randomHex(6)}-${Number(candidate.attempts) + 1}`;
    const claimed = await run(
      env,
      `UPDATE cue_processing_chunks
          SET status = 'processing', claim_owner = ?, claimed_at = ?, attempts = attempts + 1,
              updated_at = ?, error = '', raw_output = ''
        WHERE run_id = ? AND idx = ? AND status = ? AND attempts = ?`,
      [owner, now, now, runId, candidate.idx, candidate.status, candidate.attempts]
    );
    if (claimed.changes === 1) {
      return {
        index: Number(candidate.idx),
        start: Number(candidate.src_start),
        end: Number(candidate.src_end),
        attempts: Number(candidate.attempts) + 1,
        owner,
      };
    }
  }
  return null;
}

/* ----------------------------- 调 DeepSeek ----------------------------- */

/**
 * 一次模型调用。返回结构化结果，不抛异常 —— 调用方要把「哪一类失败」写进段落账本。
 * fatal=true 表示配置或账户层面的问题，重试没有意义，整个任务停下来。
 */
async function callModel(env, { model, messages }) {
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim();
  if (!apiKey) {
    return { ok: false, kind: 'config', fatal: true, message: '还没配 DEEPSEEK_API_KEY（wrangler secret put）' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), OPTIMIZE_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: TEMPERATURE,
        max_tokens: OPTIMIZE_MAX_OUTPUT_TOKENS,
        stream: false,
        // 整理是确定性任务，不要思考链：既省钱，温度也才真正生效
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
      }),
    });
  } catch (error) {
    clearTimeout(timer);
    if (error && error.name === 'AbortError') {
      return {
        ok: false,
        kind: 'timeout',
        fatal: false,
        message: `等了 ${Math.round(OPTIMIZE_TIMEOUT_MS / 1000)} 秒没有回音，这段太长或上游拥塞`,
      };
    }
    return { ok: false, kind: 'network', fatal: false, message: '连不上 DeepSeek，先检查网络再重试' };
  }
  clearTimeout(timer);

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const detail = String(
      (payload && payload.error && payload.error.message) || (payload && payload.message) || ''
    ).slice(0, 160);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, kind: 'auth', fatal: true, message: 'DeepSeek 密钥无效或没权限' };
    }
    if (response.status === 402) {
      return { ok: false, kind: 'balance', fatal: true, message: 'DeepSeek 余额不足' };
    }
    if (response.status === 400) {
      return { ok: false, kind: 'bad_request', fatal: true, message: `DeepSeek 拒绝了请求：${detail || '参数有问题'}` };
    }
    if (response.status === 429) {
      return { ok: false, kind: 'busy', fatal: false, message: 'DeepSeek 排队了，过一会儿再试' };
    }
    return { ok: false, kind: 'upstream', fatal: false, message: `上游返回 ${response.status}${detail ? '：' + detail : ''}` };
  }

  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
  const usage = (payload && payload.usage) || {};

  if (!content.trim()) {
    return { ok: false, kind: 'empty', fatal: false, message: '模型这次没返回内容' };
  }
  if (choice && choice.finish_reason === 'length') {
    return {
      ok: false,
      kind: 'truncated',
      fatal: false,
      message: `结果被 ${OPTIMIZE_MAX_OUTPUT_TOKENS} token 上限截断，这段没有完整产出`,
    };
  }

  return {
    ok: true,
    content,
    tokensIn: Number(usage.prompt_tokens || 0),
    tokensOut: Number(usage.completion_tokens || 0),
    finishReason: String((choice && choice.finish_reason) || ''),
  };
}

/* --------------------------- 段落结果落库 --------------------------- */

async function markChunkDone(env, { runId, index, owner, result, parsed, ratio }) {
  const now = Math.floor(Date.now() / 1000);
  const changed = await run(
    env,
    `UPDATE cue_processing_chunks
        SET status = 'done', content = ?, flags = ?, review = ?, ratio = ?, char_count = ?,
            tokens_in = ?, tokens_out = ?, finish_reason = ?, error = '', claim_owner = '', updated_at = ?
      WHERE run_id = ? AND idx = ? AND claim_owner = ?`,
    [
      parsed.text,
      JSON.stringify(parsed.flags),
      JSON.stringify(result.review || []),
      ratio,
      parsed.text.length,
      Number(result.tokensIn || 0),
      Number(result.tokensOut || 0),
      String(result.finishReason || ''),
      now,
      runId,
      index,
      owner,
    ]
  );
  return changed.changes === 1;
}

/**
 * 记一次失败。
 *   attempts 到顶 → rejected（等人点重试），否则保持可自动重试的 failed / unknown。
 *   unknown 专给超时和网络中断：上游可能已经算完并计了费，不能当成「没发生过」。
 *
 * 顺带把模型这次的原始输出（截断）和 token 用量写进去：
 * 失败不等于没花钱 —— 只留一个错误码，事后再也说不清是模型改错了还是质检误伤。
 */
async function markChunkFailure(env, { runId, index, owner, attempts, code, message, unknown, result }) {
  const now = Math.floor(Date.now() / 1000);
  const exhausted = attempts >= MAX_AUTO_ATTEMPTS;
  const status = exhausted ? 'rejected' : unknown ? 'unknown' : 'failed';
  const text = `${code}: ${String(message || '').slice(0, 300)}`;
  const raw = String((result && result.content) || '').slice(0, RAW_OUTPUT_LIMIT);

  const changed = await run(
    env,
    `UPDATE cue_processing_chunks
        SET status = ?, error = ?, claim_owner = '', raw_output = ?,
            tokens_in = ?, tokens_out = ?, finish_reason = ?, updated_at = ?
      WHERE run_id = ? AND idx = ? AND claim_owner = ?`,
    [
      status,
      text,
      raw,
      Number((result && result.tokensIn) || 0),
      Number((result && result.tokensOut) || 0),
      String((result && result.finishReason) || ''),
      now,
      runId,
      index,
      owner,
    ]
  );
  return { applied: changed.changes === 1, status };
}

/* ------------------------------ 拼装版本 ------------------------------ */

/**
 * 段与段之间的分隔符按原文还原：空行 → 空行，单换行 → 单换行，句子中间硬切的 → 不加。
 *
 * 两处都要看：切段是「在空行之后断开」的，所以那段空行留在**上一段的末尾**，
 * 段与段之间的空隙本身是空的 —— 只看 gap 会把所有空行都丢掉（正文挤成一坨）。
 */
function separatorBetween(source, prevEnd, nextStart) {
  const text = String(source || '');
  const gap = text.slice(prevEnd, nextStart);
  if (/\n[ \t\r]*\n/.test(gap)) return '\n\n';
  if (gap.includes('\n')) return '\n';

  const before = text.slice(Math.max(0, prevEnd - 4), prevEnd);
  if (/\n[ \t\r]*\n\s*$/.test(before)) return '\n\n';
  if (/\n\s*$/.test(before)) return '\n';
  return '';
}

/**
 * 把所有段落拼成一个版本。
 *
 * 幂等靠两道：先查 source_run_id 是否已有版本（另一个请求可能刚装配完），
 * 数据库上还有 idx_cue_transcript_run 唯一索引兜底 —— 撞了就回读那条已存在的。
 */
async function assembleRun(env, runRow) {
  const chunks = await all(
    env,
    `SELECT idx, status, content, flags, review, src_start, src_end, char_count
       FROM cue_processing_chunks WHERE run_id = ? ORDER BY idx`,
    [runRow.id]
  );
  if (!chunks.length || chunks.some((chunk) => chunk.status === 'cancelled')) return null;

  const sourceRow = await first(
    env,
    `SELECT content FROM cue_transcript_versions WHERE id = ?`,
    [runRow.source_version_id]
  );
  const source = String((sourceRow && sourceRow.content) || '');

  const pieces = [];
  const rawFlags = [];
  const review = [];
  const seenFlags = new Set();

  chunks.forEach((chunk, i) => {
    const text = String(chunk.content || '').trim();
    pieces.push(text);

    for (const flag of parseReview(chunk.flags)) {
      // 跨段去重：同一处拿不准的片段，两段都标了就只留一条
      const key = `${flag.quote}|${flag.kind}`;
      if (seenFlags.has(key)) continue;
      seenFlags.add(key);
      rawFlags.push({ ...flag, chunkIndex: Number(chunk.idx) });
    }
    for (const note of parseReview(chunk.review)) review.push({ ...note, chunkIndex: Number(chunk.idx) });

    if (i < chunks.length - 1) {
      pieces.push(separatorBetween(source, Number(chunk.src_end), Number(chunks[i + 1].src_start)));
    }
  });

  const content = pieces.join('');
  // 定位要在**整篇**上算：只在单段里数出现次数，另一段也有同一句话时就漏判了
  const flags = locateFlags(content, rawFlags);
  const ratio = lengthRatio(source.length, content.length);

  // 整体被压得太狠：这不是「某段出问题」，是整篇都不该进版本
  if (ratio < LENGTH_FLOOR) {
    return { error: `全文只保留了原文的 ${Math.round(ratio * 100)}%，疑似被压成了摘要，未生成版本` };
  }
  if (ratio < LENGTH_PASS) {
    review.push({
      type: 'compress',
      ratio: Number(ratio.toFixed(3)),
      message: `全文保留了原文的 ${Math.round(ratio * 100)}%，请重点复核有没有漏掉实质内容`,
    });
  }

  const existing = await first(
    env,
    `SELECT id FROM cue_transcript_versions WHERE source_run_id = ?`,
    [runRow.id]
  );
  if (existing) return { versionId: existing.id, content };

  const now = Math.floor(Date.now() / 1000);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row = await first(
      env,
      `SELECT COALESCE(MAX(version_no), 0) AS n FROM cue_transcript_versions WHERE recording_id = ?`,
      [runRow.recording_id]
    );
    const versionNo = Number((row && row.n) || 0) + 1;
    const versionId = transcriptId();

    try {
      await batch(env, [
        {
          sql: `INSERT INTO cue_transcript_versions
                  (id, recording_id, version_no, version_type, content, char_count, parent_id,
                   source_run_id, review_notes, model, prompt_version, prompt_text, flags, review, created_at)
                VALUES (?, ?, ?, 'optimized', ?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)`,
          args: [
            versionId,
            runRow.recording_id,
            versionNo,
            content,
            content.length,
            runRow.source_version_id,
            runRow.id,
            runRow.model,
            runRow.prompt_version,
            runRow.prompt_text,
            JSON.stringify(flags),
            JSON.stringify(review),
            now,
          ],
        },
        {
          sql: `UPDATE cue_recordings SET active_transcript_id = ?, updated_at = ? WHERE id = ?`,
          args: [versionId, now, runRow.recording_id],
        },
      ]);
      return { versionId, content };
    } catch (error) {
      const message = String((error && error.message) || '');
      if (/unique constraint/i.test(message) && /source_run_id|idx_cue_transcript_run/.test(message)) {
        const won = await first(env, `SELECT id FROM cue_transcript_versions WHERE source_run_id = ?`, [runRow.id]);
        if (won) return { versionId: won.id, content };
      }
      if (!/unique constraint/i.test(message)) throw error;
      // 版本号撞了：重算一次再试
    }
  }

  return { error: '版本号连续冲突，没能写入新版本，请再试一次' };
}

/* ------------------------------- 执行一段 ------------------------------- */

/** 段落失败时的错误码与提示，集中一处，方便前端按 code 给不同文案。 */
const FAILURE_TEXT = {
  bad_json: '模型没有返回合法 JSON',
  empty_text: '模型返回的正文是空的',
  too_short: '结果明显短于原文，疑似被压成了摘要',
  number_changed: '数字或日期与原文对不上',
  truncated: '结果被 token 上限截断',
};

export async function stepRun(request, env, runId) {
  const runRow = await loadRun(env, runId);
  if (!runRow) return fail(404, 'not_found', '这个优化任务不存在');

  let body = {};
  try {
    body = await request.json();
  } catch {
    body = {};
  }

  if (runRow.status === 'cancelled') return fail(409, 'run_cancelled', '这个任务已经取消了');
  if (runRow.status === 'failed') {
    return fail(409, 'run_failed', runRow.error || '这个任务已经失败，重新建一个吧');
  }
  if (runRow.status === 'done') {
    const progress = await progressOf(env, runId);
    return json({ ok: true, finished: true, run: serializeRun(runRow), chunks: progress.chunks, counts: progress.counts });
  }
  if (runRow.status === 'blocked' && !(body && body.retry)) {
    return fail(409, 'run_blocked', '有段落需要人工处理：可以先重试那段，或取消任务');
  }

  // 人工重试：把 rejected 放回待办，只给一次机会（attempts 不清零，避免自动循环烧钱）
  if (body && body.retry) {
    await run(
      env,
      `UPDATE cue_processing_chunks SET status = 'pending', error = '', updated_at = ?
        WHERE run_id = ? AND status = 'rejected'`,
      [Math.floor(Date.now() / 1000), runId]
    );
    await run(
      env,
      `UPDATE cue_processing_runs SET status = 'running', error = '', updated_at = ? WHERE id = ?`,
      [Math.floor(Date.now() / 1000), runId]
    );
    runRow.status = 'running';
  }

  const claimed = await claimChunk(env, runId);
  if (!claimed) {
    // 没有可认领的段：要么全跑完了（该装配），要么还有段在别人手里/等人处理
    const synced = await syncRun(env, runRow);
    const allDone =
      synced.progress.total > 0
      && synced.progress.counts.done === synced.progress.total;
    if (allDone) {
      const assembled = await assembleRun(env, runRow);
      const finished = await finishRun(env, runRow, assembled);
      const progress = await progressOf(env, runId);
      return json({
        ok: true,
        finished: finished.status === 'done',
        run: serializeRun(finished),
        chunks: progress.chunks,
        counts: progress.counts,
      });
    }
    const latest = await loadRun(env, runId);
    const progress = await progressOf(env, runId);
    return json({ ok: true, idle: true, run: serializeRun(latest), chunks: progress.chunks, counts: progress.counts });
  }

  const sourceRow = await first(
    env,
    `SELECT content FROM cue_transcript_versions WHERE id = ?`,
    [runRow.source_version_id]
  );
  const source = String((sourceRow && sourceRow.content) || '');
  const text = source.slice(claimed.start, claimed.end);
  const context = claimed.start > 0 ? source.slice(Math.max(0, claimed.start - CONTEXT_CHARS), claimed.start) : '';

  const messages = [
    // 用任务创建时存下的提示词快照，不是当前代码里的常量
    { role: 'system', content: runRow.prompt_text || OPTIMIZE_SYSTEM_PROMPT },
    {
      role: 'user',
      content: buildOptimizeUserMessage({
        text,
        context,
        index: claimed.index,
        total: Number(runRow.total_chunks),
      }),
    },
  ];

  const result = await callModel(env, { model: runRow.model, messages });

  if (!result.ok) {
    await markChunkFailure(env, {
      runId,
      index: claimed.index,
      owner: claimed.owner,
      attempts: claimed.attempts,
      code: result.kind,
      message: result.message,
      unknown: result.kind === 'timeout' || result.kind === 'network',
      result,
    });

    // 配置/账户层面的问题，继续跑只是浪费：整个任务直接失败
    if (result.fatal) {
      const now = Math.floor(Date.now() / 1000);
      await run(
        env,
        `UPDATE cue_processing_runs SET status = 'failed', error = ?, updated_at = ?, finished_at = ?
          WHERE id = ? AND status IN ('running', 'blocked')`,
        [result.message, now, now, runId]
      );
      const latest = await loadRun(env, runId);
      return fail(502, result.kind === 'config' ? 'ai_not_configured' : 'ai_fatal', result.message);
    }

    const synced = await syncRun(env, runRow);
    const latest = await loadRun(env, runId);
    return json({
      ok: true,
      failed: true,
      error: `${FAILURE_TEXT[result.kind] || result.kind}：${result.message}`,
      run: serializeRun(latest),
      chunks: synced.progress.chunks,
      counts: synced.progress.counts,
    });
  }

  const parsed = parseOptimizeOutput(result.content);
  if (!parsed.ok) {
    await markChunkFailure(env, {
      runId,
      index: claimed.index,
      owner: claimed.owner,
      attempts: claimed.attempts,
      code: parsed.error,
      message: FAILURE_TEXT[parsed.error] || '解析失败',
      unknown: false,
      result,
    });
    const synced = await syncRun(env, runRow);
    const latest = await loadRun(env, runId);
    return json({
      ok: true,
      failed: true,
      error: FAILURE_TEXT[parsed.error] || '解析失败',
      run: serializeRun(latest),
      chunks: synced.progress.chunks,
      counts: synced.progress.counts,
    });
  }

  const ratio = lengthRatio(text.length, parsed.text.length);
  const band = lengthBand(text.length, parsed.text.length);
  if (band === 'failed') {
    await markChunkFailure(env, {
      runId,
      index: claimed.index,
      owner: claimed.owner,
      attempts: claimed.attempts,
      code: 'too_short',
      message: `${parsed.text.length} 字 / 原文 ${text.length} 字，只保留了 ${Math.round(ratio * 100)}%`,
      unknown: false,
      result,
    });
    const synced = await syncRun(env, runRow);
    const latest = await loadRun(env, runId);
    return json({
      ok: true,
      failed: true,
      error: `这一段只保留了原文的 ${Math.round(ratio * 100)}%，疑似被压成了摘要`,
      run: serializeRun(latest),
      chunks: synced.progress.chunks,
      counts: synced.progress.counts,
    });
  }

  const numbers = compareNumericFacts(text, parsed.text);
  if (!numbers.ok) {
    const sample = [...numbers.hardMissing, ...numbers.hardExtra].slice(0, 5).map((item) => item.raw).join('、');
    await markChunkFailure(env, {
      runId,
      index: claimed.index,
      owner: claimed.owner,
      attempts: claimed.attempts,
      code: 'number_changed',
      message: `对不上的数字/日期：${sample || '(未知)'}`,
      unknown: false,
      result,
    });
    const synced = await syncRun(env, runRow);
    const latest = await loadRun(env, runId);
    return json({
      ok: true,
      failed: true,
      error: `数字或日期与原文对不上：${sample || '(未知)'}`,
      run: serializeRun(latest),
      chunks: synced.progress.chunks,
      counts: synced.progress.counts,
    });
  }

  // 待复核事项：压缩带 + 软数字差异，都不拦，只留给人看
  const reviewNotes = [];
  if (band === 'compressed') {
    reviewNotes.push({
      type: 'compress',
      ratio: Number(ratio.toFixed(3)),
      message: `这一段保留了原文的 ${Math.round(ratio * 100)}%，请重点复核有没有漏掉实质内容`,
    });
  }
  for (const item of numbers.soft) {
    reviewNotes.push({
      type: 'number',
      message: `「${item.raw}」在结果里对不上，可能只是换了说法，顺手看一眼`,
    });
  }
  if (parsed.droppedFlags) {
    reviewNotes.push({
      type: 'flag',
      message: `有 ${parsed.droppedFlags} 条待确认标记因为定位不到正文被丢弃`,
    });
  }

  const stored = await markChunkDone(env, {
    runId,
    index: claimed.index,
    owner: claimed.owner,
    result,
    parsed,
    ratio,
  });

  // 认领被别人接手（例如任务取消后重新认领）时，这段结果直接丢弃，不写入
  if (!stored) {
    const latest = await loadRun(env, runId);
    const progress = await progressOf(env, runId);
    return json({ ok: true, discarded: true, run: serializeRun(latest), chunks: progress.chunks, counts: progress.counts });
  }

  const synced = await syncRun(env, runRow);
  let finalRun = await loadRun(env, runId);

  if (
    finalRun.status === 'running'
    && synced.progress.counts.done === synced.progress.total
    && synced.progress.counts.failed === 0
    && synced.progress.counts.unknown === 0
    && synced.progress.counts.rejected === 0
    && synced.progress.total > 0
  ) {
    const assembled = await assembleRun(env, runRow);
    finalRun = await finishRun(env, runRow, assembled);
  }

  const progress = await progressOf(env, runId);
  return json({
    ok: true,
    chunk: { index: claimed.index, status: 'done', ratio: Number(ratio.toFixed(3)) },
    run: serializeRun(finalRun),
    chunks: progress.chunks,
    counts: progress.counts,
  });
}

/** 装配完把 run 收尾：写 done + version_id；装配失败则 failed 并把原因写清楚。 */
async function finishRun(env, runRow, assembled) {
  const now = Math.floor(Date.now() / 1000);
  if (assembled && assembled.error) {
    await run(
      env,
      `UPDATE cue_processing_runs SET status = 'failed', error = ?, updated_at = ?, finished_at = ?
        WHERE id = ? AND status IN ('running', 'blocked')`,
      [assembled.error, now, now, runRow.id]
    );
  } else if (assembled && assembled.versionId) {
    await run(
      env,
      `UPDATE cue_processing_runs SET status = 'done', version_id = ?, error = '',
              updated_at = ?, finished_at = ?
        WHERE id = ? AND status IN ('running', 'blocked')`,
      [assembled.versionId, now, now, runRow.id]
    );
  }
  return loadRun(env, runRow.id);
}

/* ------------------------------- 取消任务 ------------------------------- */

/**
 * 取消：把还没跑完的段落全部标 cancelled，任务置 cancelled。
 *
 * 已经 done 的段落保留（那是花过钱的记录），但它们永远不会被拼成版本 ——
 * 装配只认 status='running' 且全部 done 的任务，取消后连装配的入口都没有。
 */
export async function cancelRun(request, env, runId) {
  const runRow = await loadRun(env, runId);
  if (!runRow) return fail(404, 'not_found', '这个优化任务不存在');
  if (runRow.status === 'done') return fail(409, 'run_finished', '这个任务已经完成了，不需要取消');

  const now = Math.floor(Date.now() / 1000);
  await batch(env, [
    {
      sql: `UPDATE cue_processing_chunks SET status = 'cancelled', claim_owner = '', updated_at = ?
             WHERE run_id = ? AND status IN ('pending', 'processing', 'failed', 'unknown', 'rejected')`,
      args: [now, runId],
    },
    {
      sql: `UPDATE cue_processing_runs SET status = 'cancelled', error = '', updated_at = ?, finished_at = ?
             WHERE id = ? AND status IN ('running', 'blocked')`,
      args: [now, now, runId],
    },
  ]);

  const latest = await loadRun(env, runId);
  const progress = await progressOf(env, runId);
  return json({ ok: true, run: serializeRun(latest), chunks: progress.chunks, counts: progress.counts });
}
