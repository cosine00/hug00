/**
 * 评论抽屉的翻页与删除。
 *
 * 锁住三件事：
 *  1. 翻页的游标是「楼」不是「条」—— 否则一页 8 条可能全是同一楼的回复，
 *     用户滚到底只多看见一行；
 *  2. 每楼带回来的都是完整线程（楼主 + 全部回复），回复不单独成楼；
 *  3. 删除是硬删（库里不留痕），删完这一楼不再出现在列表里，条数与楼数一起减；
 *     spam 仍是软标记，误判要能捞回来。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createD1 } from './helpers/d1.mjs';
import { ensureSchema } from '../worker/src/db.js';
import { adminThreads, adminUpdate } from '../worker/src/service.js';

/**
 * 造 6 楼：时间递增，id 也递增。
 * 第 3 楼带两条回复，第 5 楼带一条，其余是单条。
 *
 * 整个文件共用同一个内存库：ensureSchema 里的 schemaReady 是模块级标记，
 * 第二次调用会直接返回 true，另开一个库反而会「建表被跳过」。
 * 每次 seed 前清空数据，效果等同新建。
 */
let cached = null;

async function seed() {
  if (!cached) {
    cached = { DB: createD1() };
    await ensureSchema(cached);
  }
  const env = cached;
  const db = env.DB._db;
  db.exec(`
    DELETE FROM comments;
    DELETE FROM threads;
    INSERT INTO threads (key, url, title) VALUES ('post:/p/1/', 'https://hux.ink/p/1/', '第一篇');
    INSERT INTO comments (id, thread_key, nick, content, status, created_at) VALUES
      (1,  'post:/p/1/', '甲', '一楼', 'approved', 1000),
      (2,  'post:/p/1/', '乙', '二楼', 'approved', 1100),
      (3,  'post:/p/1/', '丙', '三楼', 'approved', 1200),
      (4,  'post:/p/1/', '丁', '四楼', 'approved', 1300),
      (5,  'post:/p/1/', '戊', '五楼', 'approved', 1400),
      (6,  'post:/p/1/', '己', '六楼', 'approved', 1500);
    INSERT INTO comments (id, thread_key, parent_id, root_id, nick, content, status, created_at) VALUES
      (7,  'post:/p/1/', 3, 3, '甲', '回三楼 a', 'approved', 1210),
      (8,  'post:/p/1/', 3, 3, '乙', '回三楼 b', 'approved', 1220),
      (9,  'post:/p/1/', 5, 5, '丙', '回五楼', 'approved', 1410);
  `);
  return env;
}

test('翻页的游标是楼：每页 2 楼，翻到底不重不漏', async () => {
  const env = await seed();

  const first = await adminThreads(env, { limit: 2, offset: 0 });
  assert.deepEqual(first.groups.map((g) => g.id), [6, 5]);
  assert.equal(first.hasMore, true);
  assert.equal(first.threads, 6);
  assert.equal(first.total, 9, '9 条评论 = 6 个楼主 + 3 条回复');
  assert.equal(first.offset, 2);

  const second = await adminThreads(env, { limit: 2, offset: first.offset });
  assert.deepEqual(second.groups.map((g) => g.id), [4, 3]);

  const third = await adminThreads(env, { limit: 2, offset: second.offset });
  assert.deepEqual(third.groups.map((g) => g.id), [2, 1]);
  assert.equal(third.hasMore, false, '最后一页要明确告诉前端到底了');

  const seen = [...first.groups, ...second.groups, ...third.groups].map((g) => g.id);
  assert.equal(new Set(seen).size, 6, '六楼各出现一次');
});

test('一页里带上整楼：楼主 + 全部回复，回复不单独成楼', async () => {
  const env = await seed();
  const page = await adminThreads(env, { limit: 1, offset: 1 });
  const five = page.groups[0];
  assert.equal(five.id, 5);
  assert.equal(five.replies.length, 1);
  assert.equal(five.replies[0].content, '回五楼');

  const third = (await adminThreads(env, { limit: 1, offset: 3 })).groups[0];
  assert.equal(third.id, 3);
  assert.deepEqual(third.replies.map((r) => r.id), [7, 8], '回复按时间正序，读起来才像对话');
});

test('按 status 过滤不再拼出两句 WHERE', async () => {
  const env = await seed();
  // 之前这里会变成 `WHERE (...) WHERE c.status = ?`，直接抛语法错；
  // 因为前端一直传 status=all，线上从没触发过
  const spam = await adminThreads(env, { status: 'approved', limit: 2 });
  assert.equal(spam.groups.length, 2);
  const deleted = await adminThreads(env, { status: 'deleted', limit: 2 });
  assert.equal(deleted.groups.length, 0);
});

test('硬删一楼：整楼连回复一起从库里消失，楼数与条数一起减', async () => {
  const env = await seed();
  await adminUpdate(env, { action: 'hard-delete', id: 3 });

  const page = await adminThreads(env, { limit: 10, offset: 0 });
  assert.ok(!page.groups.some((g) => g.id === 3), '删掉的楼不该再出现，否则会以为没删成功');
  assert.equal(page.threads, 5);
  assert.equal(page.total, 6, '一楼带两条回复，一起从 9 减到 6');

  // 硬删的判据不在列表上，在库里：这三行必须真的没了
  const left = env.DB._db.prepare('SELECT COUNT(*) AS c FROM comments WHERE id IN (3,7,8)').get();
  assert.equal(left.c, 0, '硬删之后库里不该留墓碑');
});

test('旧的 delete 动作同样硬删（缓存里的旧页面发的还是 delete）', async () => {
  const env = await seed();
  await adminUpdate(env, { action: 'delete', id: 5 });

  const left = env.DB._db.prepare('SELECT COUNT(*) AS c FROM comments WHERE id IN (5,9)').get();
  assert.equal(left.c, 0, 'delete 与 hard-delete 必须同义');
});

test('spam 仍是软标记：误判要能捞回来', async () => {
  const env = await seed();
  await adminUpdate(env, { action: 'spam', id: 2 });

  const row = env.DB._db.prepare('SELECT status FROM comments WHERE id = 2').get();
  assert.equal(row.status, 'spam', 'spam 只改状态，不能物理删');
});

test('硬删一条回复：只去掉这一条，楼还在', async () => {
  const env = await seed();
  await adminUpdate(env, { action: 'delete', id: 8 });

  const group = (await adminThreads(env, { limit: 10, offset: 0 })).groups.find((g) => g.id === 3);
  assert.ok(group, '楼主还在，这一楼就该还在');
  assert.deepEqual(group.replies.map((r) => r.id), [7]);
});

test('删到一页空了也不报错，并且不谎报还有更多', async () => {
  const env = await seed();
  for (const id of [1, 2, 3, 4, 5, 6]) await adminUpdate(env, { action: 'delete', id });
  const page = await adminThreads(env, { limit: 8, offset: 0 });
  assert.deepEqual(page.groups, []);
  assert.equal(page.hasMore, false);
  assert.equal(page.total, 0);
  assert.equal(page.offset, 0, '空页时游标不前进，避免前端越翻越远');
});
