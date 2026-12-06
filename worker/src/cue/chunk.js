/**
 * 把长文切成可以独立送进模型的段。
 *
 * 三条硬要求：
 *   1. 不丢字：所有段拼起来必须逐字等于原文（有测试守着，不靠自觉）；
 *   2. 一段不超过 MAX_CHUNK_CHARS：超了就是「静默截断」的近亲，宁可多切一刀；
 *   3. 尽量在段落边界切：句子被拦腰切断，模型容易补出原文没有的连接词。
 *
 * 段落数和原文不要求一一对应（阶段 2 已放开），所以切段只需要考虑「别把语义切碎」，
 * 不需要考虑「切完还能拼回去对齐段落」。
 *
 * 这里全是纯函数，不碰网络也不碰库 —— 切段是整条链里最值得单独测的一环。
 */

export const MAX_CHUNK_CHARS = 6000;

/** 每段前面带多少字的「上一段结尾」当上下文。只给模型看，不进输出。 */
export const CONTEXT_CHARS = 200;

/**
 * 一段至少要有这么多字才值得单独发一次请求。
 * 低于它说明这个区间里没有像样的段落边界，退到句读切分 ——
 * 别为了「段落对齐」把一篇长文切成几百个几百字的小段（那样既慢又贵）。
 */
const MIN_FILL = MAX_CHUNK_CHARS / 2;

/** 剩个尾巴比这个还短就重新对半分：6000 + 80 既多花一次钱，又让最后一段没上下文。 */
const MIN_TAIL = 400;

/** 句末标点。硬切时优先落在这些符号后面，尽量不把一句话劈开。 */
const SENTENCE_END = /[。！？!?；;…\n]/;

/**
 * 找出所有「可以在这里断开」的位置（返回的是下一段的起始下标）。
 * 优先空行（\n\n，容忍中间夹空格或 CR），没有空行时退到单个换行。
 */
function collectBreaks(text, re) {
  const out = [];
  re.lastIndex = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const at = match.index + match[0].length;
    if (at > 0 && at < text.length) out.push(at);
    if (match[0].length === 0) re.lastIndex += 1; // 零宽匹配兜底，防死循环
  }
  return out;
}

function breakTiers(text) {
  const blank = collectBreaks(text, /\n[ \t\r]*\n/g);
  const line = collectBreaks(text, /\n/g);
  // 空行优先，其次单换行；两个都给，是因为「空行太稀疏」时第二层能救回来
  return blank.length ? [blank, line] : [line];
}

/** 在升序数组里找「大于 from、不超过 limit」的最大值，没有则 -1。 */
function largestAtMost(list, from, limit) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const at = list[i];
    if (at <= from) return -1;
    if (at <= limit) return at;
  }
  return -1;
}

/** 从 limit 往回找最近的句末标点，找不到就硬切在 limit。 */
function sentenceBreak(text, from, limit) {
  for (let i = limit; i > from; i -= 1) {
    if (SENTENCE_END.test(text.charAt(i - 1))) return i;
  }
  return limit;
}

/** 切点不要落在代理对中间，否则 emoji 会被劈成两个乱码字符。 */
function avoidSurrogateCut(text, at) {
  if (at <= 0 || at >= text.length) return at;
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

function pickBreak(text, tiers, from, limit) {
  for (const tier of tiers) {
    const at = largestAtMost(tier, from, limit);
    if (at > from && at - from >= MIN_FILL) return at;
  }
  return sentenceBreak(text, from, limit);
}

/**
 * 切段。返回 [{ index, start, end, charCount, context }]，按顺序排列。
 *
 * `start` / `end` 是原文中的字符下标（左闭右开），拼起来正好是全文 ——
 * 恢复、重试、比对都靠它，所以绝不能在中间做任何「规范化」。
 */
export function planChunks(text) {
  const value = typeof text === 'string' ? text : String(text == null ? '' : text);
  const len = value.length;
  if (!value.trim()) return [];

  const tiers = breakTiers(value);
  const chunks = [];
  let pos = 0;

  while (pos < len) {
    const remaining = len - pos;
    let end;

    if (remaining <= MAX_CHUNK_CHARS) {
      end = len;
    } else {
      end = pickBreak(value, tiers, pos, pos + MAX_CHUNK_CHARS);
      // 只剩个小尾巴：宁可对半分，也不要「6000 + 80」这种切法
      if (len - end < MIN_TAIL) {
        const mid = pos + Math.ceil(remaining / 2);
        const alt = pickBreak(value, tiers, pos, mid);
        end = alt > pos ? alt : mid;
      }
    }

    // 兜底：任何情况下都要往前走，否则死循环
    if (end <= pos) end = Math.min(pos + MAX_CHUNK_CHARS, len);
    end = avoidSurrogateCut(value, end);
    if (end <= pos) end = Math.min(pos + MAX_CHUNK_CHARS, len);

    chunks.push({
      index: chunks.length,
      start: pos,
      end,
      charCount: end - pos,
      context: pos > 0 ? value.slice(Math.max(0, pos - CONTEXT_CHARS), pos) : '',
    });
    pos = end;
  }

  return chunks;
}

/** 按切段方案还原出每段的原文。测试和调用方都用它，避免各自写一份 slice。 */
export function sliceChunks(text, chunks) {
  return chunks.map((chunk) => String(text).slice(chunk.start, chunk.end));
}
