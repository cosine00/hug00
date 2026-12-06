/**
 * 线上库是 v8（Cue 阶段 1），这次加了 source_draft_id，升到 v9。
 *
 * 这条测试专门守住那个已知的坑：带新列的 CREATE INDEX 如果排在 ALTER 之前，
 * 老库会直接抛 "no such column"，整条建表流程崩掉，之后每个请求都 500。
 * 所以用一份 v8 形状的库跑一遍真实升级，而不是只用空库测。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ensureSchema } from '../worker/src/db.js';
import { createD1 } from './helpers/d1.mjs';

test('v8 老库升到 v9：先补列再建索引，不抛 no such column', async () => {
  const DB = createD1();

  // 造一个 v8 的库：cue_recordings 还没有 source_draft_id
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

  const columns = DB._db.prepare(`PRAGMA table_info(cue_recordings)`).all().map((row) => row.name);
  assert.ok(columns.includes('source_draft_id'), '老库要补上 source_draft_id');

  const indexes = DB._db.prepare(`PRAGMA index_list(cue_recordings)`).all().map((row) => row.name);
  assert.ok(indexes.includes('idx_cue_recordings_draft'), '补列之后才能建这个索引');

  const version = DB._db.prepare(`SELECT value FROM settings WHERE key = 'schema:version'`).get();
  assert.equal(version.value, '9', '版本号要跟着升，否则老库永远走「版本一致就跳过」的捷径');

  // 同一个库再跑一次：ensureSchema 有「本 isolate 只跑一次」的缓存，
  // 这里断言的是不抛错、列不会重复加（缓存命中就直接返回，不影响正确性）。
  await ensureSchema({ DB });
  const again = DB._db.prepare(`PRAGMA table_info(cue_recordings)`).all().map((row) => row.name);
  assert.equal(again.filter((name) => name === 'source_draft_id').length, 1);
});

