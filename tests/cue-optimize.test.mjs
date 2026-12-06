/**
 * 质检纯函数测试：解析、长度带、数字/日期一致性、标记定位。
 *
 * 这些闸门是「不信模型守规矩」的那一层。它们的误判代价不对称：
 *   放过了 → 一篇被改成摘要的稿子进版本，最坏；
 *   拦错了 → 多花一次重试的钱、多一次人工确认，可接受。
 * 但「一千万元 vs 1000万元」这种格式差异必须放过，否则整篇长文会被反复退回。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  compareNumericFacts,
  lengthBand,
  lengthRatio,
  locateFlags,
  numericFacts,
  parseOptimizeOutput,
  parseReview,
  stripFence,
} from '../worker/src/cue/quality.js';

/* ------------------------------- 解析 ------------------------------- */

test('正常 JSON：正文与 flags 都取出来', () => {
  const res = parseOptimizeOutput(
    JSON.stringify({
      text: '第一段整理后的正文，提到张伟。',
      flags: [{ quote: '张伟', kind: 'person', reason: '听不清', suggestion: '张玮' }],
    })
  );
  assert.equal(res.ok, true);
  assert.equal(res.text, '第一段整理后的正文，提到张伟。');
  assert.equal(res.flags.length, 1);
  assert.equal(res.flags[0].kind, 'person');
});

test('被代码围栏包住 / 前后带废话，也能解析出来', () => {
  const body = JSON.stringify({ text: '正文。', flags: [] });
  assert.equal(parseOptimizeOutput('```json\n' + body + '\n```').text, '正文。');
  const chatty = parseOptimizeOutput(`好的，整理结果如下：\n${body}\n希望有帮助。`);
  assert.equal(chatty.ok, true);
  assert.equal(chatty.text, '正文。');
});

test('非 JSON：ok=false + bad_json，不抛异常', () => {
  const res = parseOptimizeOutput('抱歉，我无法完成这个任务。');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'bad_json');
});

test('JSON 合法但正文为空：empty_text', () => {
  const res = parseOptimizeOutput('{"text":"   ","flags":[]}');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'empty_text');
});

test('flags 白名单：非法 kind 归到 term，quote 不在正文里的丢弃并计数', () => {
  const res = parseOptimizeOutput(
    JSON.stringify({
      text: '会上确认了预算。',
      flags: [
        { quote: '预算', kind: 'money', reason: '口径不明' },
        { quote: '不存在的话', kind: 'person', reason: '瞎编的' },
        { quote: '会上', kind: 'DATE', reason: '日期不确定' },
      ],
    })
  );
  assert.equal(res.flags.length, 2, '定位不到的标记要丢掉');
  assert.equal(res.flags[0].kind, 'term', '不认识的 kind 归到 term');
  assert.equal(res.flags[1].kind, 'date', 'kind 大小写不敏感');
  assert.equal(res.droppedFlags, 1);
});

test('stripFence 只剥唯一的整体围栏，不碰正文里的围栏', () => {
  assert.equal(stripFence('```\nabc\n```'), 'abc');
  assert.equal(stripFence('```\nabc\n```\n后面还有话'), '```\nabc\n```\n后面还有话');
});

/* ------------------------------- 长度带 ------------------------------- */

test('长度带三档：≥85% 通过、70%~85% 压缩、<70% 判失败', () => {
  assert.equal(lengthBand(1000, 1000), 'ok');
  assert.equal(lengthBand(1000, 850), 'ok');
  assert.equal(lengthBand(1000, 820), 'compressed');
  assert.equal(lengthBand(1000, 700), 'compressed');
  assert.equal(lengthBand(1000, 690), 'failed');
  assert.equal(lengthRatio(0, 0), 1, '空原文不该算出 0 以外的怪比例');
});

/* ---------------------------- 数字一致性 ---------------------------- */

test('格式转换不算变化：一千万元 = 1000万元 = 10000000', () => {
  const res = compareNumericFacts('这次预算一千万元。', '这次预算 1000 万元。');
  assert.equal(res.ok, true);
  assert.deepEqual(res.hardMissing, []);
});

test('日期三种写法等价：2026.12.06 = 2026-12-06 = 2026年12月6日', () => {
  const a = compareNumericFacts('会议定在 2026.12.06 上午。', '会议定在 2026年12月6日 上午。');
  assert.equal(a.ok, true);
  const b = compareNumericFacts('会议定在 2026-12-06。', '会议定在 2026.12.06。');
  assert.equal(b.ok, true);
});

test('金额真的变了要拦住，并指出是哪个数字', () => {
  const res = compareNumericFacts('费用控制在 8 万以内。', '费用控制在 5 万以内。');
  assert.equal(res.ok, false);
  assert.equal(res.hardMissing.length, 1);
  assert.equal(res.hardExtra.length, 1);
  assert.ok(res.hardMissing[0].raw.includes('8'));
});

test('区间简写与展开写法等价：8-10万 = 8万到10万', () => {
  const res = compareNumericFacts('预算 8-10万 之间。', '预算 8 万到 10 万之间。');
  assert.equal(res.ok, true);
});

test('百分比两种写法等价：百分之五十 = 50%', () => {
  const res = compareNumericFacts('覆盖率百分之五十。', '覆盖率 50%。');
  assert.equal(res.ok, true);
});

test('口语省略的中文数字：一万五 = 1.5万 = 15000', () => {
  const facts = numericFacts('这个项目一万五。');
  assert.ok(facts.some((item) => item.key === 'num:15000'));

  const res = compareNumericFacts('这个项目一万五。', '这个项目 1.5 万。');
  assert.equal(res.ok, true);
});

test('小数目（第一次、三个人）只算软事实，不拦，留给人工看一眼', () => {
  const res = compareNumericFacts('第一次开会来了三个人。', '首次开会来了三人。');
  assert.equal(res.ok, true, '合并句子时丢掉一个「一次」不该让整段作废');
  assert.ok(res.soft.length >= 1, '但要记一笔给人看');
});

test('「一心一意」「一下子」这类口语不被当成数字事实', () => {
  assert.deepEqual(numericFacts('他一心一意做事，一下子就做完了。'), []);
});

test('新增原文没有的金额同样算变化', () => {
  const res = compareNumericFacts('预算还没定。', '预算 30 万。');
  assert.equal(res.ok, false);
  assert.equal(res.hardExtra.length, 1);
});

test('型号/编号里的数字不当数值：V300 写成 V3.0 不算改数', () => {
  // 真实事故：一段 666 字的稿子里有「有 V300」，模型规范成 V3.0，
  // 300 被当成金额硬拦，整段重试 4 次全废、任务卡在 blocked。
  const res = compareNumericFacts('有 VR 有 V300，我相信是能做出来的。', '有 VR 有 V3.0，我相信是能做出来的。');
  assert.equal(res.ok, true);
  assert.deepEqual(numericFacts('有 V300 和 V1 板。'), [], '标识符整个跳过，连软事实都不记');
  assert.deepEqual(numericFacts('型号 A4，SKU123，电压 300V。'), []);
});

test('跳过标识符之后，真正的金额/数量照样拦', () => {
  const money = compareNumericFacts('预算 300 万，压到 300 万以内。', '预算 500 万，压到 500 万以内。');
  assert.equal(money.ok, false);
  assert.equal(money.hardMissing.length, 1);
  const count = compareNumericFacts('一共 300 件。', '一共 800 件。');
  assert.equal(count.ok, false);
});

/* ------------------------------ 标记定位 ------------------------------ */

test('同一片段出现两次就标 locatable=false，只进列表不画线', () => {
  const [once] = locateFlags('预算已经确认。', [{ quote: '预算' }]);
  assert.equal(once.occurrences, 1);
  assert.equal(once.locatable, true);

  const [twice] = locateFlags('预算确认了，预算就这样。', [{ quote: '预算' }]);
  assert.equal(twice.occurrences, 2);
  assert.equal(twice.locatable, false);
});

test('review 列的坏 JSON 当空数组，不让详情页 500', () => {
  assert.deepEqual(parseReview('not-json'), []);
  assert.deepEqual(parseReview(''), []);
  assert.deepEqual(parseReview('[{"type":"compress"}]'), [{ type: 'compress' }]);
});
