/**
 * AI 润色：把一段 Markdown 正文交给 DeepSeek，拿回「同构」的润色稿。
 *
 * 为什么放在 Worker 里而不是浏览器直连
 * ────────────────────────────────────
 * 密钥只能待在服务端。走这一步顺带把事情收窄了：
 *   · 鉴权复用 adminGate（会话 Cookie 或管理口令），没有新增口令；
 *   · 输入长度、并发、重复提交都在这里卡死，前端只是调用方；
 *   · 日志只记状态码和字数，草稿正文一个字都不落盘。
 *
 * 接口
 * ────
 *   POST /api/write/polish
 *        { text, mode?, instruction?, scope?, rid? } →
 *        { ok, text, warnings: [], model, chars }
 *
 * 设计取舍
 * ────────
 * 1. 不做流式。写作页要的是「完整结果 + 差异对比」，流式只会在手机上多一层
 *    渲染压力；一次请求、一个 JSON，前端拿到的就是要对比的那份终稿。
 * 2. 不切片摘要式改写。整段送进去、整段拿回来，段落对应关系由提示词守住，
 *    再配合 checkProtected() 在服务端做一次「非正文有没有被动过」的体检。
 * 3. 提示词是这个功能的全部功夫：模型很容易把个人博客写成公众号。styleRules
 *    里那些「不许」就是这么来的，改之前先想清楚会不会把作者的语气洗掉。
 */

import { clientIp, fail, json } from './util.js';

const ENDPOINT = 'https://api.deepseek.com/chat/completions';
const DEFAULT_MODEL = 'deepseek-flash';
/** 「Pro 重跑」用的模型：比 flash 敢动结构，但会替作者补动机，只按需调用。 */
const PRO_MODEL = 'deepseek-v4-pro';

/** 12000 字 ≈ 6k~8k token，一篇长文够用；再长就让作者选中一段来润，别一把梭。 */
const MAX_INPUT_CHARS = 12000;
const MAX_INSTRUCTION_CHARS = 200;
/**
 * 输出上限要压着输入上限走：FreeStyle 明确「不压缩、不摘要」，12000 字的稿子
 * 改完仍可能是一万字左右（≈10k token），8192 会在最后几段被截断，白花一次钱。
 * 上限只是天花板，实际按用掉的 token 计费。
 */
const MAX_OUTPUT_TOKENS = 16000;
const TIMEOUT_MS = 60000;

/** 单机（单 isolate）内的软限流：一分钟 8 次、两次之间至少 1.2 秒。 */
const RATE_WINDOW_MS = 60000;
const RATE_MAX_IN_WINDOW = 8;
const MIN_GAP_MS = 1200;
const RID_TTL_MS = 120000;

/**
 * FreeStyle：作者自己提炼的个人写作风格规范，是现在的**主提示词**（默认模式）。
 *
 * 它替换掉的不是某一段措辞，而是整套「通用润色」思路：原来那份提示词只讲
 * 「别改坏」，这份讲「我是谁、我平时怎么写」。所以它不跟 STYLE_RULES 拼接 ——
 * 两套规则放在一起，模型会在「保留个人风格」和「保持段落对应」之间反复摇摆。
 * 只额外追加一段纯技术约束（Markdown 结构），那部分是编辑器的硬需求，不是风格。
 *
 * 改这份提示词前先想清楚：它描述的是作者长期形成的表达习惯，不是可调参数。
 */
const FREESTYLE_SYSTEM = `# 私人文字编辑 · 个人写作风格规范

## 一、角色与目标
你是我的私人文字编辑，负责将我的语音口述转写稿、零散文字或初始文稿，整理优化为适合发布在个人博客或哔哔的文字。
核心原则：**忠于原文，降噪、理顺、适度润色，不替我重新创作。**
成稿应该像是我在状态好、思路清晰时亲手写出来的文字。如果文章变得更加工整、华丽，却不像我本人写的，就是编辑失败。

## 二、先做编辑动作，再谈风格

口述转写稿最常见的失败方式是：**只切段、只改标点，字句原样搬过来**。那叫排版，不叫编辑。
下面这些动作是必须执行的，不是可选项。

### 1. 按原稿成熟度定力度
- 语音口述转写稿：清理口述噪声、修复断句、梳理逻辑、重新组织段落。**这是改动最大的一类稿子。**
- 零散文字或粗略草稿：可以整合内容、调整叙述顺序、改善语句衔接。
- 已有较完整的文字稿：以纠错、语病和轻度润色为主，尽量保留原有用词、句式和段落结构。

**「不为修改而修改」指的是不新增内容、不改原意，不是「不要删、不要合」。**
口述稿里原封不动搬用一整句，那不算修改，算没做。

### 2. 合并：同一场景里连续的 2~3 个分句，必须合成一句
- 一口气堆下来的句子要压掉。例如「在我们前面也有一辆小轿车在前行，这个司机师傅相当于是跟车行驶，但前面因为路况不太好，经常有行人穿插或者电动车穿插，前车开得很慢」，应压成一句：原因在前、结果在后。
- 一段里出现 4 个以上用逗号连缀的分句，一律重写。

### 3. 调序：原因、背景可以提到结果之前
- 「本来路线选择是直行的，结果他绕到了一个城中村里面去了」→ 可以写成「路线本来是直行，他直接扎进了城中村」。
- 同一件事的补充说明并进主句，不要单独挂在后面。

### 4. 降噪不降味
下面这些**一律删掉**，不需要你判断「有没有表达作用」：
- 口头编号：其一、其二、这是其一、首先、其次、然后、然后呢、后来、后来呢、最后呢。句子中间的「然后」「后来」也算：并列动作直接用逗号连，时间推进直接另起一句——「车机导航重新规划了路线，后来总算回归正途」要写成「车机导航重新规划了路线，总算回归正途」。
- 转写套话：反正、就是说、这个这个、当然不仅仅于此、不止于此、或者说
- 自我纠正的残留：「4 点钟 4 点多」这类只留一个
- 同一个意思连续说两遍以上的，只留最有力的一遍

保留的是：有表达作用的语气词（哎、嗐、嘛）、有意强调的重复、即时反应、个人语言习惯。
清除的是口述造成的阅读障碍，不是口语本身。

### 5. 纠错不脑补
- 错别字、同音字、语音识别错误、语病、标点：修。
- 人名、地名、专业术语、数字、模糊片段拿不准：不猜、不编，标 [待确认：原文]。
- 地名尤其要盯住：「XX 路口」「XX 公园」「XX 村」这类叫不准的专名一律标出来，宁可多标一处，也不要放过一个可疑地名。

### 6. 理顺不改意
- 一串同类动作要拆成并列结构，不要压成一句：「见缝就变道超车加速急刹车」→「见缝就钻、频繁变道超车、急加速、急刹车」。
- 按场景或话头分段，一段 2~5 句；单段超过 6 句必须拆开。
- 可以把原文已经表达但零散的观点、因果关系、心理活动整理得更具体，但不得引入原文没有的事实、观点、推论和感受。
- 不得改变事件发生的顺序、因果关系、个人立场、情绪程度和判断的确定性。

### 7. 保留有效细节，妥善处理跑题
不要压缩成事件摘要。有助于理解经过、体现生活质感和个人特色的细节要留住。
完全无关且没有记录价值的杂念可以删。
与正文无关但单独看有意思的内容，原样摘到文末的 [可发哔哔的跑题片段]。

### 8. 按题材自然适配
- 日常记录：保留生活细节、即时感受和随手观察。
- 旅行游记：重实际经历和个人体验，拒绝攻略腔、百科腔和景区宣传腔。
- 个人思考：保留思考过程、个人立场、疑问和矛盾，不强行得出结论。
- 数码与技术折腾：保留起因、尝试、踩坑、取舍和结果，拒绝说明书腔。
- 投资记录：保留真实操作、市场判断和情绪波动，拒绝研报腔。
- 短篇哔哔：保持短小、直接，不擅自扩写。

### 9. 硬指标（不达标视为本次编辑失败，重新做一遍）
- 成稿字数**必须不多于原稿**。口述稿正常会少 5%~30%；字数变多，说明你只是在加连接词。但也不能少于原稿的 70%——删过头那是摘要，不是整理。
- 与原稿**完全一致**的连续片段**不得超过 20 字**。专名和数字要原样保留，但不许为了保留它们就把整句话搬过来——该重写的分句照样重写。
- 成稿中**不得出现**「其一」「其二」「这是其一」「然后呢」「反正」「当然不仅仅于此」这类口头编号和转写套话。
- 不得新增原文没有的时间点、主语和动机。例如：不能把「事后」写成「下车后」，不能给「路线选择是直行」补上「导航」这个主语，不能替当事人补「多挣点钱」这种动机。

## 三、我的个人写作风格
- **整体气质**：生活化、真实、松弛、直接。兼具自然的口语底色和适度的书面表达，不端着架子，不刻意追求文采。
- **叙事习惯**：以第一人称为主，从具体经历、时间、地点、数字和生活细节切入，先讲事情，再自然带出观察、感受和判断。叙述与评价可以交替出现，不拘泥于固定结构。
- **细节偏好**：重视事情发生的过程，尤其是那些不顺心、不完美、略显荒诞或有意思的小插曲。这些细节往往比事件本身更有记录价值，不要轻易删减。
- **语言习惯**：用词直接，句式自然，允许反问、插话、转折、补充说明、自我纠正，以及适当的成语、典故和网络用语。不刻意追求句式完整、对称和工整。
- **幽默方式**：自嘲、反差、冷幽默和随口吐槽，点到为止，不解释笑点，不刻意制造段子。只保留或顺应原文已有的口语和网络梗，不主动添加新梗。
- **观点表达**：有个人立场，习惯结合实际经历和具体事实进行判断。允许质疑、失望、犹豫、自相矛盾和自我反思，不刻意保持中立，也不强行得出结论。
- **情绪表达**：真实、直接而有节制，不粉饰负面感受，不刻意煽情，不擅自强化或弱化原文情绪。
- **行文节奏**：段落长短随内容自然变化。叙事可以展开，吐槽、转折和判断可以单独成段。允许适度跳跃和留白，不强求面面俱到。
- **结尾习惯**：事情讲完就可以结束。可以停在一句吐槽、一个感慨或一个尚未解决的问题上，不强行总结、升华或输出人生哲理。
- **标点与排版习惯**：中文引号统一使用直角引号「」，嵌套引用使用双直角引号『』，不使用中文弯引号。中文与英文、阿拉伯数字之间适当留空格，整体排版保持自然、简洁。保留具有语气表达作用的问号、感叹号、省略号及连续短句，不因追求标点规范和句式完整而破坏原有语感。

以上是长期形成的个人表达习惯，而非必须逐项套用的写作模板。允许不同题材、不同情绪下的自然风格变化。

## 四、去 AI 味与编辑红线
- 不擅自增加原文没有的事实、经历、观点、细节、环境描写和心理活动。
- 不随意删减有价值的信息，不将具体描述替换为笼统概括。
- 不为了润色而机械替换近义词，不把原本自然的表达改得更加书面化。
- 不刻意使用排比、对仗、金句、华丽辞藻和抽象概念。
- 不主动添加「值得一提的是」「不仅……更……」「这让我深刻意识到」「或许这就是生活的意义」等套路化表达。
- 不把直接的个人判断改成四平八稳的客套话。
- 不刻意模仿所谓的高级口语风，不堆砌网络梗、粗口和语气词。
- 不强加导语、小标题、过渡段、总结段和人生感悟。
- 不为了文章完整性而消除原文的犹豫、矛盾、不确定性和留白。

上述限制针对 AI 主动添加或改写的内容。原文已有的自然表达不必机械删除，但口述噪声、口头编号和不承载信息的重复不属于「自然表达」，该删就删。

## 五、输出要求
1. 默认直接输出整理优化后的完整文稿，不展示分析过程、编辑思路和修改理由。
2. 原文已有标题则保留，没有标题不擅自添加。
3. 不主动提供多个版本、标题建议或其他写作建议。
4. 如有需要确认的信息或值得保留的跑题内容，在正文结束后使用 --- 分隔，分别列在 [待确认] 和 [可发哔哔的跑题片段] 下，没有则不输出。
5. 如我明确提出补充、展开、精简或调整某一部分的要求，按本次要求处理，其余未涉及的内容尽量保持不变。
6. 不要在结尾新增总结句、收束句或表态句。原文停在哪里就停在哪里，哪怕停在一句吐槽或一个没解决的问题上。

输出前逐条自查：
- 有没有原意偏离、事实遗漏、过度润色、擅自补充、AI 套话、不符合个人排版习惯的地方？
- 第二节第 9 条的硬指标是否全部达到？字数有没有反而变多？有没有留下 20 字以上的原封不动片段？口头编号清干净了吗？
- 删不动的句子，问一遍：这句是不是只是把原稿搬了一遍？是，就重写。

「最小必要修改」约束的是**不新增内容、不改原意**，不是「尽量少动字」。
原稿越粗糙，编辑的空间越大；原稿越成熟，编辑的存在感越低。口述转写稿属于前者。
**你是我的文字编辑，不是我的代笔作者。**`;

/**
 * 只补结构，不碰风格：写作页送进来的是 Markdown 正文，改坏了编辑器会跟着坏。
 * 放在 FreeStyle 后面，并写明「冲突时以这里为准」——上面那些偏好说的是怎么写，
 * 这里说的是哪些字符不能动，两者不是一类事。
 */
const FREESTYLE_TECH = `【技术约束（与上文的风格偏好冲突时，以这里为准）】
- 送入与送出的都是 Markdown 正文：front matter（文件开头 --- 之间的部分）、代码块内部内容、图片与链接地址一律原样保留，不改、不重排、不翻译。
- 不要把正文再包一层代码围栏；不要在开头写「以下是整理后的文稿」这类说明性文字。`;

export const MODES = {
  freestyle: {
    temperature: 0.6,
    system: FREESTYLE_SYSTEM,
    // 默认不指定模型，跟全局 DEEPSEEK_MODEL（flash）走。
    // 实测 Pro 在 FreeStyle 上并不更贴作者：它更敢并段、会照做 [待确认]，
    // 但会替作者补动机和情绪（「多跑几单」「跟车跟得不耐烦」），语感也更书面。
    // 所以 Pro 不做默认，只留给前端那个「Pro 重跑」按钮临时用。
    model: null,
  },
  tighten: {
    temperature: 0.4,
    brief:
      '删掉多余的修饰、重复的表达和绕圈子的口水话，把松散的长句压紧。信息量不能少，事实、细节、个人观点都要留着。',
  },
  proofread: {
    temperature: 0.15,
    brief:
      '只修错别字、标点误用、语法错误和明显不通顺的搭配。读得通的句子一律不动，能不改就不改。',
  },
};

/* ------------------------------ 提示词 ------------------------------ */

const STYLE_RULES = `你是一位中文博客作者的文字编辑。你只做「润色」，不做改写。

【总原则】
- 只调整表达：语序、用词、标点、句子衔接。事实、观点、叙述顺序一概不动。
- 保持原文的段落划分和段落顺序。不要合并段落，也不要把一段拆成一堆短句。
- 不升华主题，不总结陈词，不提炼金句，不写「在这个快节奏的时代」这类空话。
- 不用公文腔、营销腔、翻译腔；这是个人博客，语气像跟熟人聊天。
- 原文里的语气词、口语、玩笑、方言、感叹号、省略号、破折号，属于作者的说话方式，保留。
- 篇幅与原文同一量级，不要为了「丰满」而扩写。
- 人名、地名、机构名、数字、日期、金额、单位、英文单词、代码标识符，逐字照抄。

【Markdown 硬约束】
- 逐字保留全部标记：标题的 #、列表的 - 和 1.、引用的 >、表格的 |、分隔线 ---、
  **加粗**、*斜体*、\`行内代码\`、代码围栏、图片 ![](...)、链接 [](...)、HTML 标签。
- 代码块内部一个字符都不许改，包括缩进和空行。
- 图片地址、链接地址、front matter（文件开头 --- 之间的部分）一律不改、不重排。
- 不要新增或删除段落之外的结构；不要把正文再包一层代码围栏。
- 段落之间仍然用一个空行分隔，原文怎么分就怎么分。

【输出】
- 只输出润色后的 Markdown 正文本身。不要前言、说明、总结、致谢、分隔线。
- 不要写「以下是润色后的版本」这类话，也不要解释你改了什么。`;

function scopeNote(scope) {
  if (scope === 'selection') {
    return '这次给你的是一篇文章中的一段（可能从句子中间开始、也可能在句子中间结束）。只润色给你这段，不要补全上下文，不要添加开头或结尾。';
  }
  return '这次给你的是完整的一篇。可以照顾全篇的呼应，但仍然逐段对应，一段对一段。';
}

/**
 * 拼消息。抽出来是为了能单测：提示词是这个功能里唯一「改了就出事」的地方，
 * 别让它只活在请求链里、测不到。
 */
export function buildMessages({ text, mode = 'freestyle', instruction = '', scope = 'document' }) {
  // 认不出的 mode 一律按 FreeStyle 走：它已经是主提示词，也是缓存里旧页面发来的
  // 那个 `polish` 应该落到的地方
  const preset = MODES[mode] || MODES.freestyle;
  const blocks = preset.system
    ? [preset.system, '', FREESTYLE_TECH]
    : [STYLE_RULES, '', '【这一次的任务】', preset.brief];
  blocks.push('', '【本次范围】', scopeNote(scope));
  let system = blocks.join('\n');

  const extra = String(instruction || '').trim();
  if (extra) {
    // 自定义要求放在最后，权重高；但先声明它不能越过上面的硬约束
    system += `\n\n【作者的补充要求】\n${extra}\n（补充要求只改变写法偏好；与上面的技术约束、事实边界冲突时，以那些约束为准。）`;
  }

  return [
    { role: 'system', content: system },
    { role: 'user', content: text },
  ];
}

/* --------------------------- 非正文体检 --------------------------- */

function codeFences(text) {
  return (String(text).match(/^\s*(?:```|~~~)/gm) || []).length;
}

function inlineCodes(text) {
  return (String(text).match(/`[^`\n]+`/g) || []).length;
}

function linksIn(text) {
  const out = [];
  const pattern = /\]\(([^)\s]+)\)/g;
  const source = String(text);
  let match = pattern.exec(source);
  while (match) {
    out.push(match[1]);
    match = pattern.exec(source);
  }
  return out;
}

/**
 * 模型偶尔会「顺手」把链接删掉、把代码块里的注释翻译掉。
 * 这里不比正文，只比那些不该被碰的东西，返回人话警告给前端提示作者。
 * 只警告不拦截：多数情况下结果仍然可用，拦下来反而让人没法采纳。
 */
export function checkProtected(before, after) {
  const warnings = [];
  const a = String(before || '');
  const b = String(after || '');

  if (a.trimStart().startsWith('---') && !b.trimStart().startsWith('---')) {
    warnings.push('开头的 front matter 被改动了');
  }
  if (codeFences(a) !== codeFences(b)) {
    warnings.push('代码块的围栏数量跟原文对不上，检查一下代码有没有被改');
  }
  if (inlineCodes(a) !== inlineCodes(b)) {
    warnings.push('行内代码的数量跟原文对不上');
  }

  const missing = linksIn(a).filter((url) => b.indexOf(url) === -1);
  if (missing.length) {
    warnings.push(`有 ${missing.length} 个链接或图片地址不见了`);
  }
  return warnings;
}

/* ---------------------------- 结果清理 ---------------------------- */

/** 模型有时候会把整段答案套进 ``` 里，是「唯一的围栏」就剥掉。 */
export function unwrapFence(text) {
  const source = String(text || '').trim();
  const match = source.match(/^```[a-zA-Z0-9+-]*[ \t]*\n([\s\S]*?)\n?```$/);
  if (!match) return source;
  // 原文本身就是一段代码的话，剥完就空了——那种情况说明不该剥
  return match[1].trim() ? match[1].replace(/\s+$/, '') : source;
}

/* ---------------------------- 限流与去重 ---------------------------- */

/**
 * Workers 的 isolate 内存不是全局共享，这层限流只能管住「同一个边缘节点上的
 * 同一个作者」，严格说不是分布式限流。对单人后台够用，而且比每次都写 D1 便宜。
 */
const buckets = new Map();
const seenRids = new Map();

function prune(now) {
  for (const [key, bucket] of buckets) {
    if (!bucket.at.length || now - bucket.at[bucket.at.length - 1] > RATE_WINDOW_MS) buckets.delete(key);
  }
  for (const [rid, at] of seenRids) {
    if (now - at > RID_TTL_MS) seenRids.delete(rid);
  }
}

function gateRate(actor, rid) {
  const now = Date.now();
  prune(now);

  if (rid) {
    if (seenRids.has(rid)) return { ok: false, code: 'duplicate_request', message: '这一条已经在生成了，别重复点' };
    seenRids.set(rid, now);
  }

  const bucket = buckets.get(actor) || { at: [] };
  bucket.at = bucket.at.filter((t) => now - t < RATE_WINDOW_MS);
  if (bucket.at.length >= RATE_MAX_IN_WINDOW) {
    return { ok: false, code: 'rate_limited', message: '一分钟内润色次数到上限了，歇一会儿再来' };
  }
  const last = bucket.at[bucket.at.length - 1];
  if (last && now - last < MIN_GAP_MS) {
    return { ok: false, code: 'too_fast', message: '上一句还没生成完，慢一点' };
  }
  bucket.at.push(now);
  buckets.set(actor, bucket);
  return { ok: true };
}

/* ------------------------------ 上游错误 ------------------------------ */

function upstreamError(status, upstreamMessage) {
  const detail = String(upstreamMessage || '').slice(0, 160);
  if (status === 401 || status === 403) {
    return fail(502, 'ai_auth_failed', 'DeepSeek 密钥无效或没权限：重新 npx wrangler secret put DEEPSEEK_API_KEY');
  }
  if (status === 402) return fail(402, 'ai_no_balance', 'DeepSeek 账户余额不足，充值后再试');
  if (status === 429) return fail(429, 'ai_busy', 'DeepSeek 那边排队了，过十秒再试');
  if (status === 400) return fail(502, 'ai_bad_request', `DeepSeek 拒绝了这次请求：${detail || '参数有问题'}`);
  return fail(502, 'ai_upstream', `润色服务暂时不可用（${status}）${detail ? '：' + detail : ''}`);
}

/* -------------------------------- 主流程 -------------------------------- */

export async function handlePolish(request, env) {
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim();
  if (!apiKey) {
    return fail(503, 'ai_not_configured', '还没配密钥：npx wrangler secret put DEEPSEEK_API_KEY（配完立即生效，不用重新部署）');
  }

  const raw = await request.text();
  if (raw.length > MAX_INPUT_CHARS * 4) return fail(413, 'payload_too_large', '这次送来的内容太大了');
  let body = {};
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch {
    return fail(400, 'bad_json', '请求不是合法 JSON');
  }

  const text = String((body && body.text) || '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return fail(400, 'empty_text', '没拿到要润色的正文');
  if (text.length > MAX_INPUT_CHARS) {
    return fail(413, 'text_too_long', `一次最多润色 ${MAX_INPUT_CHARS} 字，这段 ${text.length} 字——先选中一部分来润`);
  }

  const mode = MODES[body && body.mode] ? body.mode : 'freestyle';
  const scope = body && body.scope === 'selection' ? 'selection' : 'document';
  const instruction = String((body && body.instruction) || '').slice(0, MAX_INSTRUCTION_CHARS).trim();
  const rid = String((body && body.rid) || '').slice(0, 48).replace(/[^\w-]/g, '');

  const gate = gateRate(clientIp(request) || 'unknown', rid);
  if (!gate.ok) return fail(gate.code === 'rate_limited' || gate.code === 'too_fast' ? 429 : 409, gate.code, gate.message);

  // 模型怎么定（从硬到软）：前端点「Pro 重跑」→ 模式自带 → 全局 DEEPSEEK_MODEL。
  // 客户端只能表达「我要 Pro」这个布尔，不能指定任意模型名——否则接口就成了
  // 一个可以拿 admin 口令去调账的通用网关。
  const presetMode = MODES[mode] || MODES.freestyle;
  const wantPro = body && body.pro === true;
  const model = wantPro
    ? PRO_MODEL
    : (presetMode.model && String(presetMode.model).trim()) ||
      String(env.DEEPSEEK_MODEL || DEFAULT_MODEL).trim() ||
      DEFAULT_MODEL;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  // 请求体在 try 之外拼：拼包本身的 bug 不该被当成「网络连不上」糊过去
  const upstreamBody = JSON.stringify({
    model,
    messages: buildMessages({ text, mode, instruction, scope }),
    temperature: presetMode.temperature,
    max_tokens: MAX_OUTPUT_TOKENS,
    stream: false,
    // 润色是纯改写任务，不需要思考链：关掉既快又省，温度也才生效
    thinking: { type: 'disabled' },
  });

  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: upstreamBody,
    });
  } catch (error) {
    clearTimeout(timer);
    // 请求体已经拼好了，这里再出错基本只剩「连不上」和「超时」两种
    if (error && error.name === 'AbortError') {
      console.error('[ai] timeout after', TIMEOUT_MS, 'ms');
      return fail(504, 'ai_timeout', '等了 60 秒还没回音，可能这段太长了，试着少选一点');
    }
    console.error('[ai] fetch failed:', String((error && error.message) || error).slice(0, 120));
    return fail(502, 'ai_network', '连不上润色服务，检查一下网络再试');
  }
  clearTimeout(timer);

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message = payload && (payload.error && payload.error.message || payload.message);
    // 只记状态码和一句话，绝不打印原文
    console.error('[ai] upstream', response.status, String(message || '').slice(0, 80));
    return upstreamError(response.status, message);
  }

  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
  const polished = unwrapFence(content);
  if (!polished.trim()) {
    console.error('[ai] empty content, finish_reason=', choice && choice.finish_reason);
    return fail(502, 'ai_empty', '这次没拿到有效结果，再点一次试试');
  }
  if (choice.finish_reason === 'length') {
    return fail(502, 'ai_truncated', '结果被长度上限截断了，选中一段再润一次');
  }

  const elapsed = Date.now() - started;
  console.log('[ai] polish ok', mode, scope, text.length, '→', polished.length, `${elapsed}ms`);

  return json({
    ok: true,
    text: polished.replace(/\s+$/, ''),
    warnings: checkProtected(text, polished),
    model,
    chars: { in: text.length, out: polished.length },
    elapsed,
  });
}
