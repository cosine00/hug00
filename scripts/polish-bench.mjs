/**
 * 提示词调优台：本地直接打 DeepSeek，不经过 Worker、不经过 beta。
 *
 * 为什么要有这个脚本
 * ──────────────────
 * 改一句提示词就部署一次、再上 beta 手点一遍，成本不在钱，在来回。
 * 这里把「跑一次」变成一条命令，并且同时给出四个指标，让「这版到底比上版好」
 * 变成可比较的数字而不是感觉。
 *
 * 用法
 * ────
 *   node scripts/polish-bench.mjs <文稿文件> [次数]
 *   node scripts/polish-bench.mjs draft.txt 3
 *   node scripts/polish-bench.mjs draft.txt 3 --mode tighten
 *
 * 密钥来源（按顺序）：环境变量 DEEPSEEK_API_KEY → 仓库根目录 .dev.vars
 * 密钥值不会打印，也不要写进这个文件。
 *
 * 指标口径
 * ────────
 *   照搬率：把成稿按标点切成 4 字以上的小句，看多少字能在原稿里找到一模一样的连续串。
 *           口述稿「只切段不编辑」时这个值会到 70% 以上；正常整理在 15%~30%。
 *   最长一致：成稿里与原稿完全一致的最长片段。专名和数字会自然顶高它，所以这是个参考值。
 *   标记残留：其一/然后/反正/当然不仅仅于此 这类口头编号，出现即失败。
 *   数字漂移：原稿的数字（含 10~20 这类）在成稿里必须一个不少、一个不多。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENDPOINT = 'https://api.deepseek.com/chat/completions';
// 谷时价（USD/token），仅用于估个数；峰时翻倍
const PRICES = {
  'deepseek-flash': [0.15 / 1e6, 0.6 / 1e6],
  'deepseek-v4-pro': [0.66 / 1e6, 1.98 / 1e6],
};

const MARKERS = ['这是其一', '其一', '其二', '首先', '其次', '然后', '后来', '反正', '当然不仅仅于此', '或者说', '就是说'];

function readKey() {
  if (process.env.DEEPSEEK_API_KEY && process.env.DEEPSEEK_API_KEY.trim()) {
    return process.env.DEEPSEEK_API_KEY.trim();
  }
  const file = path.join(ROOT, '.dev.vars');
  if (!fs.existsSync(file)) return '';
  const hit = fs.readFileSync(file, 'utf8').match(/DEEPSEEK_API_KEY\s*=\s*"?([^"\n]*)"?/);
  return hit ? hit[1].trim() : '';
}

const norm = (s) => s.replace(/[「」『』\s]/g, '');

function metrics(src, out, raw) {
  const S = norm(src);
  const O = norm(out);
  const clauses = O.split(/[，。；：！？、,…]/).filter((c) => c.length >= 4);
  let copiedChars = 0;
  let totalChars = 0;
  let copiedClauses = 0;
  for (const c of clauses) {
    totalChars += c.length;
    if (S.includes(c)) {
      copiedChars += c.length;
      copiedClauses += 1;
    }
  }
  let longest = 0;
  for (let i = 0; i < O.length; i += 1) {
    for (let j = i + longest + 1; j <= O.length; j += 1) {
      if (S.includes(O.slice(i, j))) longest = j - i;
      else break;
    }
  }
  const nums = (t) => new Set((t.match(/[0-9]+/g) || []));
  const srcNums = nums(S);
  const outNums = nums(O);
  return {
    chars: O.length,
    deltaPct: (O.length / S.length - 1) * 100,
    paras: raw.split(/\n+/).filter(Boolean).length,
    copyPct: totalChars ? (copiedChars / totalChars) * 100 : 0,
    copiedClauses,
    clauses: clauses.length,
    longest,
    markers: MARKERS.filter((m) => O.includes(m)),
    numMissing: [...srcNums].filter((n) => !outNums.has(n)),
    numExtra: [...outNums].filter((n) => !srcNums.has(n)),
  };
}

async function callOnce({ key, model, messages, temperature, maxTokens }) {
  const started = Date.now();
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: false,
      thinking: { type: 'disabled' },
    }),
  });
  // 耗时必须在读完响应体之后再记：fetch 在收到响应头时就 resolve 了，
  // 之前记出来的是「首字节时间」，会把 7 秒的生成显示成 0.1 秒。
  const payload = await res.json().catch(() => null);
  const ms = Date.now() - started;
  if (!res.ok) {
    const detail = (payload && payload.error && payload.error.message) || '';
    throw new Error(`HTTP ${res.status} ${detail.slice(0, 160)}`);
  }
  const choice = payload.choices && payload.choices[0];
  const text = (choice && choice.message && choice.message.content) || '';
  const usage = payload.usage || {};
  return {
    text,
    finish: choice && choice.finish_reason,
    ms,
    tin: usage.prompt_tokens || 0,
    tout: usage.completion_tokens || 0,
  };
}

const args = process.argv.slice(2);
if (!args.length) {
  console.error('用法: node scripts/polish-bench.mjs <文稿文件> [次数] [--mode freestyle|tighten|proofread]');
  process.exit(1);
}
const inputFile = args[0];
const runs = Math.max(1, Math.min(Number(args[1]) || 1, 8));
const modeFlag = args.indexOf('--mode');
const mode = modeFlag > -1 ? args[modeFlag + 1] : 'freestyle';

const key = readKey();
if (!key) {
  console.error('没有密钥：先在 .dev.vars 里填 DEEPSEEK_API_KEY，或设环境变量');
  process.exit(2);
}

const src = fs.readFileSync(inputFile, 'utf8').trim();
const { buildMessages, MODES } = await import(path.join(ROOT, 'worker/src/ai.js'));
const preset = MODES[mode] || MODES.freestyle;
// 跟线上同一个上限：FreeStyle 不压缩，12000 字输入改完仍可能一万字，抬到 16000 才不会被截断
const maxTokens = 16000;
// 与线上同一条规则：模式指定的模型优先，env 兜底。--model 只是临时覆盖，用于对比实验。
const modelFlag = args.indexOf('--model');
const model = modelFlag > -1 ? args[modelFlag + 1] : preset.model || process.env.DEEPSEEK_MODEL || 'deepseek-flash';

const outDir = path.join(ROOT, '.bench');
fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const tag = model.includes('pro') ? 'pro' : 'flash';

console.log(`原文 ${norm(src).length} 字 · mode=${mode} · model=${model} · ${runs} 次\n`);
const rows = [];
for (let i = 1; i <= runs; i += 1) {
  const messages = buildMessages({ text: src, mode, scope: 'document' });
  const r = await callOnce({ key, model, messages, temperature: preset.temperature, maxTokens });
  const file = path.join(outDir, `${stamp}-${mode}-${tag}-${i}.md`);
  fs.writeFileSync(file, r.text, 'utf8');
  const m = metrics(src, r.text, r.text);
  rows.push(m);
  const [pin, pout] = PRICES[model] || PRICES['deepseek-flash'];
  const cost = r.tin * pin + r.tout * pout;
  console.log(
    `#${i} ${String(m.chars).padStart(4)} 字 (${m.deltaPct > 0 ? '+' : ''}${m.deltaPct.toFixed(0)}%)` +
      ` · 照搬 ${m.copyPct.toFixed(1)}% (${m.copiedClauses}/${m.clauses} 句)` +
      ` · 最长 ${m.longest} 字` +
      ` · 标记 ${m.markers.length ? m.markers.join('/') : '无'}` +
      ` · 数字 ${m.numMissing.length || m.numExtra.length ? `丢${m.numMissing} 多${m.numExtra}` : '零漂移'}` +
      ` · ${(r.ms / 1000).toFixed(1)}s · in ${r.tin}/out ${r.tout} · $${cost.toFixed(4)}` +
      (r.finish === 'length' ? ' · ⚠ 截断' : '')
  );
  if (m.deltaPct > 0) console.log(`     ⚠ 字数比原稿多，说明只是加了连接词`);
  fs.writeFileSync(file.replace(/\.md$/, '.json'), JSON.stringify({ metrics: m, finish: r.finish, tin: r.tin, tout: r.tout }, null, 2));
}

if (rows.length > 1) {
  const stat = (k) => {
    const v = rows.map((r) => r[k]);
    const mean = v.reduce((a, b) => a + b, 0) / v.length;
    const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length);
    return `${mean.toFixed(1)} ±${sd.toFixed(1)} [${Math.min(...v).toFixed(1)}~${Math.max(...v).toFixed(1)}]`;
  };
  console.log('\n跨次离散：');
  console.log('  照搬率 ', stat('copyPct'));
  console.log('  字数   ', stat('chars'));
  console.log('  最长一致', stat('longest'));
}

console.log(`\n成稿都在 ${outDir}/（.md 可直接看，同名 .json 是这轮的指标）`);
