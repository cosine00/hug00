/**
 * 版本管理测试：人工新建版本 + 确认。
 *
 * 守的是三条原则：
 *   1. 人工编辑只能「基于某版本另存新版本」，没有任何原地改写的入口；
 *   2. 一篇录音只能有一个确认版本，确认和 active 切换是一起完成的；
 *   3. 跑完整套流程之后，原始版本的正文逐字不变（这条最容易被后来的改动破坏）。
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';
import { MAX_TRANSCRIPT_CHARS } from '../worker/src/cue/security.js';

const ADMIN_TOKEN = 'unit-test-admin-token-versions-31a9';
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

const ORIGINAL_TEXT = '第一段：预算复核先过一遍。\n\n第二段：差旅压到八万以内。';

beforeEach(async () => {
  await ensureSchema(env);
  for (const table of [
    'cue_processing_chunks',
    'cue_processing_runs',
    'cue_transcript_versions',
    'cue_recordings',
    'admin_sessions',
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
  return { status: response.status, cookie: setCookie ? setCookie.split(';')[0] : '', payload };
}

async function login() {
  const res = await call('/api/comments/session', { method: 'POST', body: { token: ADMIN_TOKEN } });
  return { cookie: res.cookie, csrf: (res.payload && res.payload.csrf) || '' };
}

/** 造一条录音 + 一条原文版本，返回 { recordingId, originalId }。 */
async function seed({ recordingId = 'cr-seed', originalId = 'ct-orig', content = ORIGINAL_TEXT } = {}) {
  env.DB.exec(`
    INSERT INTO cue_recordings (id, title, import_id, char_count, active_transcript_id)
      VALUES ('${recordingId}', '预算复核会', 'imp-${recordingId}', ${content.length}, '${originalId}');
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, flags)
      VALUES ('${originalId}', '${recordingId}', 1, 'original', '${content.replace(/'/g, "''")}', ${content.length}, '[]');
  `);
  return { recordingId, originalId };
}

function row(id) {
  return env.DB._db.prepare(`SELECT * FROM cue_transcript_versions WHERE id = ?`).get(id);
}

function versionsOf(recordingId) {
  return env.DB._db
    .prepare(`SELECT * FROM cue_transcript_versions WHERE recording_id = ? ORDER BY version_no`)
    .all(recordingId);
}

function recordingOf(id) {
  return env.DB._db.prepare(`SELECT * FROM cue_recordings WHERE id = ?`).get(id);
}

async function saveVersion(recordingId, body, options = {}) {
  return call(`/api/cue/recordings/${recordingId}/versions`, {
    method: 'POST',
    admin: true,
    body,
    ...options,
  });
}

/* ------------------------------- 1. 认证 -------------------------------- */

test('没有任何凭据：401，且不产生版本', async () => {
  const { recordingId } = await seed();
  const res = await call(`/api/cue/recordings/${recordingId}/versions`, {
    method: 'POST',
    body: { parentVersionId: 'ct-orig', content: '随便改一句' },
  });
  assert.equal(res.status, 401);
  assert.equal(versionsOf(recordingId).length, 1);
});

test('会话 Cookie 但没带 CSRF：403，且不落库', async () => {
  const { recordingId } = await seed();
  const { cookie } = await login();
  const res = await call(`/api/cue/recordings/${recordingId}/versions`, {
    method: 'POST',
    cookie,
    body: { parentVersionId: 'ct-orig', content: '随便改一句' },
  });
  assert.equal(res.status, 403);
  assert.equal(res.payload.error.code, 'csrf_failed');
  assert.equal(versionsOf(recordingId).length, 1);
});

test('会话 Cookie + 正确 CSRF：201，走的是同一套 adminGate', async () => {
  const { recordingId } = await seed();
  const { cookie, csrf } = await login();
  const res = await call(`/api/cue/recordings/${recordingId}/versions`, {
    method: 'POST',
    cookie,
    csrf,
    body: { parentVersionId: 'ct-orig', content: '整理了一下的正文。' },
  });
  assert.equal(res.status, 201);
  assert.equal(res.payload.version.versionNo, 2);
});

/* ---------------------------- 2. 新建人工版本 ---------------------------- */

test('基于原文另存人工版：版本号递增、父指针指原文、active 跟过去、原文一个字没变', async () => {
  const { recordingId, originalId } = await seed();
  const before = row(originalId);

  const res = await saveVersion(recordingId, {
    parentVersionId: originalId,
    content: '第一段：预算复核先过一遍。\n\n第二段：差旅压到 8 万以内。',
    note: '把口语数字改成阿拉伯数字',
  });

  assert.equal(res.status, 201);
  const created = res.payload.version;
  assert.equal(created.versionType, 'manual');
  assert.equal(created.versionNo, 2);
  assert.equal(created.parentId, originalId);
  assert.equal(created.charCount, '第一段：预算复核先过一遍。\n\n第二段：差旅压到 8 万以内。'.length);
  assert.equal(created.reviewNotes, '把口语数字改成阿拉伯数字');

  const after = row(originalId);
  assert.equal(after.content, before.content, '原文正文必须逐字不变');
  assert.equal(after.char_count, before.char_count);
  assert.equal(after.version_no, 1);
  assert.equal(recordingOf(recordingId).active_transcript_id, created.id, '保存完就切到新版');
});

test('基于 AI 优化版再改：版本链 v1 → v2(optimized) → v3(manual)', async () => {
  const { recordingId, originalId } = await seed();
  env.DB.exec(`
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, parent_id, model, prompt_version, flags)
    VALUES ('ct-opt', '${recordingId}', 2, 'optimized', '优化后的正文。', 7, '${originalId}', 'deepseek-flash', 'opt-v1', '[]');
  `);

  const res = await saveVersion(recordingId, {
    parentVersionId: 'ct-opt',
    content: '优化后的正文，人工又调了一句。',
  });

  assert.equal(res.status, 201);
  assert.equal(res.payload.version.versionNo, 3);
  assert.equal(res.payload.version.parentId, 'ct-opt');

  const chain = versionsOf(recordingId).map((v) => [v.version_no, v.version_type, v.parent_id]);
  assert.deepEqual(chain, [
    [1, 'original', null],
    [2, 'optimized', originalId],
    [3, 'manual', 'ct-opt'],
  ]);
});

test('正文规范化：CRLF 统一成 LF、首尾空白去掉，但内容本身不改', async () => {
  const { recordingId, originalId } = await seed();
  const res = await saveVersion(recordingId, {
    parentVersionId: originalId,
    content: '\r\n  第一行\r\n第二行  \r\n',
  });
  assert.equal(res.status, 201);
  assert.equal(row(res.payload.version.id).content, '第一行\n第二行');
});

test('校验：空正文 / 缺父版本 / 父版本属于别篇 / 录音不存在 / 超长', async () => {
  const { recordingId, originalId } = await seed();
  await seed({ recordingId: 'cr-other', originalId: 'ct-other-orig' });

  const empty = await saveVersion(recordingId, { parentVersionId: originalId, content: '   ' });
  assert.equal(empty.status, 400);
  assert.equal(empty.payload.error.code, 'empty_content');

  const noParent = await saveVersion(recordingId, { content: '有正文但没说基于哪版' });
  assert.equal(noParent.status, 400);
  assert.equal(noParent.payload.error.code, 'parent_required');

  const wrongParent = await saveVersion(recordingId, {
    parentVersionId: 'ct-other-orig',
    content: '拿别篇的版本当父级',
  });
  assert.equal(wrongParent.status, 400);
  assert.equal(wrongParent.payload.error.code, 'bad_parent');

  const missing = await saveVersion('cr-nope', { parentVersionId: originalId, content: '不存在的录音' });
  assert.equal(missing.status, 404);

  const huge = await saveVersion(recordingId, {
    parentVersionId: originalId,
    content: '啊'.repeat(MAX_TRANSCRIPT_CHARS + 1),
  });
  assert.equal(huge.status, 413);
  assert.equal(huge.payload.error.code, 'content_too_large');
  assert.ok(huge.payload.error.message.includes(String(MAX_TRANSCRIPT_CHARS)), '提示要给出具体上限');

  assert.equal(versionsOf(recordingId).length, 1, '以上失败都不许留下版本');
});

test('没有任何原地改写入口：PUT 单版本 405，且提示另存新版本', async () => {
  const { originalId } = await seed();
  const res = await call(`/api/cue/transcripts/${originalId}`, {
    method: 'PUT',
    admin: true,
    body: { content: '直接改原文' },
  });
  assert.equal(res.status, 405);
  assert.ok(res.payload.error.message.includes('另存新版本'));
  assert.equal(row(originalId).content, ORIGINAL_TEXT, '原文仍然原样');
});

/* ------------------------------- 3. 确认 -------------------------------- */

test('确认是排他的：先确认原文、再确认人工版，最后只有一个确认版本', async () => {
  const { recordingId, originalId } = await seed();
  const created = (
    await saveVersion(recordingId, { parentVersionId: originalId, content: '人工整理稿。' })
  ).payload.version;

  const first = await call(`/api/cue/versions/${originalId}/confirm`, { method: 'POST', admin: true });
  assert.equal(first.status, 200);
  assert.equal(first.payload.alreadyConfirmed, false);
  assert.equal(row(originalId).is_confirmed, 1);
  assert.equal(recordingOf(recordingId).active_transcript_id, originalId);

  const second = await call(`/api/cue/versions/${created.id}/confirm`, { method: 'POST', admin: true });
  assert.equal(second.status, 200);

  const rows = versionsOf(recordingId);
  assert.equal(rows.filter((v) => Number(v.is_confirmed) === 1).length, 1, '只能有一个确认版本');
  assert.equal(rows.find((v) => v.id === originalId).is_confirmed, 0, '旧的确认要撤掉');
  assert.equal(rows.find((v) => v.id === originalId).confirmed_at, null, '撤确认时时间也要清');
  assert.equal(rows.find((v) => v.id === created.id).is_confirmed, 1);
  assert.equal(recordingOf(recordingId).active_transcript_id, created.id, 'active 要跟着确认走');
});

test('重复确认同一版本：幂等，alreadyConfirmed=true，不报错', async () => {
  const { recordingId, originalId } = await seed();
  await call(`/api/cue/versions/${originalId}/confirm`, { method: 'POST', admin: true });
  const again = await call(`/api/cue/versions/${originalId}/confirm`, { method: 'POST', admin: true });

  assert.equal(again.status, 200);
  assert.equal(again.payload.alreadyConfirmed, true);
  assert.equal(versionsOf(recordingId).filter((v) => Number(v.is_confirmed) === 1).length, 1);
});

test('确认后再新建版本：active 移到新版，但确认仍留在旧版 —— 保存不等于认可', async () => {
  const { recordingId, originalId } = await seed();
  await call(`/api/cue/versions/${originalId}/confirm`, { method: 'POST', admin: true });

  const created = (
    await saveVersion(recordingId, { parentVersionId: originalId, content: '又改了一版。' })
  ).payload.version;

  assert.equal(recordingOf(recordingId).active_transcript_id, created.id, '人刚保存，看的是新版');
  const rows = versionsOf(recordingId);
  assert.equal(rows.find((v) => v.id === originalId).is_confirmed, 1, '原来的确认不动');
  assert.equal(rows.find((v) => v.id === created.id).is_confirmed, 0, '新版必须人工确认才算正式');
});

test('确认不存在的版本：404；确认已删除录音下的版本：404', async () => {
  const { recordingId, originalId } = await seed();
  const missing = await call('/api/cue/versions/ct-nope/confirm', { method: 'POST', admin: true });
  assert.equal(missing.status, 404);

  env.DB.exec(`UPDATE cue_recordings SET deleted_at = 1700000000 WHERE id = '${recordingId}'`);
  const deleted = await call(`/api/cue/versions/${originalId}/confirm`, { method: 'POST', admin: true });
  assert.equal(deleted.status, 404);
  assert.equal(row(originalId).is_confirmed, 0);
});

test('确认只接受 POST', async () => {
  const { originalId } = await seed();
  const res = await call(`/api/cue/versions/${originalId}/confirm`, { method: 'GET', admin: true });
  assert.equal(res.status, 405);
});

/* ------------------ 3.5 当前工作版本 vs 已确认的正式版本 ------------------ */

test('V2 已确认 → 另存 V3：V3 是当前工作版本，正式文稿仍是 V2（不被自动撤销）', async () => {
  const { recordingId, originalId } = await seed();

  // v2 优化稿，确认成正式文稿
  env.DB.exec(`
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, parent_id, is_confirmed, confirmed_at)
    VALUES ('ct-v2', '${recordingId}', 2, 'optimized', '优化后的正文。', 7, '${originalId}', 1, 1700000000);
    UPDATE cue_recordings SET active_transcript_id = 'ct-v2' WHERE id = '${recordingId}';
  `);

  const v3 = (await saveVersion(recordingId, { parentVersionId: 'ct-v2', content: '人工又改一版。' })).payload.version;

  const detail = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  assert.equal(detail.status, 200);
  assert.equal(detail.payload.activeVersionId, v3.id, '新存的稿成为当前工作版本');
  assert.equal(detail.payload.confirmedVersionId, 'ct-v2', '正式文稿没变，仍是 v2');
  assert.equal(
    detail.payload.versions.filter((v) => v.isConfirmed).length,
    1,
    '任何时刻只有一个确认版本'
  );
  const v2 = detail.payload.versions.find((v) => v.id === 'ct-v2');
  assert.equal(v2.isConfirmed, true);
  assert.equal(v2.isActive, false, 'v2 不再是当前工作版本，但仍是正式文稿');
  const savedV3 = detail.payload.versions.find((v) => v.id === v3.id);
  assert.equal(savedV3.isActive, true);
  assert.equal(savedV3.isConfirmed, false, '另存不等于确认');
});

test('确认 V3 之后：V2 的确认被撤、V3 同时成为当前工作版本与正式文稿', async () => {
  const { recordingId, originalId } = await seed();
  env.DB.exec(`
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, parent_id, is_confirmed, confirmed_at)
    VALUES ('ct-v2', '${recordingId}', 2, 'optimized', '优化后的正文。', 7, '${originalId}', 1, 1700000000);
    UPDATE cue_recordings SET active_transcript_id = 'ct-v2' WHERE id = '${recordingId}';
  `);
  const v3 = (await saveVersion(recordingId, { parentVersionId: 'ct-v2', content: '人工又改一版。' })).payload.version;

  const res = await call(`/api/cue/versions/${v3.id}/confirm`, { method: 'POST', admin: true });
  assert.equal(res.status, 200);

  const detail = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  assert.equal(detail.payload.activeVersionId, v3.id);
  assert.equal(detail.payload.confirmedVersionId, v3.id, '正式文稿换到 v3');
  assert.equal(detail.payload.versions.filter((v) => v.isConfirmed).length, 1);
  assert.equal(detail.payload.versions.find((v) => v.id === 'ct-v2').isConfirmed, false);
  assert.equal(recordingOf(recordingId).active_transcript_id, v3.id);
});

test('状态一致性：列表/详情的 active 与 isActive、confirmed 与 isConfirmed 永远对得上', async () => {
  const { recordingId, originalId } = await seed();
  await call(`/api/cue/versions/${originalId}/confirm`, { method: 'POST', admin: true });
  await saveVersion(recordingId, { parentVersionId: originalId, content: '第一版人工整理。' });

  const detail = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  const active = detail.payload.versions.filter((v) => v.isActive);
  const confirmed = detail.payload.versions.filter((v) => v.isConfirmed);
  assert.equal(active.length, 1, 'isActive 只能有一个');
  assert.equal(confirmed.length, 1, 'isConfirmed 只能有一个');
  assert.equal(active[0].id, detail.payload.activeVersionId);
  assert.equal(confirmed[0].id, detail.payload.confirmedVersionId);
  assert.equal(active[0].id, recordingOf(recordingId).active_transcript_id);

  const list = await call('/api/cue/recordings', { admin: true });
  const item = (list.payload.items || []).find((r) => r.id === recordingId);
  assert.equal(item.activeTranscriptId, detail.payload.activeVersionId, '列表和详情不能各说一套');
});

/* --------------------------- 4. 详情里的版本条 --------------------------- */

test('详情接口带出 model / promptVersion / flags / isActive，版本条不用再发第二个请求', async () => {
  const { recordingId, originalId } = await seed();
  env.DB.exec(`
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, parent_id,
       model, prompt_version, flags, is_confirmed)
    VALUES ('ct-opt2', '${recordingId}', 2, 'optimized', '优化后正文。', 6, '${originalId}',
            'deepseek-flash', 'opt-v1',
            '[{"quote":"张伟","kind":"person","reason":"听不清","suggestion":"张玮"}]', 1);
    UPDATE cue_recordings SET active_transcript_id = 'ct-opt2' WHERE id = '${recordingId}';
  `);

  const res = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  assert.equal(res.status, 200);

  const opt = res.payload.versions.find((v) => v.id === 'ct-opt2');
  assert.equal(opt.model, 'deepseek-flash');
  assert.equal(opt.promptVersion, 'opt-v1');
  assert.equal(opt.isActive, true);
  assert.equal(opt.isConfirmed, true);
  assert.equal(opt.flags.length, 1);
  assert.equal(opt.flags[0].kind, 'person');
  assert.equal(res.payload.versions.find((v) => v.id === originalId).isActive, false);
});

test('flags 存成坏 JSON 时当空数组处理，不让详情页 500', async () => {
  const { recordingId } = await seed();
  env.DB.exec(`UPDATE cue_transcript_versions SET flags = 'not-json' WHERE recording_id = '${recordingId}'`);
  const res = await call(`/api/cue/recordings/${recordingId}`, { admin: true });
  assert.equal(res.status, 200);
  assert.deepEqual(res.payload.versions[0].flags, []);
});

/* ------------------------- 5. 原文不可变（审计） ------------------------- */

test('跑完全套流程后，原文的正文、字数、版本号、类型逐项不变', async () => {
  const { recordingId, originalId } = await seed();
  const before = row(originalId);

  const v2 = (await saveVersion(recordingId, { parentVersionId: originalId, content: '人工整理稿 A。' })).payload.version;
  await call(`/api/cue/versions/${v2.id}/confirm`, { method: 'POST', admin: true });
  const v3 = (await saveVersion(recordingId, { parentVersionId: v2.id, content: '人工整理稿 B。' })).payload.version;
  await call(`/api/cue/versions/${v3.id}/confirm`, { method: 'POST', admin: true });

  const after = row(originalId);
  assert.equal(after.content, before.content);
  assert.equal(after.char_count, before.char_count);
  assert.equal(after.char_count, after.content.length);
  assert.equal(after.version_no, 1);
  assert.equal(after.version_type, 'original');
  assert.equal(after.is_confirmed, 0, '流程里没人确认过原文，它就不该被自动确认');
});
