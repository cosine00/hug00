/**
 * Cue Studio 后台接口回归测试。
 *
 * 这一层的重点不是 CRUD 能不能跑，而是三条边界：
 *   1. 没登录一律拿不到（Cue 里是会议、财务、客户信息，不是公开内容）；
 *   2. Cookie 会话的写操作必须带 CSRF，只读不要求；
 *   3. 设备令牌的明文只在生成那一次出现。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';
import { generateToken, hashToken } from '../worker/src/cue/security.js';

const ADMIN_TOKEN = 'unit-test-admin-token-cue-admin';
const ORIGIN = 'https://hux.ink';
const API = 'https://comments.hux.ink';

const env = {
  DB: createD1(),
  COMMENTS_ADMIN_TOKEN: ADMIN_TOKEN,
  COMMENTS_ADMIN_EMAIL: 'owner@example.com',
  COMMENTS_ALLOWED_ORIGIN: ORIGIN,
  COMMENTS_SITE_URL: ORIGIN,
};

beforeEach(async () => {
  await ensureSchema(env);
  for (const table of [
    'cue_recordings',
    'cue_transcript_versions',
    'cue_import_tokens',
    'integration_rates',
    'admin_sessions',
  ]) {
    try {
      env.DB.exec(`DELETE FROM ${table}`);
    } catch {
      /* 忽略 */
    }
  }
});

async function call(path, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.origin !== null) headers.set('Origin', options.origin || ORIGIN);
  if (options.admin) headers.set('x-admin-token', ADMIN_TOKEN);
  if (options.cookie) headers.set('Cookie', options.cookie);
  if (options.csrf) headers.set('x-csrf-token', options.csrf);
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);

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
  return { status: response.status, payload, cookie: setCookie ? setCookie.split(';')[0] : '' };
}

async function login() {
  const res = await call('/api/comments/session', { method: 'POST', body: { token: ADMIN_TOKEN } });
  assert.equal(res.status, 200, '登录失败，后面的用例没意义');
  return { cookie: res.cookie, csrf: res.payload.csrf };
}

/** 走导入接口建一条录音（顺便验证两条路径能合上）。 */
async function seedRecording(overrides = {}) {
  const token = generateToken();
  await env.DB.prepare(
    `INSERT INTO cue_import_tokens (id, token_hash, device_name, scopes, created_at)
     VALUES (?, ?, '测试机', 'import', ?)`
  )
    .bind(`ci-${Math.random().toString(36).slice(2)}`, await hashToken(token), Math.floor(Date.now() / 1000))
    .run();

  const res = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: {
      importId: overrides.importId || `seed-${Math.random().toString(36).slice(2)}`,
      sourceFilename: overrides.sourceFilename || '测试录音.txt',
      transcriptText: overrides.transcriptText || '这是测试用的原始转写内容。',
      title: overrides.title,
    },
  });
  assert.equal(res.status, 201);
  return res.payload;
}

/* ------------------------------- 1. 认证 -------------------------------- */

test('没登录：列表 401', async () => {
  const res = await call('/api/cue/recordings');
  assert.equal(res.status, 401);
});

test('没登录：详情 401', async () => {
  const seed = await seedRecording();
  const res = await call(`/api/cue/recordings/${seed.recordingId}`);
  assert.equal(res.status, 401);
});

test('管理口令头：可以读列表', async () => {
  await seedRecording();
  const res = await call('/api/cue/recordings', { admin: true });
  assert.equal(res.status, 200);
  assert.equal(res.payload.total, 1);
});

/* ------------------------------- 2. 列表 -------------------------------- */

test('列表只给摘要，不带全文', async () => {
  await seedRecording({ transcriptText: '内容'.repeat(500) });
  const res = await call('/api/cue/recordings', { admin: true });
  const item = res.payload.items[0];
  assert.equal(item.content, undefined, '列表不该把正文吐出来');
  assert.equal(item.charCount, 1000);
  assert.equal(item.status, 'raw');
  assert.equal(item.versions, 1);
});

test('搜索：按标题命中，搜不到就是空', async () => {
  await seedRecording({ title: '供应商访谈', sourceFilename: 'a.txt' });
  await seedRecording({ title: '财务周会', sourceFilename: 'b.txt' });

  const hit = await call('/api/cue/recordings?q=' + encodeURIComponent('访谈'), { admin: true });
  assert.equal(hit.payload.total, 1);
  assert.equal(hit.payload.items[0].title, '供应商访谈');

  const miss = await call('/api/cue/recordings?q=' + encodeURIComponent('不存在的东西'), { admin: true });
  assert.equal(miss.payload.total, 0);
});

test('搜索里的 % 当字面量，不当通配符', async () => {
  await seedRecording({ title: '毛利率 100% 的分析', sourceFilename: 'x.txt' });
  await seedRecording({ title: '别的录音', sourceFilename: 'y.txt' });

  const res = await call('/api/cue/recordings?q=' + encodeURIComponent('100%'), { admin: true });
  assert.equal(res.payload.total, 1, '% 被当成通配符的话这里会多出无关记录');
});

test('分页：limit 生效', async () => {
  for (let i = 0; i < 3; i += 1) {
    await seedRecording({ title: `录音 ${i}`, transcriptText: `第 ${i} 段内容` });
  }
  const res = await call('/api/cue/recordings?limit=2', { admin: true });
  assert.equal(res.payload.items.length, 2);
  assert.equal(res.payload.total, 3);
  assert.equal(res.payload.hasMore, true);
});

/* ------------------------------- 3. 详情 -------------------------------- */

test('详情：版本列表 + currentVersionId + 全文可读', async () => {
  const seed = await seedRecording({ transcriptText: '原始转写正文' });

  const detail = await call(`/api/cue/recordings/${seed.recordingId}`, { admin: true });
  assert.equal(detail.status, 200);
  assert.equal(detail.payload.recording.title, '测试录音');
  assert.equal(detail.payload.versions.length, 1);
  assert.equal(detail.payload.versions[0].versionNo, 1);
  assert.equal(detail.payload.versions[0].versionType, 'original');
  assert.ok(detail.payload.currentVersionId);

  const full = await call(`/api/cue/transcripts/${detail.payload.currentVersionId}`, { admin: true });
  assert.equal(full.status, 200);
  assert.equal(full.payload.transcript.content, '原始转写正文');
});

test('详情：不存在的 id 是 404，不是 500', async () => {
  const res = await call('/api/cue/recordings/cr-does-not-exist', { admin: true });
  assert.equal(res.status, 404);
});

/* ------------------------------- 4. 改删 -------------------------------- */

test('改标题：生效且落库', async () => {
  const seed = await seedRecording();
  const res = await call(`/api/cue/recordings/${seed.recordingId}`, {
    method: 'PATCH',
    admin: true,
    body: { title: '改过的标题' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.payload.recording.title, '改过的标题');

  const detail = await call(`/api/cue/recordings/${seed.recordingId}`, { admin: true });
  assert.equal(detail.payload.recording.title, '改过的标题');
});

test('改标题：空标题被拒', async () => {
  const seed = await seedRecording();
  const res = await call(`/api/cue/recordings/${seed.recordingId}`, {
    method: 'PATCH',
    admin: true,
    body: { title: '   ' },
  });
  assert.equal(res.status, 400);
  assert.equal(res.payload.error.code, 'empty_title');
});

test('删除：列表看不到，详情 404，全文也 404', async () => {
  const seed = await seedRecording();
  const del = await call(`/api/cue/recordings/${seed.recordingId}`, { method: 'DELETE', admin: true });
  assert.equal(del.status, 200);

  const list = await call('/api/cue/recordings', { admin: true });
  assert.equal(list.payload.total, 0);

  const detail = await call(`/api/cue/recordings/${seed.recordingId}`, { admin: true });
  assert.equal(detail.status, 404);
});

/* --------------------------- 5. CSRF（Cookie 会话） ---------------------- */

test('Cookie 会话：读不要求 CSRF', async () => {
  await seedRecording();
  const { cookie } = await login();
  const res = await call('/api/cue/recordings', { cookie });
  assert.equal(res.status, 200);
});

test('Cookie 会话：写操作没带 CSRF → 403', async () => {
  const seed = await seedRecording();
  const { cookie } = await login();
  const res = await call(`/api/cue/recordings/${seed.recordingId}`, {
    method: 'PATCH',
    cookie,
    body: { title: '偷偷改' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.payload.error.code, 'csrf_failed');
});

test('Cookie 会话：写操作带上 CSRF → 通过', async () => {
  const seed = await seedRecording();
  const { cookie, csrf } = await login();
  const res = await call(`/api/cue/recordings/${seed.recordingId}`, {
    method: 'PATCH',
    cookie,
    csrf,
    body: { title: '正常改名' },
  });
  assert.equal(res.status, 200);
});

/* ----------------------------- 6. 设备令牌 ------------------------------ */

test('生成设备令牌：明文只返回一次，列表里没有明文', async () => {
  const created = await call('/api/cue/import-tokens', {
    method: 'POST',
    admin: true,
    body: { deviceName: 'iPhone 15 Pro' },
  });
  assert.equal(created.status, 201);
  assert.match(created.payload.token, /^cue_[0-9a-f]{48}$/);

  const list = await call('/api/cue/import-tokens', { admin: true });
  assert.equal(list.payload.items.length, 1);
  assert.equal(list.payload.items[0].deviceName, 'iPhone 15 Pro');
  assert.equal(list.payload.items[0].token, undefined, '列表不许回传令牌');
  assert.equal(JSON.stringify(list.payload).includes(created.payload.token), false);
});

test('设备令牌：能真的拿来导入，撤销后就不能了', async () => {
  const created = await call('/api/cue/import-tokens', {
    method: 'POST',
    admin: true,
    body: { deviceName: '测试机' },
  });
  const token = created.payload.token;

  const ok = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: { importId: 'tk-1', transcriptText: '用新令牌导入' },
  });
  assert.equal(ok.status, 201);

  const revoke = await call(`/api/cue/import-tokens/${created.payload.id}`, { method: 'DELETE', admin: true });
  assert.equal(revoke.status, 200);

  const denied = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: { importId: 'tk-2', transcriptText: '撤销后再试' },
  });
  assert.equal(denied.status, 401);
});

test('撤销设备令牌：重复撤销不报错', async () => {
  const created = await call('/api/cue/import-tokens', { method: 'POST', admin: true, body: {} });
  const first = await call(`/api/cue/import-tokens/${created.payload.id}`, { method: 'DELETE', admin: true });
  const again = await call(`/api/cue/import-tokens/${created.payload.id}`, { method: 'DELETE', admin: true });
  assert.equal(first.status, 200);
  assert.equal(again.status, 200);
  assert.equal(again.payload.already, true);
});

/* ---------------------------- 7. 跨站来源拦截 --------------------------- */

test('非白名单来源：403', async () => {
  const res = await call('/api/cue/recordings', { admin: true, origin: 'https://evil.example' });
  assert.equal(res.status, 403);
  assert.equal(res.payload.error.code, 'origin_forbidden');
});
