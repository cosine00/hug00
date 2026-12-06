/**
 * 文稿差异（static/beta/js/cue-diff.js）的单元测试。
 *
 * 要守住两条：
 *   1. 不能骗人：把 same / del / change(a) 按序拼起来，逐行等于左边；
 *      把 same / ins / change(b) 拼起来，逐行等于右边。对不齐可以粗，但不能错。
 *   2. 不能卡死：段数、字数夸张时走降级路径，而不是 O(n·m) 一把梭。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.join(here, '../static/beta/js/cue-diff.js'), 'utf8');

const sandbox = { module: { exports: {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox);

const CueDiff = sandbox.module.exports;
const { diffLines, diffChars, diffSummary, splitLines } = CueDiff;

/** 跨 realm 的数组/对象原型不同，deepEqual 前先转成本 realm 的普通值。 */
function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

/** 规范化：和 diffLines 内部的切行规则保持一致，用来做「可还原」断言。 */
function norm(text) {
  return splitLines(text).join('\n');
}

/** 左半边拼回来（same + del + change.a）。 */
function rebuildLeft(ops) {
  return ops
    .map((op) => {
      if (op.type === 'same') return op.text;
      if (op.type === 'del') return op.text;
      if (op.type === 'change') return op.a;
      return '';
    })
    .filter((line) => line !== '')
    .join('\n');
}

/** 右半边拼回来（same + ins + change.b）。 */
function rebuildRight(ops) {
  return ops
    .map((op) => {
      if (op.type === 'same') return op.text;
      if (op.type === 'ins') return op.text;
      if (op.type === 'change') return op.b;
      return '';
    })
    .filter((line) => line !== '')
    .join('\n');
}

const ORIGINAL = [
  '第一段：预算复核先过一遍。',
  '第二段：差旅压到八万以内，超了要单独报。',
  '第三段：客户那边的合同下周一再谈。',
].join('\n');

test('切行：去掉空行和首尾空白，不改变文字内容', () => {
  assert.deepEqual(plain(splitLines('  A  \n\n\n B\n  \nC ')), ['A', 'B', 'C']);
  assert.deepEqual(plain(splitLines('')), []);
  assert.deepEqual(plain(splitLines(null)), []);
});

test('完全一样：全是 same，不产生任何删改', () => {
  const ops = diffLines(ORIGINAL, ORIGINAL);
  assert.equal(ops.length, 3);
  assert.ok(ops.every((op) => op.type === 'same'));
  assert.deepEqual(plain(diffSummary(ops)), { changed: 0, added: 0, removed: 0, total: 0 });
});

test('改了一段：标成 change，字符级只圈出改动的那几个字', () => {
  const revised = ORIGINAL.replace('八万', '七万五');
  const ops = diffLines(ORIGINAL, revised);

  const changed = ops.filter((op) => op.type === 'change');
  assert.equal(changed.length, 1);
  assert.equal(ops.filter((op) => op.type === 'same').length, 2);

  const parts = changed[0].parts;
  // 字符级会把「八万 → 七万五」拆成 删「八」、加「七」「五」，中间的「万」认作未改
  assert.ok(parts.some((p) => p.type === 'del' && p.text.includes('八')));
  assert.ok(parts.some((p) => p.type === 'ins' && p.text.includes('七')));
  assert.ok(parts.some((p) => p.type === 'ins' && p.text.includes('五')));
  // 公共部分不该被涂成红绿
  assert.ok(parts.some((p) => p.type === 'same' && p.text.startsWith('第二段：差旅压到')));

  assert.equal(rebuildLeft(ops), norm(ORIGINAL));
  assert.equal(rebuildRight(ops), norm(revised));
});

test('删掉一段、加一段：左边拼得回原文，右边拼得回新稿', () => {
  const removed = ['第一段：预算复核先过一遍。', '第三段：客户那边的合同下周一再谈。'].join('\n');
  const opsDel = diffLines(ORIGINAL, removed);
  assert.equal(opsDel.filter((op) => op.type === 'del').length, 1);
  assert.equal(rebuildLeft(opsDel), norm(ORIGINAL));
  assert.equal(rebuildRight(opsDel), norm(removed));

  const added = ORIGINAL + '\n第四段：下周把纪要发出去。';
  const opsIns = diffLines(ORIGINAL, added);
  assert.equal(opsIns.filter((op) => op.type === 'ins').length, 1);
  assert.equal(rebuildLeft(opsIns), norm(ORIGINAL));
  assert.equal(rebuildRight(opsIns), norm(added));
});

test('段落换位置：不炸，也不丢内容', () => {
  const swapped = [
    '第二段：差旅压到八万以内，超了要单独报。',
    '第一段：预算复核先过一遍。',
    '第三段：客户那边的合同下周一再谈。',
  ].join('\n');
  const ops = diffLines(ORIGINAL, swapped);
  assert.equal(rebuildLeft(ops), norm(ORIGINAL));
  assert.equal(rebuildRight(ops), norm(swapped));
  assert.ok(diffSummary(ops).total > 0);
});

test('段落全换：退化成 change，不会出现满屏 del + ins', () => {
  const ops = diffLines('甲\n乙\n丙', '丁\n戊\n己');
  assert.equal(ops.filter((op) => op.type === 'change').length, 3);
  assert.equal(rebuildLeft(ops), '甲\n乙\n丙');
  assert.equal(rebuildRight(ops), '丁\n戊\n己');
});

test('字符级：掐掉公共前后缀，中间只留真正改动的部分', () => {
  const parts = diffChars('差旅压到八万以内', '差旅压到七万五以内');
  const same = parts.filter((p) => p.type === 'same').map((p) => p.text).join('');
  assert.equal(same, '差旅压到万以内');
  assert.ok(parts.some((p) => p.type === 'del' && p.text === '八'));
  const added = parts.filter((p) => p.type === 'ins').map((p) => p.text).join('');
  assert.equal(added, '七五');
});

test('字符级：中间改动区太长时走降级，整块删加而不是死算', () => {
  const a = '甲'.repeat(2000);
  const b = '乙'.repeat(2000);
  const started = Date.now();
  const parts = diffChars(a, b);
  const cost = Date.now() - started;

  assert.ok(cost < 900, `降级路径应当在毫秒级完成，实际 ${cost}ms`);
  assert.deepEqual(plain(parts.map((p) => p.type)), ['del', 'ins']);
});

test('段数过多（超过 200×200）：按位置配对，仍然两头都能还原', () => {
  const left = Array.from({ length: 300 }, (_, i) => `第 ${i} 行：原始内容。`).join('\n');
  const right = Array.from({ length: 300 }, (_, i) => `第 ${i} 行：改过的内容。`).join('\n');

  const started = Date.now();
  const ops = diffLines(left, right);
  const cost = Date.now() - started;

  assert.ok(cost < 900, `300 行应走降级路径，实际 ${cost}ms`);
  assert.equal(rebuildLeft(ops), norm(left));
  assert.equal(rebuildRight(ops), norm(right));
});

test('空稿：两边都空就空结果，一边空就全是删或加', () => {
  assert.deepEqual(plain(diffLines('', '')), []);
  const onlyLeft = diffLines('甲\n乙', '');
  assert.equal(onlyLeft.length, 2);
  assert.ok(onlyLeft.every((op) => op.type === 'del'));
  const onlyRight = diffLines('', '甲\n乙');
  assert.ok(onlyRight.every((op) => op.type === 'ins'));
});

test('CRLF / 多余空行不影响对齐结果', () => {
  const crlf = ORIGINAL.replace(/\n/g, '\r\n') + '\r\n\r\n';
  const ops = diffLines(ORIGINAL, crlf);
  assert.ok(ops.every((op) => op.type === 'same'));
});
