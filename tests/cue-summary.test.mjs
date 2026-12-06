/**
 * 阶段 3 总结的接口测试（不碰真实 DeepSeek，全部走假上游）。
 *
 * 守的东西：
 *   1. 只有已确认的正式文稿能进总结，未确认一律 409，且不留下任何记录；
 *   2. 提示词版本、完整提示词快照、模型名都跟着这次总结落库；
 *   3. 成功时 content（Markdown）与 data（结构化）双份都在，原文与版本表一个字节不动；
 *   4. 输出被 max_tokens 截断 → failed，不落 done，raw_output 留证；
 *   5. 模型编出原文没有的数字 → 落 review，不悄悄当成事实；
 *   6. 鉴权失败是可重试的 failed，重试成功会覆盖成 done；
 *   7. 幂等：同一版本重复生成直接返回那一条，不再花钱。
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';
import { SUMMARY_PROMPT_VERSION, SUMMARY_SYSTEM_PROMPT } from '../worker/src/cue/prompts.js';

const ADMIN_TOKEN = 'unit-test-admin-token-summary-7c31';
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
  calls: 0,
  mode: 'normal',
  reply: null,
  lastUser: '',
  lastBody: null,
};

function jsonUpstream(payload) {
  const content = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return new Response(
    JSON.stringify({
      choices: [{ message: { content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 800, completion_tokens: 420 },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function sourceOf(userMessage) {
  const start = userMessage.indexOf('【文稿开始】');
  const end = userMessage.indexOf('【文稿结束】');
  if (start < 0 || end < 0) return '';
  return userMessage
    .slice(start + '【文稿开始】\n\n'.length, end)
    .replace(/\n+$/, '');
}

function installUpstream() {
  globalThis.fetch = async (url, init) => {
    upstream.calls += 1;
    const body = JSON.parse(init.body || '{}');
    upstream.lastBody = body;
    upstream.lastUser = (body.messages || []).find((m) => m.role === 'user')?.content || '';

    if (upstream.mode === 'network') throw new Error('socket hang up');
    if (upstream.mode === 'auth') {
      return new Response(JSON.stringify({ error: { message: 'invalid api key' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (upstream.mode === 'truncated') {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"title": "预算会", "tldr": "会上先把' }, finish_reason: 'length' }],
          usage: { prompt_tokens: 900, completion_tokens: 4000 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (upstream.mode === 'fence') {
      const body2 = {
        title: '预算会',
        tldr: '会议确认了费用上限，并指定了跟进人。',
        points: ['费用控制在 8 万以内'],
        decisions: ['这一版先按 8 万报'],
        actions: [{ what: '把报价重算一遍', who: '李佳', when: '本周五前' }],
        numbers: [{ value: '8 万', context: '本季度费用上限' }],
        risks: [],
        quotes: [],
      };
      return jsonUpstream('```json\n' + JSON.stringify(body2) + '\n```');
    }
    if (upstream.mode === 'invented') {
      return jsonUpstream({
        title: '预算会',
        tldr: '会议确认了费用上限。',
        points: [],
        decisions: [],
        actions: [],
        numbers: [{ value: '300万', context: '原文里没有这个数' }],
        risks: [],
        quotes: [],
      });
    }
    if (upstream.mode === 'badjson') return jsonUpstream('好的，会议纪要如下：这不是 JSON。');
    if (upstream.mode === 'no_tldr') {
      return jsonUpstream({ title: '预算会', points: ['只有碎片'], decisions: [], actions: [], numbers: [], risks: [], quotes: [] });
    }
    if (upstream.reply) return jsonUpstream(upstream.reply(sourceOf(upstream.lastUser)));
    return jsonUpstream({
      title: '预算会',
      tldr: '会议确认本季度费用上限为 8 万，并指定李佳跟进重算报价。',
      points: ['费用控制在 8 万以内'],
      decisions: ['这一版先按 8 万报'],
      actions: [{ what: '把报价重算一遍', who: '李佳', when: '本周五前' }],
      numbers: [{ value: '8 万', context: '本季度费用上限' }],
      risks: [],
      quotes: [],
    });
  };
}

/* ---------------------------- 请求工具 ---------------------------- */

beforeEach(async () => {
  await ensureSchema(env);
  for (const table of ['cue_summaries', 'cue_processing_chunks', 'cue_processing_runs', 'cue_transcript_versions', 'cue_recordings']) {
    try {
      env.DB.exec(`DELETE FROM ${table}`);
    } catch {
      /* 首次运行表还没建，忽略 */
    }
  }
  upstream.calls = 0;
  upstream.mode = 'normal';
  upstream.reply = null;
  upstream.lastUser = '';
  upstream.lastBody = null;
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

const TRANSCRIPT = [
  '李总：今天主要两件事，一个是本季度费用，一个是报价。',
  '李佳：费用我这边按 8 万做的表，再往上就得到年底才能追。',
  '李总：那就定 8 万，这一版先按 8 万报。报价你重算一遍，本周五前给我。',
  '李佳：好，我周五前把报价重算完，一并把明细发群里。',
].join('\n\n');

/**
 * 造一条录音 + 指定版本。
 * confirmed 决定那一版是不是正式稿 —— 这是本文件几乎所有断言的入口条件。
 */
function seed({ confirmed = true, content = TRANSCRIPT, recordingId = 'cr-sum', versionId = 'ct-sum-orig' } = {}) {
  const escaped = content.replace(/'/g, "''");
  env.DB.exec(`
    INSERT INTO cue_recordings (id, title, import_id, char_count, active_transcript_id)
      VALUES ('${recordingId}', '预算会', 'imp-${recordingId}', ${content.length}, '${versionId}');
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, flags, review, is_confirmed, confirmed_at)
      VALUES ('${versionId}', '${recordingId}', 1, 'original', '${escaped}', ${content.length}, '[]', '[]', ${confirmed ? 1 : 0}, ${confirmed ? 1796500000 : 'NULL'});
  `);
  return { recordingId, versionId, content };
}

function dbRows(sql, args = []) {
  return env.DB._db.prepare(sql).all(...args);
}

function dbRow(sql, args = []) {
  return env.DB._db.prepare(sql).get(...args);
}

async function create(recordingId, body = {}) {
  return call(`/api/cue/recordings/${recordingId}/summary`, { method: 'POST', admin: true, body });
}

async function step(summaryId) {
  return call(`/api/cue/summaries/${summaryId}/step`, { method: 'POST', admin: true });
}

/* ------------------------------ 1. 认证 ------------------------------ */

test('没有凭据：401，一条总结都不建', async () => {
  seed();
  const res = await call('/api/cue/recordings/cr-sum/summary', { method: 'POST', body: {} });
  assert.equal(res.status, 401);
  assert.equal(dbRows('SELECT id FROM cue_summaries').length, 0);
});

/* --------------------------- 2. 只认正式稿 --------------------------- */

test('没有确认版本：409 no_confirmed，不写任何记录', async () => {
  seed({ confirmed: false });
  const res = await create('cr-sum');
  assert.equal(res.status, 409);
  assert.equal(res.payload.error.code, 'no_confirmed');
  assert.equal(dbRows('SELECT id FROM cue_summaries').length, 0);
});

test('指定了一个没确认的版本：409 not_confirmed，同样不写记录', async () => {
  seed({ confirmed: false });
  const res = await create('cr-sum', { sourceVersionId: 'ct-sum-orig' });
  assert.equal(res.status, 409);
  assert.equal(res.payload.error.code, 'not_confirmed');
  assert.equal(dbRows('SELECT id FROM cue_summaries').length, 0);
});

/* ---------------------------- 3. 建 + 跑 ---------------------------- */

test('建总结：记录模型、提示词版本与完整快照，状态 running，段落表不受影响', async () => {
  const { recordingId, versionId, content } = seed();
  const res = await create(recordingId);

  assert.equal(res.status, 201);
  assert.equal(res.payload.created, true);

  const row = dbRow('SELECT * FROM cue_summaries WHERE id = ?', [res.payload.summary.id]);
  assert.equal(row.status, 'running');
  assert.equal(row.source_version_id, versionId);
  assert.equal(row.model, 'deepseek-flash');
  assert.equal(row.prompt_version, SUMMARY_PROMPT_VERSION);
  assert.equal(row.prompt_text, SUMMARY_SYSTEM_PROMPT);
  assert.equal(row.src_chars, content.length);
  // 总结完全不碰分段账本
  assert.equal(dbRows('SELECT idx FROM cue_processing_chunks').length, 0);
});

test('跑总结：得到 Markdown + 结构化两份内容，原文与版本表一个字节不动', async () => {
  const { recordingId, versionId, content } = seed();
  const created = await create(recordingId);
  const summaryId = created.payload.summary.id;

  const res = await step(summaryId);
  assert.equal(res.status, 200);
  assert.equal(res.payload.failed, undefined);

  const summary = res.payload.summary;
  assert.equal(summary.status, 'done');
  assert.equal(summary.charCount > 0, true);
  assert.match(summary.content, /^# 预算会/);
  assert.match(summary.content, /## 待办/);
  assert.match(summary.content, /- 把报价重算一遍（李佳 · 本周五前）/);
  assert.equal(summary.data.tldr.includes('8 万'), true);
  assert.equal(summary.data.actions.length, 1);
  assert.equal(summary.tokensIn, 800);
  assert.equal(summary.tokensOut, 420);

  // 请求参数：模型、输出上限、JSON 模式
  assert.equal(upstream.lastBody.model, 'deepseek-flash');
  assert.equal(upstream.lastBody.max_tokens, 4000);
  assert.equal(upstream.lastBody.response_format.type, 'json_object');
  assert.equal(upstream.lastBody.temperature, 0.2);

  // 原文、版本表、确认状态都不动
  const version = dbRow('SELECT * FROM cue_transcript_versions WHERE id = ?', [versionId]);
  assert.equal(version.content, content);
  assert.equal(version.is_confirmed, 1);
  assert.equal(dbRows('SELECT id FROM cue_transcript_versions').length, 1);
  assert.equal(dbRow('SELECT active_transcript_id AS a FROM cue_recordings WHERE id = ?', [recordingId]).a, versionId);
});

test('模型套了 Markdown 围栏：照样能解析', async () => {
  seed();
  upstream.mode = 'fence';
  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);
  assert.equal(res.payload.summary.status, 'done');
  assert.match(res.payload.summary.content, /预算会/);
});

/* ---------------------------- 4. 失败的几种 ---------------------------- */

test('输出被 max_tokens 截断：failed，不落 done，raw_output 留证', async () => {
  seed();
  upstream.mode = 'truncated';
  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);

  assert.equal(res.payload.failed, true);
  assert.equal(res.payload.code, 'truncated');
  const row = dbRow('SELECT * FROM cue_summaries WHERE id = ?', [created.payload.summary.id]);
  assert.equal(row.status, 'failed');
  assert.equal(row.content, '');
  assert.ok(row.raw_output.startsWith('{"title"'), `要留下模型原文：${row.raw_output}`);
  assert.ok(row.error.startsWith('truncated'));
});

test('模型返回非 JSON：failed code=bad_json', async () => {
  seed();
  upstream.mode = 'badjson';
  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);
  assert.equal(res.payload.failed, true);
  assert.equal(res.payload.code, 'bad_json');
});

test('只有条目没有概述（缺 tldr）：failed code=empty_tldr', async () => {
  seed();
  upstream.mode = 'no_tldr';
  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);
  assert.equal(res.payload.failed, true);
  assert.equal(res.payload.code, 'empty_tldr');
});

test('鉴权失败：failed 且可重试，重试成功覆盖成 done', async () => {
  seed();
  upstream.mode = 'auth';
  const created = await create('cr-sum');
  const first = await step(created.payload.summary.id);
  assert.equal(first.payload.failed, true);
  assert.equal(first.payload.code, 'auth');

  upstream.mode = 'normal';
  const second = await step(created.payload.summary.id);
  assert.equal(second.payload.summary.status, 'done');
  assert.equal(dbRow('SELECT status FROM cue_summaries WHERE id = ?', [created.payload.summary.id]).status, 'done');
});

/* ------------------------------ 5. 数字 ------------------------------ */

test('总结里出现原文没有的数字：落 review，不当成事实', async () => {
  seed();
  upstream.mode = 'invented';
  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);

  const summary = res.payload.summary;
  assert.equal(summary.status, 'done');
  const hit = summary.review.find((item) => item.type === 'number');
  assert.ok(hit, `要有数字提示：${JSON.stringify(summary.review)}`);
  assert.match(hit.message, /300万|300/);
});

test('纪要长度正常时不报 too_long', async () => {
  seed();
  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);
  assert.equal(res.payload.summary.review.some((item) => item.type === 'too_long'), false);
});

test('长文稿却写出跟原文一样长的「纪要」：标 too_long，但照样出稿', async () => {
  // 2000 字以上的原文，才适用「纪要不该超过原文一半」这条
  const long = Array.from({ length: 70 }, (_, i) => `第 ${i + 1} 段：预算复核已经过了，费用控制在 8 万以内。`).join('\n\n');
  seed({ content: long });
  upstream.reply = (source) => ({
    title: '预算会',
    // 把原文整段抄进 tldr —— 这不是纪要，是摘录
    tldr: source.slice(0, Math.floor(source.length * 0.7)).replace(/\n+/g, ' '),
    points: [],
    decisions: [],
    actions: [],
    numbers: [],
    risks: [],
    quotes: [],
  });

  const created = await create('cr-sum');
  const res = await step(created.payload.summary.id);
  const summary = res.payload.summary;
  assert.equal(summary.status, 'done', '这是提醒，不是失败');
  const hit = summary.review.find((item) => item.type === 'too_long');
  assert.ok(hit, `要有 too_long 提示：${JSON.stringify(summary.review)}`);
  assert.ok(hit.ratio > 0.5);
});

/* --------------------------- 8. 纯函数解析 --------------------------- */

test('parseSummaryOutput：围栏能救、缺 tldr 判失败、超量条目被裁掉', async () => {
  const { parseSummaryOutput } = await import('../worker/src/cue/quality.js');

  const fenced = parseSummaryOutput(
    '```json\n' + JSON.stringify({ title: 'T', tldr: '概览', points: ['a', 'b'] }) + '\n```'
  );
  assert.equal(fenced.ok, true);
  assert.deepEqual(fenced.data.points, ['a', 'b']);
  assert.deepEqual(fenced.data.actions, [], '没给的字段补空数组，不留 undefined');

  assert.equal(parseSummaryOutput(JSON.stringify({ title: 'T', points: ['只有碎片'] })).error, 'empty_tldr');
  assert.equal(parseSummaryOutput('完全不是 JSON').error, 'bad_json');

  const many = parseSummaryOutput(
    JSON.stringify({ title: 'T', tldr: '概览', points: Array.from({ length: 40 }, (_, i) => `p${i}`) })
  );
  assert.equal(many.data.points.length, 20, '要点最多 20 条');
});

test('buildSummaryMarkdown：没有的段落整段不出现，待办留空写「未指定」', async () => {
  const { buildSummaryMarkdown } = await import('../worker/src/cue/quality.js');
  const md = buildSummaryMarkdown({
    title: '预算会',
    tldr: '概览',
    points: ['要点一'],
    decisions: [],
    actions: [{ what: '重算报价', who: '', when: '本周五前' }],
    numbers: [{ value: '8 万', context: '' }],
    risks: [],
    quotes: [],
  });
  assert.match(md, /^# 预算会/);
  assert.match(md, /## 关键信息/);
  assert.ok(!md.includes('## 已定的事'), '空段落不出现');
  assert.match(md, /- 重算报价（未指定 · 本周五前）/);
  assert.match(md, /- 8 万\n?$/m, '没有 context 就只写数值');
});

/* ------------------------------ 6. 幂等 ------------------------------ */

test('同一版本重复生成：返回同一条，不再花钱', async () => {
  seed();
  const created = await create('cr-sum');
  await step(created.payload.summary.id);
  const callsAfterFirst = upstream.calls;

  const again = await create('cr-sum');
  assert.equal(again.status, 200);
  assert.equal(again.payload.created, false);
  assert.equal(again.payload.summary.id, created.payload.summary.id);
  assert.equal(upstream.calls, callsAfterFirst, '复用不该再调一次模型');

  // 明确 force 才会新建一条
  const forced = await create('cr-sum', { force: true });
  assert.equal(forced.status, 201);
  assert.notEqual(forced.payload.summary.id, created.payload.summary.id);
});

test('已经 done 的总结再调 step：直接返回，不再调模型', async () => {
  seed();
  const created = await create('cr-sum');
  await step(created.payload.summary.id);
  const calls = upstream.calls;
  const res = await step(created.payload.summary.id);
  assert.equal(res.payload.summary.status, 'done');
  assert.equal(upstream.calls, calls);
});

/* ------------------------------ 7. 列表 ------------------------------ */

test('总结历史：latest 指向最新成功那条，失败的也在列表里', async () => {
  seed();
  const created = await create('cr-sum');
  await step(created.payload.summary.id);

  upstream.mode = 'badjson';
  const bad = await create('cr-sum', { force: true });
  await step(bad.payload.summary.id);

  const res = await call('/api/cue/recordings/cr-sum/summaries', { admin: true });
  assert.equal(res.status, 200);
  assert.equal(res.payload.items.length, 2);
  assert.equal(res.payload.latest.id, created.payload.summary.id);
  assert.equal(res.payload.latest.status, 'done');
});

test('别人的录音 id 查不到：404', async () => {
  seed();
  const res = await call('/api/cue/recordings/nope/summaries', { admin: true });
  assert.equal(res.status, 404);
});
