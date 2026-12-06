/**
 * 提示词与输出契约的测试。
 *
 * 这些断言看着像「抄了一遍提示词」，但它们守的是几条会被改坏的硬约束：
 * 不许把整理写成总结、不许要求段落一一对应、suggestion 不许进正文、
 * 输出必须是纯 JSON 不带围栏。改提示词时如果把这些删了，测试会先响。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildOptimizeMessages,
  buildOptimizeUserMessage,
  FLAG_KINDS,
  OPTIMIZE_MAX_OUTPUT_TOKENS,
  OPTIMIZE_SYSTEM_PROMPT,
  OPTIMIZE_TIMEOUT_MS,
  PROMPT_VERSION,
} from '../worker/src/cue/prompts.js';

test('提示词版本号是 opt-v1，且随文本一起可回溯', () => {
  assert.equal(PROMPT_VERSION, 'opt-v1');
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.length > 200, '别把提示词换成一句占位符');
});

test('系统提示词的核心禁令都在：整理不是总结、不新增、不删减、不改变观点', () => {
  for (const keyword of [
    '不是「总结」',
    '不新增原文没有的事实',
    '不删减实质内容',
    '不改变说话人的观点',
    '不为了压缩篇幅而删除任何有效信息',
  ]) {
    assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes(keyword), `提示词里缺「${keyword}」`);
  }
});

test('已经放开段落数量限制：不再要求段落一一对应，改为保留表达顺序', () => {
  assert.ok(
    OPTIMIZE_SYSTEM_PROMPT.includes('不必与原文段落一一对应'),
    '要点明段落可以拆分合并'
  );
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('保留原文的表达顺序'), '顺序必须保留');
  assert.ok(
    !OPTIMIZE_SYSTEM_PROMPT.includes('段落数与原文一致'),
    '阶段 2 已取消「段落数量必须一致」这条硬要求'
  );
});

test('待确认事项与正文分离：suggestion 只能给人看，不许写进正文', () => {
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('绝不能把猜测写进正文'));
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('text 里不要出现任何标记符号'));
  assert.deepEqual(FLAG_KINDS, ['person', 'org', 'amount', 'date', 'term']);
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('person（人名）'));
});

test('输出契约是纯 JSON，明确禁止代码围栏', () => {
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('"text": "整理后的正文"'));
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('"flags"'));
  assert.ok(OPTIMIZE_SYSTEM_PROMPT.includes('不要代码围栏'));
});

test('分段参数与已确认的决策一致：max_tokens 12000、超时 90 秒', () => {
  assert.equal(OPTIMIZE_MAX_OUTPUT_TOKENS, 12000);
  assert.equal(OPTIMIZE_TIMEOUT_MS, 90000);
});

test('多段时用户消息点明第几段、共几段，并给出本段字数', () => {
  const msg = buildOptimizeUserMessage({ text: '一二三四五', index: 2, total: 7 });
  assert.ok(msg.includes('第 3/7 段'));
  assert.ok(msg.includes('本段 5 字'));
  assert.ok(msg.includes('请只整理这一段'));
});

test('单段时不提「第几段」，按全文处理', () => {
  const msg = buildOptimizeUserMessage({ text: '只有一段文字', index: 0, total: 1 });
  assert.ok(!msg.includes('第 1/1 段'));
  assert.ok(msg.includes('请整理全文'));
});

test('有上下文时明确要求不要输出，没有上下文时不留空标签', () => {
  const withCtx = buildOptimizeUserMessage({ text: '正文', context: '上一段的结尾', index: 1, total: 3 });
  assert.ok(withCtx.includes('【上一段结尾，仅供你理解上下文，不要出现在输出里】'));
  assert.ok(withCtx.includes('上一段的结尾'));

  const without = buildOptimizeUserMessage({ text: '正文', index: 0, total: 1 });
  assert.ok(!without.includes('【上一段结尾'));
});

test('消息体是 system + user 两条，system 永远同一份', () => {
  const a = buildOptimizeMessages({ text: '第一段', index: 0, total: 2 });
  const b = buildOptimizeMessages({ text: '第二段', context: '第一段结尾', index: 1, total: 2 });

  assert.equal(a.length, 2);
  assert.equal(a[0].role, 'system');
  assert.equal(a[0].content, OPTIMIZE_SYSTEM_PROMPT);
  assert.equal(b[0].content, a[0].content, '同一任务的所有分段必须共用一个 system 提示词');
  assert.equal(a[1].role, 'user');
  assert.notEqual(a[1].content, b[1].content);
});
