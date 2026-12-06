/**
 * 「Beta 草稿 → AI 录音文稿」回归测试。
 *
 * 需求里点名的几条，逐条对上：
 *   1. 只在现有 Cue 表上增量，不动原有导入链路 → 设备令牌那条路径另有一份测试
 *   2. 复用管理员登录态与 CSRF，不新增认证 → 无凭据 401、会话缺 CSRF 403
 *   3. 标题与正文原样复制 → 逐字比对
 *   4. 记录来源草稿 ID、幂等不重复 → 重复提交仍一条，sourceDraftId 落库
 *   5. 草稿变了不静默覆盖 → 409，原文一字不改
 *   6. 草稿本身不动 → write_drafts 行数与内容前后一致
 *
 * 库是 node:sqlite 顶的 D1，跑真 SQL。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';
import { MAX_TRANSCRIPT_CHARS } from '../worker/src/cue/security.js';

const ADMIN_TOKEN = 'unit-test-admin-token-draft-77c1';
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
};

beforeEach(async () => {
  await ensureSchema(env);
  for (const table of [
    'cue_recordings',
    'cue_transcript_versions',
    'cue_import_tokens',
    'integration_rates',
    'admin_sessions',
    'write_drafts',
  ]) {
    try {
      env.DB.exec(`DELETE FROM ${table}`);
    } catch {
      /* 首次运行表还没建，忽略 */
    }
  }
});

async function call(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.origin !== null) headers.set('Origin', options.origin || ORIGIN);
  if (options.admin) headers.set('x-admin-token', ADMIN_TOKEN);
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.csrf) headers.set('x-csrf-token', options.csrf);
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
  const setCookie = response.headers.get('set-cookie') || '';
  return { status: response.status, setCookie, cookie: setCookie ? setCookie.split(';')[0] : '', payload };
}

/** 口令换会话 Cookie，返回 { cookie, csrf }。 */
async function login() {
  const res = await call('/api/comments/session', { method: 'POST', body: { token: ADMIN_TOKEN } });
  return { cookie: res.cookie, csrf: (res.payload && res.payload.csrf) || '' };
}

function draftBody(overrides = {}) {
  return {
    draftId: 'd1abc234xyz',
    title: '财务周会：预算复核',
    content: '第一段：上个季度费用超支 12%。\n第二段：下季度把差旅压到 8 万以内。',
    ...overrides,
  };
}

async function convert(overrides = {}, options = {}) {
  return call('/api/cue/recordings/from-draft', {
    method: 'POST',
    admin: true,
    body: draftBody(overrides),
    ...options,
  });
}

async function recordingsCount() {
  const list = await call('/api/cue/recordings', { admin: true });
  return list.payload.total;
}

/** 取某条录音的原文。 */
async function transcriptOf(recordingId) {
  const detail = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  const full = await call(`/api/cue/transcripts/${detail.payload.currentVersionId}`, { admin: true });
  return full.payload.transcript;
}

/* ------------------------------- 1. 认证 -------------------------------- */

test('没有任何凭据：401', async () => {
  const res = await call('/api/cue/recordings/from-draft', { method: 'POST', body: draftBody() });
  assert.equal(res.status, 401);
});

test('会话 Cookie 但没带 CSRF：403，并且不落库', async () => {
  const { cookie } = await login();
  const res = await call('/api/cue/recordings/from-draft', {
    method: 'POST',
    cookie,
    body: draftBody(),
  });
  assert.equal(res.status, 403);
  assert.equal(res.payload.error.code, 'csrf_failed');
  assert.equal(await recordingsCount(), 0);
});

test('会话 Cookie + 正确 CSRF：201（走的是同一套 adminGate）', async () => {
  const { cookie, csrf } = await login();
  const res = await call('/api/cue/recordings/from-draft', {
    method: 'POST',
    cookie,
    csrf,
    body: draftBody(),
  });
  assert.equal(res.status, 201);
  assert.equal(res.payload.created, true);
});

test('跨站来源：403', async () => {
  const res = await call('/api/cue/recordings/from-draft', {
    method: 'POST',
    admin: true,
    origin: 'https://evil.example',
    body: draftBody(),
  });
  assert.equal(res.status, 403);
});

/* ------------------------- 2. 复制与来源记录 ---------------------------- */

test('首次转换：标题与正文逐字一致，记下来源草稿 id', async () => {
  const body = draftBody();
  const res = await convert(body);

  assert.equal(res.status, 201);
  assert.match(res.payload.recordingId, /^cr-/);
  assert.equal(res.payload.sourceDraftId, body.draftId);
  assert.equal(res.payload.charCount, body.content.length);

  const transcript = await transcriptOf(res.payload.recordingId);
  assert.equal(transcript.content, body.content, '正文必须一字不差');
  assert.equal(transcript.versionType, 'original');

  const detail = await call(`/api/cue/recordings/${res.payload.recordingId}`, { admin: true });
  assert.equal(detail.payload.recording.title, body.title);
  assert.equal(detail.payload.recording.sourceDraftId, body.draftId, '详情里要能看出是从草稿来的');
  assert.equal(detail.payload.recording.sourceApp, 'beta-draft');
});

test('标题为空的草稿：兜底成「未命名草稿」，正文照样完整', async () => {
  const res = await convert({ title: '', content: '没有标题的一段话' });
  assert.equal(res.status, 201);
  assert.equal(res.payload.title, '未命名草稿');
  const transcript = await transcriptOf(res.payload.recordingId);
  assert.equal(transcript.content, '没有标题的一段话');
});

test('CRLF / BOM 按无损规范处理，其余字符不动', async () => {
  const res = await convert({ content: '\uFEFF第一行\r\n第二行\r第三行' });
  const transcript = await transcriptOf(res.payload.recordingId);
  assert.equal(transcript.content, '第一行\n第二行\n第三行');
});

/* ------------------------------- 3. 幂等 -------------------------------- */

test('同一篇草稿重复转换：200，不再新建', async () => {
  const first = await convert();
  const again = await convert();

  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.payload.created, false);
  assert.equal(again.payload.duplicate, true);
  assert.equal(again.payload.recordingId, first.payload.recordingId);
  assert.equal(await recordingsCount(), 1, '只能有一条录音');
});

test('两篇不同草稿、内容相同：分别建档（幂等键按草稿 id，不按正文）', async () => {
  const a = await convert({ draftId: 'd-one' });
  const b = await convert({ draftId: 'd-two' });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.payload.recordingId, b.payload.recordingId);
  assert.equal(await recordingsCount(), 2);
});

test('草稿 id 不合法：400，不落库', async () => {
  const res = await convert({ draftId: '../etc/passwd' });
  assert.equal(res.status, 400);
  assert.equal(res.payload.error.code, 'bad_draft_id');
  assert.equal(await recordingsCount(), 0);
});

/* ----------------------- 4. 草稿变了：不覆盖原文 ------------------------ */

test('正文变化后再转换：409，原来那条原文一字不改', async () => {
  const first = await convert({ content: '原来的版本，320 字的时候就是这样' });
  const changed = await convert({ content: '改过的版本，现在多了这么一句' });

  assert.equal(changed.status, 409);
  assert.equal(changed.payload.error.code, 'draft_changed');
  assert.equal(changed.payload.existingRecordingId, first.payload.recordingId);

  const transcript = await transcriptOf(first.payload.recordingId);
  assert.equal(transcript.content, '原来的版本，320 字的时候就是这样', '已导入的原文不能被覆盖');
  assert.equal(await recordingsCount(), 1, '被拦下就不该多出记录');
});

test('明确「另存一条」：新建第二条，两份原文各自独立', async () => {
  const first = await convert({ content: '第一版内容' });
  const forced = await convert({ content: '第二版内容', asNew: true });

  assert.equal(forced.status, 201);
  assert.notEqual(forced.payload.recordingId, first.payload.recordingId);
  assert.equal(await recordingsCount(), 2);

  assert.equal((await transcriptOf(first.payload.recordingId)).content, '第一版内容');
  assert.equal((await transcriptOf(forced.payload.recordingId)).content, '第二版内容');
});

test('「另存一条」重复点同一份内容：仍然幂等', async () => {
  await convert({ content: '第一版' });
  const once = await convert({ content: '第二版', asNew: true });
  const twice = await convert({ content: '第二版', asNew: true });

  assert.equal(once.status, 201);
  assert.equal(twice.status, 200);
  assert.equal(twice.payload.recordingId, once.payload.recordingId);
  assert.equal(await recordingsCount(), 2);
});

/* ---------------------- 5. 边界：空正文 / 超长 -------------------------- */

test('空正文：400，不建记录', async () => {
  const res = await convert({ content: '   \n\t ' });
  assert.equal(res.status, 400);
  assert.equal(res.payload.error.code, 'empty_transcript');
  assert.equal(await recordingsCount(), 0);
});

test('正文超上限：413，说清多少字，且不截断落库', async () => {
  const res = await convert({ content: '字'.repeat(MAX_TRANSCRIPT_CHARS + 5) });
  assert.equal(res.status, 413);
  assert.equal(res.payload.error.code, 'transcript_too_large');
  assert.match(res.payload.error.message, /字/);
  assert.equal(await recordingsCount(), 0);
});

/* --------------------------- 6. 删除后恢复 ------------------------------ */

test('删掉的录音再次转换同一篇草稿：恢复原档，不新建', async () => {
  const first = await convert();
  await call(`/api/cue/recordings/${first.payload.recordingId}`, { method: 'DELETE', admin: true });

  const again = await convert();
  assert.equal(again.status, 200);
  assert.equal(again.payload.restored, true);
  assert.equal(again.payload.recordingId, first.payload.recordingId);

  const detail = await call(`/api/cue/recordings/${first.payload.recordingId}`, { admin: true });
  assert.equal(detail.status, 200, '恢复后详情应该看得到');
});

/* --------------------- 7. 不碰草稿 / 原有链路 --------------------------- */

test('转换不改草稿：write_drafts 前后完全一致', async () => {
  await env.DB.prepare(
    `INSERT INTO write_drafts (id, title, body, tags, created_at, updated_at)
     VALUES (?, ?, ?, '[]', ?, ?)`
  )
    .bind('d1abc234xyz', '财务周会：预算复核', '第一段：上个季度费用超支 12%。', 100, 100)
    .run();

  await convert();

  const row = await env.DB.prepare(`SELECT title, body, updated_at FROM write_drafts WHERE id = ?`)
    .bind('d1abc234xyz')
    .first();
  assert.equal(row.title, '财务周会：预算复核');
  assert.equal(row.body, '第一段：上个季度费用超支 12%。');
  assert.equal(row.updated_at, 100, '草稿的 updated_at 不该被转换动过');

  const count = await env.DB.prepare(`SELECT count(*) AS n FROM write_drafts`).first();
  assert.equal(Number(count.n), 1, '草稿不能被删、也不能多出一条');
});

test('设备令牌那条导入通道照样能用，两条入口互不影响', async () => {
  const fromDraft = await convert({ draftId: 'd-token-check' });
  assert.equal(fromDraft.status, 201);

  // 没有令牌的快捷指令请求仍然是 401：这次改动没有放松原有认证
  const noToken = await call('/api/cue/imports/text', {
    method: 'POST',
    body: { transcriptText: '从快捷指令进来的' },
  });
  assert.equal(noToken.status, 401);
  assert.equal(await recordingsCount(), 1);
});
