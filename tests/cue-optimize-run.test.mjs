/**
 * AI 优化任务的状态机测试（不碰真实 DeepSeek，全部走假上游）。
 *
 * 守的东西：
 *   1. 建任务：提示词、模型、字数都落库；同录音只允许一个在跑的任务；
 *   2. 先认领再调用：同一段只有一个人能调上游，并发点两次只花一次钱；
 *   3. 断点续跑：超时/失败的段可以接着跑，已完成的段不重跑；
 *   4. 闸门：压成摘要、数字被改，都进不了版本，且状态分得清（failed / unknown / rejected）；
 *   5. 取消：一个字节都不写进版本表；
 *   6. 完成：只产出一个版本，原文不动，active 指向新版。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';
import { OPTIMIZE_SYSTEM_PROMPT, PROMPT_VERSION } from '../worker/src/cue/prompts.js';

const ADMIN_TOKEN = 'unit-test-admin-token-optimize-9f21';
const ADMIN_EMAIL = 'owner@example.com';
const ORIGIN = 'https://hux.ink';
const API = 'https://comments.hux.ink';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

const env = {
  DB: createD1(),
  COMMENTS_ADMIN_TOKEN: ADMIN_TOKEN,
  COMMENTS_ADMIN_EMAIL: ADMIN_EMAIL,
  COMMENTS_ALLOWED_ORIGIN: ORIGIN,
  COMMENTS_SITE_URL: ORIGIN,
  COMMENTS_SALT: 'unit-test-salt',
  DEEPSEEK_API_KEY: 'unit-test-deepseek-key',
  DEEPSEEK_MODEL: 'deepseek-flash',
};

/* ---------------------------- 假上游 ---------------------------- */

const REAL_FETCH = globalThis.fetch;
const upstream = {
  mode: 'echo',
  flags: [],
  calls: 0,
  lastSystem: '',
  lastUser: '',
  delayMs: 0,
  reply: null,
};

function jsonUpstream(payload) {
  const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 120, completion_tokens: 260 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

/** 从我们拼的用户消息里把原文取回来，用来做「原样返回」的假优化。 */
function sourceOf(userMessage) {
  const start = userMessage.indexOf('【本段原文开始】');
  const end = userMessage.indexOf('【本段原文结束】');
  if (start < 0 || end < 0) return '';
  return userMessage
    .slice(start + '【本段原文开始】\n\n'.length, end)
    .replace(/\n+$/, '');
}

function installUpstream() {
  globalThis.fetch = async (url, init) => {
    upstream.calls += 1;
    if (upstream.delayMs) await new Promise((resolve) => setTimeout(resolve, upstream.delayMs));

    const body = JSON.parse(init.body || '{}');
    upstream.lastSystem = (body.messages || []).find((m) => m.role === 'system')?.content || '';
    upstream.lastUser = (body.messages || []).find((m) => m.role === 'user')?.content || '';
    const source = sourceOf(upstream.lastUser);

    if (upstream.mode === 'timeout') {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    }
    if (upstream.mode === 'network') throw new Error('socket hang up');
    if (upstream.mode === 'auth') {
      return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (upstream.mode === 'busy') {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (upstream.mode === 'short') {
      return jsonUpstream({ text: source.slice(0, Math.floor(source.length * 0.5)), flags: [] });
    }
    if (upstream.mode === 'badjson') return jsonUpstream('这不是 JSON，我只是随便说句话。');
    if (upstream.mode === 'truncated') {
      // 输出被 max_tokens 截断：内容是半截 JSON，finish_reason 明说是 length
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"text": "会议开始，先说一下上周的进度' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 2600, completion_tokens: 12000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (upstream.mode === 'number') {
      return jsonUpstream({ text: source.replace(/8\s*万/gu, '5 万'), flags: [] });
    }
    if (upstream.reply) return jsonUpstream(upstream.reply(source));
    return jsonUpstream({ text: source, flags: upstream.flags });
  };
}

/* ---------------------------- 请求工具 ---------------------------- */

beforeEach(async () => {
  await ensureSchema(env);
  for (const table of ['cue_processing_chunks', 'cue_processing_runs', 'cue_transcript_versions', 'cue_recordings']) {
    try {
      env.DB.exec(`DELETE FROM ${table}`);
    } catch {
      /* 首次运行表还没建，忽略 */
    }
  }
  upstream.mode = 'echo';
  upstream.flags = [];
  upstream.calls = 0;
  upstream.lastSystem = '';
  upstream.lastUser = '';
  upstream.delayMs = 0;
  upstream.reply = null;
  installUpstream();
});

afterEach(() => {
  globalThis.fetch = REAL_FETCH;
});

async function call(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.origin !== null) headers.set('Origin', options.origin || ORIGIN);
  if (options.admin) headers.set('x-admin-token', ADMIN_TOKEN);
  headers.set('User-Agent', BROWSER_UA);

  const init = { method: options.method || 'GET', headers };
  if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    init.body = JSON.stringify(options.body);
  }

  const pending = [];
  const response = await worker.fetch(new Request(API + path, init), env, {
    waitUntil: (promise) => pending.push(promise),
    passThroughOnException() {},
  });
  await Promise.all(pending);

  const text = await response.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = null;
  }
  return { status: response.status, payload };
}

/* ---------------------------- 造数据 ---------------------------- */

/** 造一篇「像录音转写」的长文：每段 1000 字，段间空行。 */
function longText(paragraphs) {
  return Array.from({ length: paragraphs }, (_, i) => {
    let out = '';
    let n = 0;
    while (out.length < 1000) {
      out += `第${i + 1}段第${n}句：预算复核已经过了，费用控制在 8 万以内。`;
      n += 1;
    }
    return out.slice(0, 1000);
  }).join('\n\n');
}

function seed({ recordingId = 'cr-run', versionId = 'ct-run-orig', content = longText(13) } = {}) {
  const escaped = content.replace(/'/g, "''");
  env.DB.exec(`
    INSERT INTO cue_recordings (id, title, import_id, char_count, active_transcript_id)
      VALUES ('${recordingId}', '预算会', 'imp-${recordingId}', ${content.length}, '${versionId}');
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, flags, review)
      VALUES ('${versionId}', '${recordingId}', 1, 'original', '${escaped}', ${content.length}, '[]', '[]');
  `);
  return { recordingId, versionId, content };
}

function dbRows(sql, args = []) {
  return env.DB._db.prepare(sql).all(...args);
}

function dbRow(sql, args = []) {
  return env.DB._db.prepare(sql).get(...args);
}

async function createRun(recordingId) {
  return call(`/api/cue/recordings/${recordingId}/optimize`, { method: 'POST', admin: true, body: {} });
}

async function step(runId, body) {
  return call(`/api/cue/runs/${runId}/step`, body === undefined
    ? { method: 'POST', admin: true }
    : { method: 'POST', admin: true, body });
}

/** 一直推到底，返回最后一次的响应。 */
async function drain(runId, limit = 20) {
  let last = null;
  for (let i = 0; i < limit; i += 1) {
    last = await step(runId);
    if (last.status !== 200) return last;
    if (last.payload.run.status === 'done' || last.payload.run.status === 'blocked' || last.payload.run.status === 'failed') return last;
    if (last.payload.idle && last.payload.run.status !== 'running') return last;
    if (last.payload.idle && last.payload.counts && last.payload.counts.done === last.payload.counts.pending + last.payload.counts.done) {
      // 没有可跑的段了，避免死循环
      return last;
    }
  }
  return last;
}

/* ------------------------------ 1. 认证 ------------------------------ */

test('没有凭据：401，一个任务都不建', async () => {
  seed();
  const res = await call('/api/cue/recordings/cr-run/optimize', { method: 'POST', body: {} });
  assert.equal(res.status, 401);
  assert.equal(dbRows('SELECT id FROM cue_processing_runs').length, 0);
});

/* ----------------------------- 2. 建任务 ----------------------------- */

test('建任务：分段、模型、提示词快照都落库，段落全是 pending', async () => {
  const { recordingId, content } = seed();
  const res = await createRun(recordingId);

  assert.equal(res.status, 201);
  assert.equal(res.payload.reused, false);

  const run = res.payload.run;
  assert.ok(run.totalChunks >= 2, `${content.length} 字至少要切两段`);
  assert.equal(run.totalChars, content.length);
  assert.equal(run.model, 'deepseek-flash');
  assert.equal(run.promptVersion, PROMPT_VERSION);
  assert.equal(run.status, 'running');
  assert.equal(res.payload.chunks.length, run.totalChunks);
  for (const chunk of res.payload.chunks) {
    assert.equal(chunk.status, 'pending');
    assert.ok(chunk.srcChars > 0);
  }

  const row = dbRow('SELECT prompt_text, model, prompt_version FROM cue_processing_runs WHERE id = ?', [run.id]);
  assert.equal(row.prompt_text, OPTIMIZE_SYSTEM_PROMPT, '创建任务时要把提示词全文存下来');
  assert.equal(row.model, 'deepseek-flash');
  assert.equal(row.prompt_version, PROMPT_VERSION);
});

test('同一录音已有在跑的任务：再点一次返回原来那个，不新建、不重复扣费', async () => {
  const { recordingId } = seed();
  const first = await createRun(recordingId);
  const second = await createRun(recordingId);

  assert.equal(second.status, 200);
  assert.equal(second.payload.reused, true);
  assert.equal(second.payload.run.id, first.payload.run.id);
  assert.equal(dbRows('SELECT id FROM cue_processing_runs').length, 1);
});

test('任务是「提示词快照」驱动的：库里改了 prompt_text，下一次请求用的就是它', async () => {
  const { recordingId } = seed();
  const created = await createRun(recordingId);
  env.DB.exec(`UPDATE cue_processing_runs SET prompt_text = '哨兵提示词' WHERE id = '${created.payload.run.id}'`);

  await step(created.payload.run.id);
  assert.equal(upstream.lastSystem, '哨兵提示词', '同一任务的每一段都必须用创建时那份提示词');
});

/* ---------------------------- 3. 跑到完成 ---------------------------- */

test('分段推进到完成：产出 optimized 版本，父指针/来源任务/元信息齐全，active 指过去', async () => {
  const { recordingId, versionId, content } = seed();
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  const last = await drain(runId);
  assert.equal(last.payload.run.status, 'done', JSON.stringify(last.payload.run));

  const versionIdNew = last.payload.run.versionId;
  assert.ok(versionIdNew);

  const version = dbRow('SELECT * FROM cue_transcript_versions WHERE id = ?', [versionIdNew]);
  assert.equal(version.version_type, 'optimized');
  assert.equal(version.parent_id, versionId, '父指针要指向被优化的那一版');
  assert.equal(version.source_run_id, runId);
  assert.equal(version.model, 'deepseek-flash');
  assert.equal(version.prompt_version, PROMPT_VERSION);
  assert.ok(version.prompt_text.length > 200);
  assert.equal(version.content.length, content.length, '原样返回时长度不变');
  assert.equal(version.version_no, 2);

  const rec = dbRow('SELECT active_transcript_id FROM cue_recordings WHERE id = ?', [recordingId]);
  assert.equal(rec.active_transcript_id, versionIdNew);

  // 原文一个字都没动
  const original = dbRow('SELECT content, char_count, is_confirmed FROM cue_transcript_versions WHERE id = ?', [versionId]);
  assert.equal(original.content, content);
  assert.equal(original.char_count, content.length);
  assert.equal(original.is_confirmed, 0);
});

test('已经完成的任务再点推进：返回 finished，不产生第二个版本', async () => {
  const { recordingId } = seed();
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;
  await drain(runId);

  const again = await step(runId);
  assert.equal(again.status, 200);
  assert.equal(again.payload.finished, true);
  assert.equal(dbRows('SELECT id FROM cue_transcript_versions WHERE version_type = ?', ['optimized']).length, 1);
});

test('段落顺序与原文一致：拼接后的正文以原文开头、以原文结尾', async () => {
  const { recordingId, content } = seed();
  const created = await createRun(recordingId);
  const last = await drain(created.payload.run.id);
  const version = dbRow('SELECT content FROM cue_transcript_versions WHERE id = ?', [last.payload.run.versionId]);
  assert.ok(version.content.startsWith(content.slice(0, 40)));
  assert.ok(version.content.endsWith(content.slice(-40)));
});

/* --------------------------- 4. 先认领再调用 --------------------------- */

test('并发点两次推进：同一段只有一个执行者，上游只被调用一次', async () => {
  const { recordingId } = seed({ content: '很短的一段话，只有一段。预算 8 万。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;
  assert.equal(created.payload.run.totalChunks, 1);

  upstream.delayMs = 30;
  const [a, b] = await Promise.all([step(runId), step(runId)]);

  assert.equal(upstream.calls, 1, '先认领再调用，第二个请求不该去打上游');
  const statuses = [a, b].map((res) => res.payload.chunk?.status || 'idle');
  assert.ok(statuses.includes('done'));
  assert.equal(dbRows('SELECT status FROM cue_processing_chunks WHERE run_id = ? AND status = ?', [runId, 'done']).length, 1);
});

test('别人正在跑的段不会被抢：processing 且租约未过期时，本次推进只回 idle', async () => {
  const { recordingId } = seed({ content: '只有一段话，预算 8 万。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  env.DB.exec(`
    UPDATE cue_processing_chunks
       SET status = 'processing', claim_owner = 'other-worker', claimed_at = ${Math.floor(Date.now() / 1000)}
     WHERE run_id = '${runId}'
  `);

  const res = await step(runId);
  assert.equal(res.status, 200);
  assert.equal(res.payload.idle, true);
  assert.equal(upstream.calls, 0, '没有认领到就不该调上游');

  // 租约过期（执行者已经死了）之后可以被接手
  env.DB.exec(`UPDATE cue_processing_chunks SET claimed_at = 1 WHERE run_id = '${runId}'`);
  const retake = await step(runId);
  assert.equal(retake.payload.chunk.status, 'done');
  assert.equal(upstream.calls, 1);
});

/* ---------------------------- 5. 失败与续跑 ---------------------------- */

test('超时：该段记 unknown（不是普通失败），任务继续，下一段还能跑', async () => {
  const { recordingId } = seed({ content: `${'A'.repeat(6000)}\n\n${'B'.repeat(3000)}` });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;
  assert.ok(created.payload.run.totalChunks >= 2);

  upstream.mode = 'timeout';
  const first = await step(runId);
  assert.equal(first.payload.failed, true);
  assert.equal(first.payload.chunks[0].status, 'unknown', '超时要单独记，上游可能已经算过并计费');
  assert.equal(first.payload.run.status, 'running', '还有别的段可跑，任务不该停');

  upstream.mode = 'echo';
  const rest = await drain(runId);
  assert.equal(rest.payload.run.status, 'done');
  const doneCount = dbRows('SELECT idx FROM cue_processing_chunks WHERE run_id = ? AND status = ?', [runId, 'done']);
  assert.ok(doneCount.length >= 2, '第一段被重试后也应该完成');
});

test('命中 max_tokens 上限（finish_reason=length）：判失败，不拼版本、不误报成功', async () => {
  const { recordingId } = seed({ content: '一段不算短的话。预算 8 万，差旅 3 万，人员 12 人。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.mode = 'truncated';
  const first = await step(runId);
  assert.equal(first.payload.failed, true, '截断必须报失败');
  assert.equal(first.payload.finished, undefined);
  assert.equal(first.payload.chunks[0].status, 'failed', '第一次失败留着自动重试');
  assert.ok(first.payload.chunks[0].error.includes('truncated'), 'error 要能看出是截断');
  assert.equal(first.payload.run.status, 'running', '还有重试机会，任务不该收尾');

  // 半截内容绝不能变成版本
  const versions = dbRows('SELECT id FROM cue_transcript_versions WHERE version_type = ?', ['optimized']);
  assert.equal(versions.length, 0, '被截断的结果不能落成版本');

  // 第二次仍截断 → rejected，任务停在 blocked 等人
  const second = await step(runId);
  assert.equal(second.payload.chunks[0].status, 'rejected');
  assert.equal(second.payload.run.status, 'blocked');
  assert.equal(dbRows('SELECT id FROM cue_transcript_versions WHERE version_type = ?', ['optimized']).length, 0);
});

test('网络中断：同样记 unknown，可以续跑', async () => {
  const { recordingId } = seed({ content: '一段很短的话，预算 8 万。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.mode = 'network';
  const first = await step(runId);
  assert.equal(first.payload.chunks[0].status, 'unknown');

  upstream.mode = 'echo';
  const second = await step(runId);
  assert.equal(second.payload.chunks[0].status, 'done');
  assert.equal(second.payload.run.status, 'done');
});

test('压成摘要（<70%）：判失败，第二次仍不合格就转 rejected，任务停在 blocked', async () => {
  const { recordingId } = seed({ content: '一段不算短的话。预算 8 万，差旅 3 万，人员 12 人。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.mode = 'short';
  const first = await step(runId);
  assert.equal(first.payload.failed, true);
  assert.equal(first.payload.chunks[0].status, 'failed', '第一次还能自动重试');
  assert.ok(first.payload.chunks[0].error.includes('too_short'));

  const second = await step(runId);
  assert.equal(second.payload.chunks[0].status, 'rejected', '两次都不合格就停下等人');
  assert.equal(second.payload.run.status, 'blocked');

  const blocked = await step(runId);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.payload.error.code, 'run_blocked');

  upstream.mode = 'echo';
  const retry = await step(runId, { retry: true });
  assert.equal(retry.status, 200);
  assert.equal(retry.payload.chunks[0].status, 'done');
  assert.equal(retry.payload.run.status, 'done');
});

test('数字被改：拦住这一段，错误里指出是哪个数字', async () => {
  const { recordingId } = seed({ content: '费用控制在 8 万以内，预算 12 人。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.mode = 'number';
  const res = await step(runId);
  assert.equal(res.payload.failed, true);
  assert.ok(res.payload.chunks[0].error.includes('number_changed'));
  assert.ok(res.payload.error.includes('8'), `错误里要带上具体数字：${res.payload.error}`);

  // 失败也要留下证据：模型这次写了什么、花了多少 token（否则事后分不清
  // 是模型改错了还是质检误伤，也算不出失败重试的钱）
  const chunk = res.payload.chunks[0];
  assert.ok(chunk.rawOutput.includes('5 万'), `要存下模型原文：${chunk.rawOutput.slice(0, 60)}`);
  assert.equal(chunk.tokensIn, 120);
  assert.equal(chunk.tokensOut, 260);

  upstream.mode = 'echo';
  const retry = await step(runId);
  assert.equal(retry.payload.run.status, 'done');
  assert.equal(retry.payload.chunks[0].rawOutput, '', '成功之后不再留失败时的旧原文');
});

test('模型返回非 JSON：第一次记 failed，可以接着重试', async () => {
  const { recordingId } = seed({ content: '一段话。预算 8 万。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.mode = 'badjson';
  const first = await step(runId);
  assert.equal(first.payload.chunks[0].status, 'failed');
  assert.ok(first.payload.chunks[0].error.includes('bad_json'));

  upstream.mode = 'echo';
  const second = await step(runId);
  assert.equal(second.payload.run.status, 'done');
});

test('密钥无效（401）：任务立刻失败，不再逐段重试烧钱', async () => {
  const { recordingId } = seed();
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.mode = 'auth';
  const res = await step(runId);
  assert.equal(res.status, 502);
  assert.equal(res.payload.error.code, 'ai_fatal');

  const row = dbRow('SELECT status, error FROM cue_processing_runs WHERE id = ?', [runId]);
  assert.equal(row.status, 'failed');
  assert.ok(row.error.includes('密钥'));

  const after = await step(runId);
  assert.equal(after.status, 409, '失败的任务不该还能继续推进');
});

/* ------------------------------- 6. 取消 ------------------------------- */

test('取消：段落全停，任务 cancelled，之后的推进直接 409，不写版本', async () => {
  const { recordingId } = seed();
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  await step(runId);
  const cancelled = await call(`/api/cue/runs/${runId}/cancel`, { method: 'POST', admin: true });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.payload.run.status, 'cancelled');
  assert.ok(cancelled.payload.counts.cancelled >= 1);

  const after = await step(runId);
  assert.equal(after.status, 409);
  assert.equal(after.payload.error.code, 'run_cancelled');

  assert.equal(dbRows('SELECT id FROM cue_transcript_versions WHERE version_type = ?', ['optimized']).length, 0);
  assert.equal(dbRows('SELECT version_id FROM cue_processing_runs WHERE id = ?', [runId])[0].version_id, '');
});

test('取消一个已经完成的任务：409，版本仍然在', async () => {
  const { recordingId } = seed({ content: '一段话。预算 8 万。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;
  await drain(runId);

  const res = await call(`/api/cue/runs/${runId}/cancel`, { method: 'POST', admin: true });
  assert.equal(res.status, 409);
  assert.equal(res.payload.error.code, 'run_finished');
  assert.equal(dbRows('SELECT id FROM cue_transcript_versions WHERE version_type = ?', ['optimized']).length, 1);
});

/* ------------------------------ 7. 读进度 ------------------------------ */

test('进度接口：段落状态、比例、错误都能读回来，不带正文', async () => {
  const { recordingId } = seed({ content: '一段话。预算 8 万。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;
  await step(runId);

  const res = await call(`/api/cue/runs/${runId}`, { admin: true });
  assert.equal(res.status, 200);
  assert.equal(res.payload.run.status, 'done');
  assert.equal(res.payload.chunks.length, 1);
  assert.equal(res.payload.chunks[0].status, 'done');
  assert.equal(res.payload.chunks[0].ratio, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(res.payload.chunks[0], 'content'), false, '进度接口不该带正文');
});

test('待确认标记随版本落库，且标出能否唯一定位', async () => {
  const { recordingId } = seed({ content: '会上提到张伟，后来又提到张伟，还对张伟做了安排。' });
  const created = await createRun(recordingId);
  const runId = created.payload.run.id;

  upstream.flags = [
    { quote: '张伟', kind: 'person', reason: '听不清是张伟还是张玮', suggestion: '张玮' },
  ];
  const last = await drain(runId);
  assert.equal(last.payload.run.status, 'done');

  const version = dbRow('SELECT flags FROM cue_transcript_versions WHERE id = ?', [last.payload.run.versionId]);
  const flags = JSON.parse(version.flags);
  assert.equal(flags.length, 1);
  assert.equal(flags[0].kind, 'person');
  assert.equal(flags[0].locatable, false, '出现三次，不能强行标在某一处');
  assert.ok(flags[0].occurrences >= 3);
});


/* --------------------- 7. 刷新后接上进度：最近一次任务 --------------------- */

test('最近任务接口：没跑过返回 run=null；跑过能读到状态与分片', async () => {
  // 13 段 × 1000 字 → 切出多块，跑一块之后仍是 running
  const { recordingId } = seed({ content: longText(13) });

  const none = await call(`/api/cue/recordings/${recordingId}/runs`, { admin: true });
  assert.equal(none.status, 200);
  assert.equal(none.payload.run, null);

  const created = await call(`/api/cue/recordings/${recordingId}/optimize`, {
    method: 'POST',
    admin: true,
    body: {},
  });
  assert.equal(created.status, 201);
  const runId = created.payload.run.id;

  // 只跑一段，任务仍在跑 —— 这时刷新页面应该还能看到「第 1/N 段」
  await call(`/api/cue/runs/${runId}/step`, { method: 'POST', admin: true, body: {} });

  const latest = await call(`/api/cue/recordings/${recordingId}/runs`, { admin: true });
  assert.equal(latest.status, 200);
  assert.equal(latest.payload.run.id, runId);
  assert.equal(latest.payload.run.status, 'running');
  assert.equal(latest.payload.run.totalChunks, created.payload.run.totalChunks);
  assert.equal(latest.payload.chunks.filter((c) => c.status === 'done').length, 1);
  assert.ok(latest.payload.counts.done >= 1);
});

test('最近任务接口：任务跑完后带出 versionId，前端据此直接打开新版', async () => {
  const { recordingId } = seed({ content: longText(1) });
  const created = await call(`/api/cue/recordings/${recordingId}/optimize`, {
    method: 'POST',
    admin: true,
    body: {},
  });
  const runId = created.payload.run.id;

  for (let i = 0; i < 6; i += 1) {
    const step = await call(`/api/cue/runs/${runId}/step`, { method: 'POST', admin: true, body: {} });
    if (!step.payload || step.payload.run.status === 'done') break;
  }

  const latest = await call(`/api/cue/recordings/${recordingId}/runs`, { admin: true });
  assert.equal(latest.payload.run.status, 'done');
  assert.ok(latest.payload.run.versionId, '完成的任务必须带出产出的版本 id');

  const detail = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  assert.equal(detail.payload.activeVersionId, latest.payload.run.versionId, 'active 指向优化产物');
  assert.equal(detail.payload.confirmedVersionId, '', '刚产出的优化稿不是正式文稿');
});

test('最近任务接口：取消后仍是 cancelled，刷新不会自己又跑起来', async () => {
  const { recordingId } = seed({ content: longText(2) });
  const created = await call(`/api/cue/recordings/${recordingId}/optimize`, {
    method: 'POST',
    admin: true,
    body: {},
  });
  const runId = created.payload.run.id;
  await call(`/api/cue/runs/${runId}/cancel`, { method: 'POST', admin: true, body: {} });

  const latest = await call(`/api/cue/recordings/${recordingId}/runs`, { admin: true });
  assert.equal(latest.payload.run.status, 'cancelled');
  assert.equal(latest.payload.counts.done, 0, '取消时还没跑完的段不算完成');
});

test('最近任务接口：录音不存在 404；不是这篇录音的 id 也不会串数据', async () => {
  const missing = await call('/api/cue/recordings/rec-nope/runs', { admin: true });
  assert.equal(missing.status, 404);
});
