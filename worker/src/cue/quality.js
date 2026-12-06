/**
 * AI 输出的质检：解析、长度带、数字/日期一致性、待确认事项定位。
 *
 * 为什么单独一层：提示词是「请求模型守规矩」，这里是「不信它守规矩」。
 * 模型被要求输出 JSON、别压成摘要、数字照抄，但它总会偶尔不听话 ——
 * 这一层就是兜底的三道闸门，全部是纯函数，能单测、能被复用。
 *
 * 三道闸门的分工（对应阶段 2 的修正决策）：
 *   1. 长度带：≥85% 通过；70%~85% 放行但标「重点复核」；<70% 判失败。
 *   2. 数字/日期：标准化之后再比，允许「一千万元 / 1000万元」「2026.12.06 / 2026年12月6日」
 *      这类格式转换；数值真的变了才拦。
 *   3. flags 定位：quote 必须在正文里逐字出现；出现多次就只进列表、不强行标注。
 *
 * 关于「硬/软」两级数字：
 * 金额、日期、百分比、以及 100 以上的数量，算硬事实 —— 变了就拦；
 * 「第一次」「三个」这种小数目算软事实 —— 对不上只在待复核里记一笔，不拦。
 * 不分级的话，模型把两句并成一句少说一个「一次」，整段就会被反复退回，没法用。
 */

import { FLAG_KINDS } from './prompts.js';

/** 正常通过的下限。低于它但高于 FLOOR 算「压缩异常」，要人重点看。 */
export const LENGTH_PASS = 0.85;
/** 硬底线。低于它一律判失败，允许重试或人工介入，绝不当成成品进版本。 */
export const LENGTH_FLOOR = 0.7;

/** 一段最多记多少条待确认，防止模型把整篇都标成「拿不准」。 */
const MAX_FLAGS_PER_CHUNK = 40;

/** 小于这个数的「个数/次数」不硬拦，因为合并句子时丢掉一个量词很常见。 */
const HARD_VALUE_THRESHOLD = 100;

/* ------------------------------ 输出解析 ------------------------------ */

/** 模型偶尔还是会把整段答案套进 ``` 里，是「唯一的围栏」就剥掉。 */
export function stripFence(raw) {
  const source = String(raw == null ? '' : raw).trim();
  const match = source.match(/^```[a-zA-Z0-9+-]*[ \t]*\n([\s\S]*?)\n?```$/);
  return match ? match[1].trim() : source;
}

/** 从一段文本里截出第一个「括号配平」的 JSON 对象，应对「好的，结果如下：{...}」。 */
function firstJsonObject(text) {
  const source = String(text || '');
  const start = source.indexOf('{');
  if (start < 0) return '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return '';
}

function cleanString(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * 解析模型的那一段回复。
 *
 * 返回 { ok, text, flags, droppedFlags, error }：
 *   ok=false 时 error 是给人看的短句，调用方据此把这一段标成失败（可重试）。
 *   flags 已过白名单：kind 必须是五种之一，quote 必须能在正文里逐字找到。
 */
export function parseOptimizeOutput(raw) {
  const body = stripFence(raw);
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    const snippet = firstJsonObject(body);
    if (snippet) {
      try {
        parsed = JSON.parse(snippet);
      } catch {
        parsed = null;
      }
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'bad_json', text: '', flags: [], droppedFlags: 0 };
  }

  const text = String(parsed.text == null ? '' : parsed.text);
  if (!text.trim()) {
    return { ok: false, error: 'empty_text', text: '', flags: [], droppedFlags: 0 };
  }

  const rawFlags = Array.isArray(parsed.flags) ? parsed.flags : [];
  const flags = [];
  let dropped = 0;

  for (const item of rawFlags) {
    if (!item || typeof item !== 'object') {
      dropped += 1;
      continue;
    }
    const quote = cleanString(item.quote, 200);
    // quote 必须能在正文里找到，否则那条标记点了也没处可跳
    if (!quote || !text.includes(quote)) {
      dropped += 1;
      continue;
    }
    const kindRaw = cleanString(item.kind, 20).toLowerCase();
    flags.push({
      quote,
      kind: FLAG_KINDS.includes(kindRaw) ? kindRaw : 'term',
      reason: cleanString(item.reason, 300),
      suggestion: cleanString(item.suggestion, 200),
    });
    if (flags.length >= MAX_FLAGS_PER_CHUNK) break;
  }

  return { ok: true, error: '', text, flags, droppedFlags: dropped };
}

/* ------------------------------- 长度带 ------------------------------- */

export function lengthRatio(sourceChars, outputChars) {
  const source = Number(sourceChars) || 0;
  if (source <= 0) return 1;
  return (Number(outputChars) || 0) / source;
}

/**
 * 三个档：ok / compressed / failed。
 * 这里只做「辅助检查」—— 真正判定还要看数字一致性，长度不是唯一标准。
 */
export function lengthBand(sourceChars, outputChars) {
  const ratio = lengthRatio(sourceChars, outputChars);
  if (ratio >= LENGTH_PASS) return 'ok';
  if (ratio >= LENGTH_FLOOR) return 'compressed';
  return 'failed';
}

/* ---------------------------- 数字与日期 ---------------------------- */

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4,
  五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_SMALL_UNITS = { 十: 10, 百: 100, 千: 1000 };
const CN_BIG_UNITS = { 万: 1e4, 亿: 1e8 };

/** 数字后面跟这些词，才认为是个「数值事实」，而不是「一心一意」里的那个一。 */
const CN_UNIT_WORDS = [
  '小时', '分钟', '公里', '摄氏', '万元', '亿元',
  '万', '亿', '元', '块', '个', '人', '天', '月', '年', '日', '号',
  '次', '条', '份', '倍', '页', '篇', '段', '成', '折', '岁', '米', '斤', '升',
];

/** 金额类单位：只要是钱，多小都算硬事实。 */
const MONEY_WORDS = ['元', '块', '万元', '亿元'];

/** 「第 3」「共 5」这类前缀也算数值语境。 */
const CN_PREFIX_HINTS = ['第', '共', '约', '近', '超', '达', '至少', '最多', '大约', '左右', '合计', '总共'];

function pad2(value) {
  return String(value).padStart(2, '0');
}

function round(value) {
  // 浮点误差会造出 0.30000000000000004 这种键，统一留四位
  return Math.round(Number(value) * 1e4) / 1e4;
}

/**
 * 中文数字 → 数值。读不懂就返回 NaN（宁可不比，也不猜）。
 *
 * 顺带处理口语省略：「一万五」=15000、「三万二」=32000 —— 末尾那个数字落在
 * 上一个「万」的下一位上。不处理的话，模型把「一万五」写成「1.5万」就会误判。
 */
export function cnToNumber(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return NaN;

  const [intPart, decPart] = text.split('点');
  const hasBigUnit = /[十百千万亿]/.test(intPart);
  // 「二〇二六」「一二三」是逐位念的，按位拼和口语序数分不清，不猜
  if (!hasBigUnit && intPart.length > 1) return NaN;

  let total = 0;
  let section = 0;
  let number = 0;
  let lastBig = 0;
  let smallAfterBig = false;

  for (const ch of intPart) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      number = CN_DIGITS[ch];
    } else if (Object.prototype.hasOwnProperty.call(CN_SMALL_UNITS, ch)) {
      section += (number || 1) * CN_SMALL_UNITS[ch];
      number = 0;
      if (lastBig) smallAfterBig = true;
    } else if (Object.prototype.hasOwnProperty.call(CN_BIG_UNITS, ch)) {
      section += number;
      total += section * CN_BIG_UNITS[ch];
      section = 0;
      number = 0;
      lastBig = CN_BIG_UNITS[ch];
      smallAfterBig = false;
    } else {
      return NaN;
    }
  }

  let int = total + section;
  // 「一万五」这种省略说法：末尾的数字落在万/亿的下一位（×1000），不是再加一遍
  int += lastBig && number && !smallAfterBig ? number * (lastBig / 10) : number;

  if (!decPart) return int;
  const digits = decPart.split('').map((ch) => CN_DIGITS[ch]);
  if (digits.some((d) => d === undefined)) return NaN;
  return Number(`${int}.${digits.join('')}`);
}

/**
 * 把「3-5 万」「三到五万」展开成「3万 到 5万」。
 * 不展开的话前半截会被当成 3、后半截是 50000，标准化之后对不上，白白拦一段。
 */
export function expandRanges(text) {
  return String(text || '')
    .replace(
      /(\d+(?:\.\d+)?)\s*[-~～—至到]\s*(\d+(?:\.\d+)?)\s*(万|亿)/g,
      (m, a, b, unit) => `${a}${unit} 到 ${b}${unit}`
    )
    .replace(
      /([零〇一二两三四五六七八九十百千万亿]+)\s*[到至~～—]\s*([零〇一二两三四五六七八九十百千万亿]+)\s*(万|亿)/g,
      (m, a, b, unit) => `${a}${unit} 到 ${b}${unit}`
    );
}

function pushFact(list, key, raw, hard) {
  if (list.some((item) => item.key === key)) return;
  list.push({ key, raw, hard: Boolean(hard) });
}

/**
 * 这段数字是不是「字母数字串」的一部分（V300 / A4 / SKU123 / 300V）。
 *
 * 判据只看紧邻的一个字符：前后任何一侧是拉丁字母，就当标识符。
 * 宽一点是有意的 —— 宁可漏掉一个「V300 里的 300」，也不要因为型号写法被改写
 * 就把整段判死：金额和数量几乎不会紧贴字母写，而型号、编号几乎一定这么写。
 */
function touchesLatin(text, at, length) {
  const before = at > 0 ? text.charAt(at - 1) : '';
  const after = at + length < text.length ? text.charAt(at + length) : '';
  return /[A-Za-z]/.test(before) || /[A-Za-z]/.test(after);
}

/**
 * 抽取「数值事实」。
 *
 * 只认两种：带单位的数字、日期。单位不参与比较（8万 与 8万元 都折算成 80000），
 * 这样格式转换不误伤，而「8万」变成「5万」一定拦得住。
 */
export function numericFacts(input) {
  const text = expandRanges(input);
  const facts = [];

  // ① 完整日期（年-月-日），三种写法统一成 date:YYYY-MM-DD
  let rest = text.replace(
    /(\d{4})\s*[年./\-]\s*(\d{1,2})\s*[月./\-]\s*(\d{1,2})\s*[日号]?/g,
    (match, y, mo, d) => {
      pushFact(facts, `date:${y}-${pad2(Number(mo))}-${pad2(Number(d))}`, match, true);
      return ' '.repeat(match.length);
    }
  );

  // ② 只有月日（12月6日）单独一种键，免得被后面的数字规则拆成 12 和 6
  rest = rest.replace(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/g, (match, mo, d) => {
    pushFact(facts, `date:MD-${pad2(Number(mo))}-${pad2(Number(d))}`, match, true);
    return ' '.repeat(match.length);
  });

  // ③ 百分之五十 = 50% = 0.5，统一成 pct
  rest = rest.replace(
    /百分之\s*([\d.]+|[零〇一二两三四五六七八九十百千]+(?:点[零〇一二三四五六七八九]+)?)/g,
    (match, num) => {
      const value = /^[\d.]+$/.test(num) ? Number(num) : cnToNumber(num);
      if (!Number.isNaN(value)) pushFact(facts, `pct:${round(value / 100)}`, match, true);
      return ' '.repeat(match.length);
    }
  );

  // ④ 阿拉伯数字（含千分位与小数），带万/亿/百分号就折算
  rest = rest.replace(
    /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(万|亿)?\s*(%|％)?/g,
    (match, int, frac, big, pct, offset) => {
      // 紧贴拉丁字母的数字是标识符，不是数值：V300、A4、SKU123、300V、iPhone15。
      // 这类东西模型写成 V3.0 也还是同一个型号，若当成金额硬拦，整段会永远退不回来
      // （真实事故：一段 666 字的稿子因为「有 V300」被判 number_changed，重试 4 次全废）。
      if (touchesLatin(rest, offset, match.length)) return match;
      const base = Number(String(int).replace(/,/g, '') + (frac ? `.${frac}` : ''));
      if (Number.isNaN(base)) return match;
      let value = base;
      if (big) value *= CN_BIG_UNITS[big];
      if (pct) value /= 100;
      pushFact(facts, `${pct ? 'pct' : 'num'}:${round(value)}`, match, value >= HARD_VALUE_THRESHOLD || Boolean(pct));
      return ' '.repeat(match.length);
    }
  );

  // ⑤ 中文数字：必须跟单位，或前有「第/共/约」之类，否则当口语（一心一意、一下子）
  const cnPattern = /[零〇一二两三四五六七八九十百千万亿]+(?:点[零〇一二三四五六七八九]+)?/g;
  let match;
  while ((match = cnPattern.exec(rest)) !== null) {
    const tail = rest.slice(match.index + match[0].length, match.index + match[0].length + 4);
    const head = rest.slice(Math.max(0, match.index - 2), match.index);
    const unit = CN_UNIT_WORDS.find((word) => tail.startsWith(word)) || '';
    const hasHint = CN_PREFIX_HINTS.some((word) => head.endsWith(word));
    // 带「十百千万亿」的本身就像数字（一万五、三千），即使后面没跟单位也记；
    // 只是记成软事实 —— 「千万不要」这种副词也长这样，硬拦会误伤。
    const looksNumeric = /[十百千万亿]/.test(match[0]);
    if (!unit && !hasHint && !looksNumeric) continue;

    const value = cnToNumber(match[0]);
    if (Number.isNaN(value)) continue;
    const money = MONEY_WORDS.includes(unit);
    const hard = unit ? money || value >= HARD_VALUE_THRESHOLD : false;
    pushFact(facts, `num:${round(value)}`, match[0], hard);
  }

  return facts;
}

/**
 * 标准化比对。按「集合」比而不是按次数比：
 * 同一句里重复念了两次的金额，模型合并成一次不算错；
 * 但原文出现过的数值、输出里少了一个，就是实质内容被动了。
 *
 * ok 只看硬事实；软事实的差异放在 soft 里，由调用方记成「待复核」。
 */
export function compareNumericFacts(sourceText, outputText) {
  const source = numericFacts(sourceText);
  const output = numericFacts(outputText);

  const outputKeys = new Set(output.map((item) => item.key));
  const sourceKeys = new Set(source.map((item) => item.key));

  const missing = source.filter((item) => !outputKeys.has(item.key));
  const extra = output.filter((item) => !sourceKeys.has(item.key));

  const hardMissing = missing.filter((item) => item.hard);
  const hardExtra = extra.filter((item) => item.hard);
  const soft = [...missing.filter((item) => !item.hard), ...extra.filter((item) => !item.hard)];

  return {
    ok: hardMissing.length === 0 && hardExtra.length === 0,
    missing,
    extra,
    hardMissing,
    hardExtra,
    soft,
  };
}

/* --------------------------- 标记定位 --------------------------- */

/**
 * 给每条待确认事项标出「能不能唯一定位」。
 *
 * 同一片段在正文里出现多次时，点击标记不知道滚到哪一句，所以只标可定位的；
 * 定位不了的照样进列表，只是不往正文上画线。这条是需求点名要求的。
 */
export function locateFlags(text, flags) {
  const source = String(text || '');
  return (flags || []).map((flag) => {
    const quote = String(flag.quote || '');
    let count = 0;
    let at = quote ? source.indexOf(quote) : -1;
    while (at >= 0) {
      count += 1;
      at = source.indexOf(quote, at + quote.length);
    }
    return { ...flag, occurrences: count, locatable: count === 1 };
  });
}

/** review 列存的是 JSON 数组，坏数据不该让详情页 500。 */
export function parseReview(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/* ------------------------------ 总结的输出 ------------------------------ */

/** 每个字段最多留多少条 —— 纪要一旦开始堆砌，就不再是纪要了。 */
const SUMMARY_LIMITS = {
  points: 20,
  decisions: 15,
  actions: 20,
  numbers: 20,
  risks: 15,
  quotes: 10,
};

function summaryList(value, max) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => cleanString(item, 300))
    .filter(Boolean)
    .slice(0, max);
}

/**
 * 解析总结那一条回复。
 *
 * 与优化不同的是：这里**没有正文可比对**，所以「漏了什么」查不出来，只能查
 * 「多了什么」（数字凭空出现）。因此解析只做结构校验，判定交给调用方的数字比对。
 */
export function parseSummaryOutput(raw) {
  const body = stripFence(raw);
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    const sliced = firstJsonObject(body);
    if (sliced) {
      try {
        parsed = JSON.parse(sliced);
      } catch {
        parsed = null;
      }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'bad_json', data: null };
  }

  const title = cleanString(parsed.title, 60);
  const tldr = cleanString(parsed.tldr, 1200);
  // tldr 是纪要的骨架：没有它，剩下的 bullet 只是碎片，不如让人重跑一次
  if (!tldr) return { ok: false, error: 'empty_tldr', data: null };

  const actions = (Array.isArray(parsed.actions) ? parsed.actions : [])
    .map((item) => ({
      what: cleanString(item && item.what, 300),
      who: cleanString(item && item.who, 60),
      when: cleanString(item && item.when, 60),
    }))
    .filter((item) => item.what)
    .slice(0, SUMMARY_LIMITS.actions);

  const numbers = (Array.isArray(parsed.numbers) ? parsed.numbers : [])
    .map((item) => ({
      value: cleanString(item && item.value, 60),
      context: cleanString(item && item.context, 300),
    }))
    .filter((item) => item.value)
    .slice(0, SUMMARY_LIMITS.numbers);

  return {
    ok: true,
    error: '',
    data: {
      title,
      tldr,
      points: summaryList(parsed.points, SUMMARY_LIMITS.points),
      decisions: summaryList(parsed.decisions, SUMMARY_LIMITS.decisions),
      actions,
      numbers,
      risks: summaryList(parsed.risks, SUMMARY_LIMITS.risks),
      quotes: summaryList(parsed.quotes, SUMMARY_LIMITS.quotes),
    },
  };
}

/**
 * 把结构化纪要拼成 Markdown。
 *
 * 为什么服务端拼而不是前端拼：复制的 Markdown 要能直接贴进飞书/邮件，
 * 它是这份总结的「正文」，得跟着总结一起存下来 —— 不然前端改一次排版，
 * 历史总结的导出内容就跟着变了。
 */
export function buildSummaryMarkdown(data) {
  const section = (data && typeof data === 'object') ? data : {};
  const blocks = [];
  const title = cleanString(section.title, 60);
  const tldr = cleanString(section.tldr, 1200);
  if (title) blocks.push(`# ${title}`);
  if (tldr) blocks.push(tldr);

  const list = (heading, items) => {
    if (!Array.isArray(items) || !items.length) return;
    blocks.push([`## ${heading}`, ...items.map((item) => `- ${item}`)].join('\n'));
  };

  list('关键信息', section.points);
  list('已定的事', section.decisions);

  if (Array.isArray(section.actions) && section.actions.length) {
    const rows = section.actions.map((item) => {
      const who = cleanString(item && item.who, 60) || '未指定';
      const when = cleanString(item && item.when, 60) || '未指定';
      return `- ${cleanString(item && item.what, 300)}（${who} · ${when}）`;
    });
    blocks.push(['## 待办', ...rows].join('\n'));
  }

  if (Array.isArray(section.numbers) && section.numbers.length) {
    const rows = section.numbers.map((item) => {
      const value = cleanString(item && item.value, 60);
      const context = cleanString(item && item.context, 300);
      return context ? `- ${value} —— ${context}` : `- ${value}`;
    });
    blocks.push(['## 关键数字', ...rows].join('\n'));
  }

  list('风险与待确认', section.risks);

  if (Array.isArray(section.quotes) && section.quotes.length) {
    blocks.push(['## 原话', ...section.quotes.map((item) => `> ${item}`)].join('\n'));
  }

  return blocks.join('\n\n');
}
