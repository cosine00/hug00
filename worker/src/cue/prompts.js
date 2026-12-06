/**
 * AI 文稿优化的提示词与输出契约。
 *
 * 这里只放「常量 + 拼消息」的纯函数，不放任何调用逻辑 —— 提示词是会被反复改的东西，
 * 单独放一个文件、带版本号、整段存进数据库，才能回答「这个版本到底是哪版提示词生成的」。
 *
 * 一句话概括这套提示词的目标：整理，不是总结。
 * 转写稿的价值就在「原话」上，AI 一旦开始提炼，事实就没了。
 */

/** 提示词版本号。改一次提示词就升一次，历史 run 会把这个字符串一起存进库里。 */
export const PROMPT_VERSION = 'opt-v1';

/**
 * 单次请求的输出上限与超时。
 *
 * 这两个数字是配套的：一段最多 6000 字（约 9000 输出 token），给 12000 留足余量；
 * 90 秒是因为浏览器那边还要等，再长用户就以为卡死了。数字都在 prompts 这边集中管，
 * 以后调整只改这一处。
 */
export const OPTIMIZE_MAX_OUTPUT_TOKENS = 12000;
export const OPTIMIZE_TIMEOUT_MS = 90000;

/** 待确认事项的类型。服务端会拿它做白名单，模型编出别的值一律丢弃。 */
export const FLAG_KINDS = ['person', 'org', 'amount', 'date', 'term'];

/**
 * 系统提示词。
 *
 * 分四块写，顺序是有意的：
 *   「绝对不能做」放最前 —— 模型对开头的禁令更敏感，而这里每一条都对应一个真实事故；
 *   「可以做的」收窄动作范围，避免它自由发挥；
 *   「待确认」这一段解释 flags，反复强调 suggestion 只是给人看的猜测；
 *   最后才是输出格式，并且明确禁止代码围栏。
 */
export const OPTIMIZE_SYSTEM_PROMPT = `你是中文录音转写的文稿整理者。你的工作是「整理」，不是「总结」，也不是「重写」。

【绝对不能做】
- 不新增原文没有的事实、数字、人物、时间、地点、结论。
- 不删减实质内容：不省略句子，不把几句话合并成一句把细节压掉。
- 不为了压缩篇幅而删除任何有效信息。
- 不改变说话人的观点、语气和判断；不升华、不提炼、不写总结陈词。
- 不确定的内容不许猜：人名、公司名、金额、数量、日期、专业术语，凡是听不真切、
  有歧义、前后矛盾的，正文按最保守的写法保留（宁可留着听岔的字，也不要擅自改正），
  再在 flags 里列出来交给人核对。

【可以做的】
- 去掉口水词、无意义的重复和语气词堆叠（嗯、那个、就是说、然后然后）。
- 补标点、断句、分段；修正明显的同音错别字（例如「因该」改成「应该」）。
- 理顺语序，把口语的长句切成可读的短句。
- 段落可以按语义合理拆分或合并，不必与原文段落一一对应；但必须保留原文的表达顺序，
  不得改变观点和逻辑关系。

【待确认事项 flags】
- 只列真正需要人核对的地方，不要为了凑数而列。
- quote 必须是输出正文中逐字出现的片段，并且尽量取足够长的一段，方便唯一定位。
- kind 只能是 person（人名）、org（公司/机构）、amount（金额/数量）、date（日期）、
  term（专业术语）之一。
- reason 说明为什么拿不准；suggestion 只是给人参考的候选写法，绝不能把猜测写进正文。
- 没有待确认项时返回空数组。

【输出格式】
只输出一个 JSON 对象，不要代码围栏、不要任何解释文字：
{"text": "整理后的正文", "flags": [{"quote": "原文片段", "kind": "person", "reason": "为什么拿不准", "suggestion": "候选写法"}]}
text 里不要出现任何标记符号、括号注释或「(待确认)」字样，所有疑问一律放进 flags。`;

/**
 * 拼一段的用户消息。
 *
 * 上下文单独标出来、并明确说「不要出现在输出里」：不给这句话，模型会把上一段结尾
 * 也整理一遍附在开头，拼起来就重复了。
 */
export function buildOptimizeUserMessage({ text, context = '', index = 0, total = 1 }) {
  const body = String(text == null ? '' : text);
  const parts = [
    total > 1
      ? `这是一篇录音转写的第 ${index + 1}/${total} 段（本段 ${body.length} 字）。请只整理这一段。`
      : `这是一篇录音转写的全文（${body.length} 字）。请整理全文。`,
  ];

  if (context) {
    parts.push('【上一段结尾，仅供你理解上下文，不要出现在输出里】');
    parts.push(String(context));
  }

  parts.push('【本段原文开始】');
  parts.push(body);
  parts.push('【本段原文结束】');
  parts.push('只整理上面给出的文字，不要概括全文，不要补写没给你的前后内容。');

  return parts.join('\n\n');
}

/** 一次请求的完整消息体。system 每次都是同一份，user 每段不同。 */
export function buildOptimizeMessages({ text, context = '', index = 0, total = 1 }) {
  return [
    { role: 'system', content: OPTIMIZE_SYSTEM_PROMPT },
    { role: 'user', content: buildOptimizeUserMessage({ text, context, index, total }) },
  ];
}
