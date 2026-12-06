/**
 * Cue Studio 的库迁移测试（当前守到 v11）。
 *
 * 守四件事：
 *   1. 老库升级必须「先补列、再建带新列的索引」，否则整条建表流程崩在 no such column；
 *   2. 「一篇录音只有一个确认版本」的唯一索引，建之前必须先清历史脏数据，且清的时候只动
 *      状态位、不动正文；
 *   3. active_transcript_id 回填只补空值，不得覆盖已有值，更不得顺手把谁标成已确认；
 *   4. Cue 的接口自己保证表就绪，不再依赖「评论或会话接口先来一趟」的隐式顺序。
 *
 * 每个场景用一份独立的内存库；ensureSchema 有「本 isolate 只跑一次」的缓存，
 * 所以场景之间要 resetSchemaCache()，否则后面几份库根本不会真的跑迁移。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import worker from '../worker/src/index.js';
import { ensureSchema, resetSchemaCache } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';

const ORIGIN = 'https://hux.ink';
const API = 'https://comments.hux.ink';
const ADMIN_TOKEN = 'unit-test-admin-token-schema-10';
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

/** 建一份已经是 v10 的库，用来往里塞历史数据 */
async function readyV10() {
  const DB = createD1();
  resetSchemaCache();
  await ensureSchema({ DB });
  return DB;
}

/**
 * 把库伪装成旧版本：抹掉版本号再写回一个旧值，并清掉模块缓存。
 * 下一次 ensureSchema 就会真的把整套 DDL 再跑一遍（而不是走版本一致的捷径）。
 */
function pretendOldVersion(DB, version = '9') {
  DB.exec(`DELETE FROM settings WHERE key = 'schema:version'`);
  DB.exec(`INSERT INTO settings (key, value) VALUES ('schema:version', '${version}')`);
  resetSchemaCache();
}

test('v8 老库升到 v10：先补列再建索引，不抛 no such column', async () => {
  const DB = createD1();
  resetSchemaCache();

  // 造一个 v8 的库：cue_recordings 还没有 source_draft_id，版本表也还没有阶段 2 的四列
  DB.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO settings (key, value) VALUES ('schema:version', '8');
    CREATE TABLE cue_recordings (
       id                   TEXT PRIMARY KEY,
       title                TEXT    NOT NULL DEFAULT '',
       source_app           TEXT    NOT NULL DEFAULT '',
       source_filename      TEXT    NOT NULL DEFAULT '',
       recorded_at          INTEGER,
       duration_ms          INTEGER,
       import_id            TEXT    NOT NULL,
       raw_hash             TEXT    NOT NULL DEFAULT '',
       active_transcript_id TEXT,
       char_count           INTEGER NOT NULL DEFAULT 0,
       created_at           INTEGER NOT NULL DEFAULT (unixepoch()),
       updated_at           INTEGER NOT NULL DEFAULT (unixepoch()),
       deleted_at           INTEGER
     );
    CREATE UNIQUE INDEX idx_cue_recordings_import ON cue_recordings (import_id);
  `);

  await ensureSchema({ DB });

  const recCols = DB._db.prepare(`PRAGMA table_info(cue_recordings)`).all().map((row) => row.name);
  assert.ok(recCols.includes('source_draft_id'), 'v9 的列要补上');

  const verCols = DB._db.prepare(`PRAGMA table_info(cue_transcript_versions)`).all().map((row) => row.name);
  for (const col of ['model', 'prompt_version', 'prompt_text', 'flags', 'review']) {
    assert.ok(verCols.includes(col), `阶段 2 要补 ${col}`);
  }

  const indexes = DB._db.prepare(`PRAGMA index_list(cue_recordings)`).all().map((row) => row.name);
  assert.ok(indexes.includes('idx_cue_recordings_draft'), '补列之后才能建这个索引');

  const versionIndexes = DB._db
    .prepare(`PRAGMA index_list(cue_transcript_versions)`)
    .all()
    .map((row) => row.name);
  assert.ok(versionIndexes.includes('idx_cue_transcript_confirmed'), '一篇录音只能有一个确认版本');
  assert.ok(versionIndexes.includes('idx_cue_transcript_run'), '一次优化任务只能产出一个版本');

  const runCols = DB._db.prepare(`PRAGMA table_info(cue_processing_runs)`).all().map((row) => row.name);
  assert.ok(runCols.includes('version_id'), '任务要把产出记在自己身上');
  assert.ok(runCols.includes('prompt_text'), '提示词快照要跟着任务走');

  const chunkCols = DB._db.prepare(`PRAGMA table_info(cue_processing_chunks)`).all().map((row) => row.name);
  assert.ok(chunkCols.includes('raw_output'), 'v11：失败段要能存下模型原文，用来复盘');

  const tables = DB._db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
    .all()
    .map((row) => row.name);
  assert.ok(tables.includes('cue_processing_runs'), '优化任务表要建出来');
  assert.ok(tables.includes('cue_processing_chunks'), '分段结果表要建出来');

  const version = DB._db.prepare(`SELECT value FROM settings WHERE key = 'schema:version'`).get();
  assert.equal(version.value, '12', '版本号要跟着升，否则老库永远走「版本一致就跳过」的捷径');
});

test('升级时一篇录音有多个确认版本：只留版本号最大的，正文一个字不动，随后索引真的拦得住', async () => {
  const DB = await readyV10();

  // 先把唯一索引摘掉，才能造出「v9 时代可能存在的脏数据」
  DB.exec(`DROP INDEX idx_cue_transcript_confirmed`);
  DB.exec(`
    INSERT INTO cue_recordings (id, title, import_id) VALUES ('r1', '测试录音', 'imp-1');
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count, is_confirmed, confirmed_at)
    VALUES
      ('v1', 'r1', 1, 'original',  '原始正文一', 5, 1, 100),
      ('v2', 'r1', 2, 'optimized', '优化正文二', 5, 1, 200);
  `);

  pretendOldVersion(DB);
  await ensureSchema({ DB });

  const rows = DB._db
    .prepare(`SELECT id, is_confirmed, confirmed_at, content FROM cue_transcript_versions ORDER BY version_no`)
    .all();
  assert.equal(rows[0].is_confirmed, 0, '低版本号的确认状态要让出来');
  assert.equal(rows[0].confirmed_at, null, '取消确认时时间也要清掉');
  assert.equal(rows[1].is_confirmed, 1, '保留版本号最大的一条');
  assert.equal(rows[0].content, '原始正文一', '去重只动状态位，绝不动正文');
  assert.equal(rows[1].content, '优化正文二');

  assert.throws(
    () => DB.exec(`UPDATE cue_transcript_versions SET is_confirmed = 1 WHERE id = 'v1'`),
    /UNIQUE|constraint/i,
    '唯一索引要在数据库层拦住第二个确认版本'
  );
});

test('v10 老库补 raw_output：分段表原本没这列，升级后能读写，老数据不受影响', async () => {
  const DB = createD1();
  resetSchemaCache();

  // 造一张 v10 形状的分段表（就是少了 raw_output 那一列）
  DB.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO settings (key, value) VALUES ('schema:version', '10');
    CREATE TABLE cue_processing_chunks (
       run_id TEXT NOT NULL, idx INTEGER NOT NULL,
       src_start INTEGER NOT NULL DEFAULT 0, src_end INTEGER NOT NULL DEFAULT 0,
       status TEXT NOT NULL DEFAULT 'pending', content TEXT NOT NULL DEFAULT '',
       flags TEXT NOT NULL DEFAULT '[]', ratio REAL NOT NULL DEFAULT 0,
       review TEXT NOT NULL DEFAULT '[]', char_count INTEGER NOT NULL DEFAULT 0,
       tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
       finish_reason TEXT NOT NULL DEFAULT '', attempts INTEGER NOT NULL DEFAULT 0,
       claim_owner TEXT NOT NULL DEFAULT '', claimed_at INTEGER NOT NULL DEFAULT 0,
       error TEXT NOT NULL DEFAULT '',
       created_at INTEGER NOT NULL DEFAULT (unixepoch()),
       updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
       PRIMARY KEY (run_id, idx)
     );
    INSERT INTO cue_processing_chunks (run_id, idx, status, content)
      VALUES ('run-old', 0, 'done', '老段落正文');
  `);

  await ensureSchema({ DB });

  const cols = DB._db.prepare(`PRAGMA table_info(cue_processing_chunks)`).all().map((row) => row.name);
  assert.ok(cols.includes('raw_output'), 'v11 要补上 raw_output');

  const row = DB._db.prepare(`SELECT content, raw_output FROM cue_processing_chunks`).get();
  assert.equal(row.content, '老段落正文', '已有数据不能被迁移碰到');
  assert.equal(row.raw_output, '', '默认空串，不需要回填');
});

test('active 回填：只补空值，不覆盖已有值，也不把任何版本自动标成已确认', async () => {
  const DB = await readyV10();

  DB.exec(`
    INSERT INTO cue_recordings (id, title, import_id, active_transcript_id)
      VALUES ('rA', 'A', 'impA', 'vA1'), ('rB', 'B', 'impB', NULL);
    INSERT INTO cue_transcript_versions
      (id, recording_id, version_no, version_type, content, char_count)
    VALUES
      ('vA1', 'rA', 1, 'original',  'a1', 2),
      ('vA2', 'rA', 2, 'optimized', 'a2', 2),
      ('vB1', 'rB', 1, 'original',  'b1', 2),
      ('vB2', 'rB', 2, 'optimized', 'b2', 2);
  `);

  pretendOldVersion(DB);
  await ensureSchema({ DB });

  const rows = DB._db.prepare(`SELECT id, active_transcript_id FROM cue_recordings ORDER BY id`).all();
  assert.equal(rows[0].active_transcript_id, 'vA1', '已有 active 不得被覆盖成「最新一条」');
  assert.equal(rows[1].active_transcript_id, 'vB2', '空值才回填，取版本号最大的那条');

  const confirmed = DB._db
    .prepare(`SELECT count(*) AS n FROM cue_transcript_versions WHERE is_confirmed = 1`)
    .get();
  assert.equal(Number(confirmed.n), 0, '回填 active 不等于确认，一个都不许自动标成已确认');
});

test('v11 老库升级到 v12：总结表建出来，已有录音/版本一条不动', async () => {
  const DB = createD1();
  resetSchemaCache();

  // 造一个 v11 的库：只有录音、版本、优化运行时，没有 cue_summaries
  DB.exec(`
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO settings (key, value) VALUES ('schema:version', '11');
    CREATE TABLE cue_recordings (
       id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', source_app TEXT NOT NULL DEFAULT '',
       source_filename TEXT NOT NULL DEFAULT '', recorded_at INTEGER, duration_ms INTEGER,
       import_id TEXT NOT NULL, raw_hash TEXT NOT NULL DEFAULT '', active_transcript_id TEXT,
       char_count INTEGER NOT NULL DEFAULT 0, source_draft_id TEXT NOT NULL DEFAULT '',
       created_at INTEGER NOT NULL DEFAULT (unixepoch()),
       updated_at INTEGER NOT NULL DEFAULT (unixepoch()), deleted_at INTEGER
     );
    INSERT INTO cue_recordings (id, title, import_id, char_count)
      VALUES ('r-old', '老录音', 'imp-old', 42);
    CREATE TABLE cue_transcript_versions (
       id TEXT PRIMARY KEY, recording_id TEXT NOT NULL, version_no INTEGER NOT NULL,
       version_type TEXT NOT NULL DEFAULT 'original', content TEXT NOT NULL,
       char_count INTEGER NOT NULL DEFAULT 0, parent_id TEXT, source_run_id TEXT,
       review_notes TEXT, is_confirmed INTEGER NOT NULL DEFAULT 0, confirmed_at INTEGER,
       created_at INTEGER NOT NULL DEFAULT (unixepoch()),
       model TEXT NOT NULL DEFAULT '', prompt_version TEXT NOT NULL DEFAULT '',
       prompt_text TEXT NOT NULL DEFAULT '', flags TEXT NOT NULL DEFAULT '[]',
       review TEXT NOT NULL DEFAULT '[]'
     );
    INSERT INTO cue_transcript_versions (id, recording_id, version_no, content, char_count, is_confirmed)
      VALUES ('v-old', 'r-old', 1, '老正文', 3, 1);
  `);

  await ensureSchema({ DB });

  const tables = DB._db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cue_summaries'`)
    .all();
  assert.equal(tables.length, 1, 'v12 要建出总结表');

  const cols = DB._db.prepare(`PRAGMA table_info(cue_summaries)`).all().map((row) => row.name);
  for (const col of ['source_version_id', 'prompt_text', 'content', 'data', 'review', 'raw_output']) {
    assert.ok(cols.includes(col), `总结表要有 ${col}`);
  }

  const version = DB._db.prepare(`SELECT value FROM settings WHERE key = 'schema:version'`).get();
  assert.equal(version.value, '12');

  const rec = DB._db.prepare(`SELECT title, char_count FROM cue_recordings WHERE id = 'r-old'`).get();
  assert.equal(rec.title, '老录音', '升级不许碰已有录音');
  const ver = DB._db
    .prepare(`SELECT content, is_confirmed FROM cue_transcript_versions WHERE id = 'v-old'`)
    .get();
  assert.equal(ver.content, '老正文');
  assert.equal(ver.is_confirmed, 1, '确认状态不能在升级时被动过');
});

test('重复跑迁移是幂等的：列不会重复加，表不会重复建', async () => {
  const DB = await readyV10();

  pretendOldVersion(DB);
  await ensureSchema({ DB });
  pretendOldVersion(DB);
  await ensureSchema({ DB });

  for (const [table, col] of [
    ['cue_transcript_versions', 'model'],
    ['cue_transcript_versions', 'prompt_text'],
    ['cue_recordings', 'source_draft_id'],
  ]) {
    const cols = DB._db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name);
    assert.equal(cols.filter((name) => name === col).length, 1, `${table}.${col} 不能重复`);
  }

  const runs = DB._db
    .prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'cue_processing_runs'`)
    .get();
  assert.equal(Number(runs.n), 1);
});

test('Cue 接口自己触发建表：空库直接打接口也拿 200，不再是 db_not_initialized', async () => {
  const DB = createD1();
  resetSchemaCache();

  const env = {
    DB,
    COMMENTS_ADMIN_TOKEN: ADMIN_TOKEN,
    COMMENTS_ADMIN_EMAIL: 'owner@example.com',
    COMMENTS_ALLOWED_ORIGIN: ORIGIN,
    COMMENTS_SITE_URL: ORIGIN,
    COMMENTS_SALT: 'unit-test-salt',
  };

  const headers = new Headers({
    Origin: ORIGIN,
    'x-admin-token': ADMIN_TOKEN,
    'User-Agent': BROWSER_UA,
  });

  const response = await worker.fetch(new Request(`${API}/api/cue/recordings`, { headers }), env, {
    waitUntil: () => {},
    passThroughOnException() {},
  });

  assert.equal(response.status, 200, '路由自己 ensureSchema，不靠评论/会话接口先来触发');
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.items, []);

  const version = DB._db.prepare(`SELECT value FROM settings WHERE key = 'schema:version'`).get();
  assert.equal(version.value, '12');
});
