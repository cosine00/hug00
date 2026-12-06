/**
 * 切段纯函数测试。
 *
 * 最关键的一条是「不丢字」：所有段拼起来必须逐字等于原文。
 * 这条只要破了，用户的长文就会在不知情的情况下少一段 —— 比报错严重得多。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CONTEXT_CHARS,
  MAX_CHUNK_CHARS,
  planChunks,
  sliceChunks,
} from '../worker/src/cue/chunk.js';

/** 造一段像录音转写的长文：句子以句号结尾，段落之间空行 */
function makeParagraph(seed, chars) {
  let out = '';
  while (out.length < chars) out += `第${seed}段第${out.length}个字，这里是一句完整的话。`;
  return out.slice(0, chars);
}

function makeText(paragraphs, size) {
  return Array.from({ length: paragraphs }, (_, i) => makeParagraph(i + 1, size)).join('\n\n');
}

test('短文本只有一段，start/end 覆盖全文，首段没有上下文', () => {
  const text = '今天聊了三件事。第一是预算，第二是人员，第三是时间。';
  const chunks = planChunks(text);

  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].start, 0);
  assert.equal(chunks[0].end, text.length);
  assert.equal(chunks[0].charCount, text.length);
  assert.equal(chunks[0].context, '');
  assert.equal(sliceChunks(text, chunks).join(''), text);
});

test('空文本与纯空白返回空方案，不产生空段', () => {
  assert.deepEqual(planChunks(''), []);
  assert.deepEqual(planChunks('   \n\n  \t '), []);
  assert.deepEqual(planChunks(null), []);
});

test('长文切段：每段不超上限，拼起来逐字等于原文', () => {
  const text = makeText(40, 900); // 约 3.6 万字
  const chunks = planChunks(text);

  assert.ok(chunks.length > 1, '这个长度必须切');
  for (const chunk of chunks) {
    assert.ok(chunk.charCount <= MAX_CHUNK_CHARS, `第 ${chunk.index} 段 ${chunk.charCount} 字，超了`);
    assert.ok(chunk.charCount > 0, '不允许出现空段');
  }
  assert.equal(sliceChunks(text, chunks).join(''), text, '拼起来必须与原文完全一致');
});

test('有空行时优先在空行处切，不把段落劈开', () => {
  const text = makeText(20, 700);
  const chunks = planChunks(text);

  for (const chunk of chunks) {
    if (chunk.end >= text.length) continue;
    const tail = text.slice(chunk.end - 4, chunk.end);
    assert.match(tail, /\n[ \t\r]*\n$/, `第 ${chunk.index} 段应停在空行之后，实际停在 ${JSON.stringify(tail)}`);
  }
});

test('一整段没有空行时退到单换行，仍不超上限', () => {
  const lines = Array.from({ length: 400 }, (_, i) => `第${i}行，这是一句很短的话。`).join('\n');
  const chunks = planChunks(lines);

  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.charCount <= MAX_CHUNK_CHARS);
  assert.equal(sliceChunks(lines, chunks).join(''), lines);
});

test('单段超长且没有任何换行：按句末标点硬切，不截断、不丢字', () => {
  const text = makeParagraph(9, 20000).replace(/\n/g, '');
  const chunks = planChunks(text);

  assert.ok(chunks.length >= 4, `2 万字至少要切 4 段，实际 ${chunks.length}`);
  for (const chunk of chunks) {
    assert.ok(chunk.charCount <= MAX_CHUNK_CHARS);
    if (chunk.end < text.length) {
      assert.equal(text.charAt(chunk.end - 1), '。', '切口应落在句号之后');
    }
  }
  assert.equal(sliceChunks(text, chunks).join(''), text);
});

test('尾巴太短时对半分，不产生「6000 + 100」这种切法', () => {
  const head = makeParagraph(1, 6000);
  const text = `${head}\n\n${makeParagraph(2, 100)}`;
  const chunks = planChunks(text);

  assert.equal(chunks.length, 2);
  for (const chunk of chunks) {
    assert.ok(chunk.charCount >= 400, `每段都不能是碎尾巴，实际 ${chunk.charCount}`);
    assert.ok(chunk.charCount <= MAX_CHUNK_CHARS);
  }
  assert.equal(chunks[0].charCount + chunks[1].charCount, text.length);
});

test('切口不落在代理对中间，emoji 不会被打碎', () => {
  const text = `${'啊'.repeat(5998)}😀${'哦'.repeat(3000)}`;
  const chunks = planChunks(text);

  for (const chunk of chunks) {
    if (chunk.end >= text.length) continue;
    const code = text.charCodeAt(chunk.end - 1);
    assert.ok(code < 0xd800 || code > 0xdbff, '不能用高代理位当结尾');
  }
  assert.equal(sliceChunks(text, chunks).join(''), text);
});

test('除首段外每段都带上一段结尾当上下文，长度受 CONTEXT_CHARS 限制', () => {
  const text = makeText(30, 1000);
  const chunks = planChunks(text);

  assert.ok(chunks.length > 1);
  assert.equal(chunks[0].context, '', '首段没有上一段');
  for (const chunk of chunks.slice(1)) {
    assert.ok(chunk.context.length > 0, `第 ${chunk.index} 段缺上下文`);
    assert.ok(chunk.context.length <= CONTEXT_CHARS);
    assert.equal(
      chunk.context,
      text.slice(Math.max(0, chunk.start - CONTEXT_CHARS), chunk.start),
      '上下文必须是原文里紧挨着的那一段，不能自己编'
    );
  }
});

test('每段的 start/end 连续无缝，不重叠不遗漏', () => {
  const text = makeText(25, 800);
  const chunks = planChunks(text);

  assert.equal(chunks[0].start, 0);
  for (let i = 1; i < chunks.length; i += 1) {
    assert.equal(chunks[i].start, chunks[i - 1].end, '段与段之间不能有缝');
  }
  assert.equal(chunks[chunks.length - 1].end, text.length);
});

test('CRLF 换行同样能切，且拼回来一个字节不差', () => {
  const text = Array.from({ length: 180 }, (_, i) => `第${i}行内容，随便写点什么。`).join('\r\n\r\n');
  const chunks = planChunks(text);

  assert.ok(chunks.length >= 1);
  for (const chunk of chunks) assert.ok(chunk.charCount <= MAX_CHUNK_CHARS);
  assert.equal(sliceChunks(text, chunks).join(''), text);
});
