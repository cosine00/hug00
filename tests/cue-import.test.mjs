/**
 * Cue Studio 导入链路回归测试。
 *
 * 覆盖规格书阶段 1 里点名的硬要求：
 *   完整保存、不静默截断、相同 importId 不重复建档、
 *   标题相同也能分别保存、失败可安全重试、令牌可撤销。
 *
 * 库是 node:sqlite 顶的 D1，跑真 SQL。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';
import { generateToken, hashToken, MAX_TRANSCRIPT_CHARS } from '../worker/src/cue/security.js';

const ADMIN_TOKEN = 'unit-test-admin-token-cue';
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
  // 直接写表的用例（造令牌）不走请求链，所以建表要自己先跑一次
  await ensureSchema(env);
  for (const table of ['cue_recordings', 'cue_transcript_versions', 'cue_import_tokens', 'integration_rates']) {
    try {
      env.DB.exec(`DELETE FROM ${table}`);
    } catch {
      /* 首次运行表还没建，忽略 */
    }
  }
});

async function call(path, options = {}) {
  const headers = new Headers(options.headers || {});
  // 快捷指令没有 Origin；要模拟时显式传 origin: null
  if (options.origin !== null) headers.set('Origin', options.origin || ORIGIN);
  if (options.token) headers.set('Authorization', `Bearer ${options.token}`);
  if (options.admin) headers.set('x-admin-token', ADMIN_TOKEN);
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

/** 造一枚设备令牌，返回明文。 */
async function issueToken(name = '测试设备') {
  const token = generateToken();
  await env.DB.prepare(
    `INSERT INTO cue_import_tokens (id, token_hash, device_name, scopes, created_at)
     VALUES (?, ?, ?, 'import', ?)`
  )
    .bind(`ci-test-${Math.random().toString(36).slice(2)}`, await hashToken(token), name, Math.floor(Date.now() / 1000))
    .run();
  return token;
}

function importBody(overrides = {}) {
  return {
    importId: 'test-import-0001',
    sourceApp: 'mycue',
    sourceFilename: '2026-12-05 财务周会.txt',
    transcriptText: '大家好，今天我们讨论一下预算的事情。那个，上个季度的费用有点超支。',
    ...overrides,
  };
}

/* ------------------------------- 1. 认证 -------------------------------- */

test('没有令牌：401', async () => {
  const res = await call('/api/cue/imports/text', { method: 'POST', body: importBody() });
  assert.equal(res.status, 401);
  assert.equal(res.payload.error.code, 'invalid_token');
});

test('令牌前缀不对（拿后台口令当导入令牌）：401', async () => {
  const res = await call('/api/cue/imports/text', {
    method: 'POST',
    token: ADMIN_TOKEN,
    body: importBody(),
  });
  assert.equal(res.status, 401);
});

test('已撤销的令牌：401', async () => {
  const token = await issueToken();
  const digest = await hashToken(token);
  await env.DB.prepare(`UPDATE cue_import_tokens SET revoked_at = ? WHERE token_hash = ?`)
    .bind(Math.floor(Date.now() / 1000), digest)
    .run();

  const res = await call('/api/cue/imports/text', { method: 'POST', token, body: importBody() });
  assert.equal(res.status, 401);
  assert.match(res.payload.error.message, /撤销/);
});

/* ------------------------------- 2. 导入 -------------------------------- */

test('正常导入：201，原文逐字落库，可读回', async () => {
  const token = await issueToken();
  const body = importBody();

  const res = await call('/api/cue/imports/text', { method: 'POST', token, body });
  assert.equal(res.status, 201);
  assert.equal(res.payload.created, true);
  assert.equal(res.payload.charCount, body.transcriptText.length);
  assert.match(res.payload.recordingId, /^cr-/);

  // 全文取回来必须一字不差
  const detail = await call(`/api/cue/recordings/${res.payload.recordingId}`, { admin: true });
  assert.equal(detail.status, 200);
  const versionId = detail.payload.currentVersionId;
  const full = await call(`/api/cue/transcripts/${versionId}`, { admin: true });
  assert.equal(full.payload.transcript.content, body.transcriptText);
  assert.equal(full.payload.transcript.versionType, 'original');
});

test('相同 importId 重复提交：200，不新建', async () => {
  const token = await issueToken();
  const first = await call('/api/cue/imports/text', { method: 'POST', token, body: importBody() });
  const again = await call('/api/cue/imports/text', { method: 'POST', token, body: importBody() });

  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.payload.created, false);
  assert.equal(again.payload.recordingId, first.payload.recordingId);

  const list = await call('/api/cue/recordings', { admin: true });
  assert.equal(list.payload.total, 1, '只能有一条录音');
});

test('不给 importId：用「来源+正文」兜底，同内容仍然幂等', async () => {
  const token = await issueToken();
  const body = importBody({ importId: undefined });

  const first = await call('/api/cue/imports/text', { method: 'POST', token, body });
  const again = await call('/api/cue/imports/text', { method: 'POST', token, body });

  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.payload.recordingId, first.payload.recordingId);
});

test('标题相同但 importId 不同：分别建档（不同录音可以同名）', async () => {
  const token = await issueToken();
  const a = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: importBody({ importId: 'a-1', transcriptText: '第一段内容' }),
  });
  const b = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: importBody({ importId: 'b-1', transcriptText: '第二段内容' }),
  });

  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.payload.recordingId, b.payload.recordingId);

  const list = await call('/api/cue/recordings', { admin: true });
  assert.equal(list.payload.total, 2);
});

test('标题兜底：没给 title 就用文件名去掉扩展名', async () => {
  const token = await issueToken();
  const res = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: importBody({ importId: 'name-1', title: undefined, sourceFilename: '供应商访谈记录.txt' }),
  });
  assert.equal(res.payload.title, '供应商访谈记录');
});

/* ----------------------------- 3. 不静默截断 ----------------------------- */

test('正文超上限：413，并说清多少字 / 上限多少', async () => {
  const token = await issueToken();
  const huge = '字'.repeat(MAX_TRANSCRIPT_CHARS + 10);
  const res = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: importBody({ importId: 'huge-1', transcriptText: huge }),
  });

  assert.equal(res.status, 413);
  assert.equal(res.payload.error.code, 'transcript_too_large');
  assert.match(res.payload.error.message, /字/);

  // 失败就是失败：不该留下半条记录
  const list = await call('/api/cue/recordings', { admin: true });
  assert.equal(list.payload.total, 0);
});

test('空正文：400，不建记录', async () => {
  const token = await issueToken();
  const res = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: importBody({ importId: 'empty-1', transcriptText: '   \n  ' }),
  });
  assert.equal(res.status, 400);
  assert.equal(res.payload.error.code, 'empty_transcript');

  const list = await call('/api/cue/recordings', { admin: true });
  assert.equal(list.payload.total, 0);
});

/* ---------------------------- 4. 无损规范化 ----------------------------- */

test('CRLF 统一成 LF，BOM 去掉，其余字符不动', async () => {
  const token = await issueToken();
  const res = await call('/api/cue/imports/text', {
    method: 'POST',
    token,
    body: importBody({ importId: 'crlf-1', transcriptText: '\uFEFF第一行\r\n第二行\r第三行' }),
  });

  const detail = await call(`/api/cue/recordings/${res.payload.recordingId}`, { admin: true });
  const full = await call(`/api/cue/transcripts/${detail.payload.currentVersionId}`, { admin: true });
  assert.equal(full.payload.transcript.content, '第一行\n第二行\n第三行');
});

/* ------------------------------ 5. 删除恢复 ------------------------------ */

test('删掉的录音再次导入：恢复原档，不新建', async () => {
  const token = await issueToken();
  const first = await call('/api/cue/imports/text', { method: 'POST', token, body: importBody() });

  await call(`/api/cue/recordings/${first.payload.recordingId}`, { method: 'DELETE', admin: true });

  const again = await call('/api/cue/imports/text', { method: 'POST', token, body: importBody() });
  assert.equal(again.status, 200);
  assert.equal(again.payload.restored, true);
  assert.equal(again.payload.recordingId, first.payload.recordingId);

  const detail = await call(`/api/cue/recordings/${first.payload.recordingId}`, { admin: true });
  assert.equal(detail.status, 200, '恢复后详情应该能看到');
});

/* ------------------------------- 6. 限流 -------------------------------- */

test('一分钟内狂刷：429', async () => {
  const token = await issueToken();
  let last = null;
  for (let i = 0; i < 22; i += 1) {
    last = await call('/api/cue/imports/text', {
      method: 'POST',
      token,
      body: importBody({ importId: `burst-${i}`, transcriptText: `第 ${i} 段` }),
    });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
  assert.equal(last.payload.error.code, 'rate_limited');
});

/* --------------------------- 7. 令牌记账 -------------------------------- */

test('导入成功后设备令牌的 last_used_at 会被写上', async () => {
  const token = await issueToken('iPhone 15');
  await call('/api/cue/imports/text', { method: 'POST', token, body: importBody() });

  const row = await env.DB.prepare(`SELECT last_used_at FROM cue_import_tokens LIMIT 1`).first();
  assert.ok(row.last_used_at > 0);
});
