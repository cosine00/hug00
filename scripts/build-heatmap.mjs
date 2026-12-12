#!/usr/bin/env node
/**
 * 生成首页热力图数据。
 *
 * 数据源（与时间线完全同源，口径一致）：
 *   assets/timeline.json   哔哔 / 运动 / 足迹 / 阅读 / 观影 / 红心
 *   content/posts/*.md     文章：读 front matter 的 date / slug / title / tags
 *
 * 「发生」（博友 RSS）不参与热力图：既不计入任何计数，也不生成条目明细。
 *
 * 产出：
 *   assets/heatmap.json        按天索引的条数（内联进首页，几 KB）
 *   static/heatmap-days.json   按天的条目明细（悬停卡片用，首次悬停才 fetch）
 *
 * 窗口：从「构建当天」往前推 56 周（起点对齐周一），终点再加 6 天余量。
 * 首页固定 52×7 = 364 格、最后一格是访问当天，所以数据覆盖 364 天以上即可。
 *
 * 日期口径：timeline.json 里的 iso 是 UTC（由 toISOString 产出），而时间线那边
 * 显示、归档都按东八区（label / day 里手动 +8）。这里以前图省事直接切 iso 字符串，
 * 结果 0~8 点发的哔哔会被算进前一天、时刻也早 8 小时（早上 7:30 发的那条在热力图上
 * 成了昨晚 23:30）。所以统一先换算到东八区再切日期和时分。
 * 换算用固定偏移 +08:00，不碰构建机时区：Vercel / Actions 都是 UTC，用本地时区
 * 函数反而会在北京时间 0~8 点这段把「今天」算成昨天，窗口尾巴整体错一格。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { postURL } from './lib/hugo-path.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const KINDS = ['post', 'move', 'place', 'book', 'movie', 'memo', 'music'];
const NAMES = {
  post: '文章', move: '运动', place: '足迹', book: '阅读',
  movie: '观影', memo: '哔哔', music: '红心',
};

const DAY = 86400000;

/* ------------------------------ 日期小工具 ------------------------------ */

function toUtc(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

function fromUtc(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

/* 东八区固定偏移。站内所有「哪一天」的判断都以北京时间为准（时间线的
   label / day 也是这么算的），所以这里不读系统时区。 */
const TZ_OFFSET = 8 * 3600 * 1000;

/** UTC 的 ISO8601（"2026-12-11T23:30:11"）→ 东八区的 { date, time }。
 *  解析失败返回 null，交给调用方跳过，别写进空日期把索引搞乱。 */
function localParts(isoStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(isoStr || ''));
  if (!m) return null;
  const d = new Date(
    Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0)) + TZ_OFFSET
  );
  const p = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`,
    time: `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`,
  };
}

/* --------------------------------- 窗口 --------------------------------- */

/* 「今天」按北京时间取：构建机是 UTC 时，用 getFullYear()/getDate() 会在
   北京时间 0~8 点这段拿到前一天，窗口整体前移一格。 */
const todayStr = localParts(new Date().toISOString()).date;
const todayMs = toUtc(todayStr);
const dow = (new Date(todayMs).getUTCDay() + 6) % 7; // 0 = 周一 … 6 = 周日

const startMs = todayMs - dow * DAY - 56 * 7 * DAY;
const endMs = todayMs + 6 * DAY;
const days = Math.round((endMs - startMs) / DAY) + 1;
const startDate = fromUtc(startMs);
const endDate = fromUtc(endMs);

function indexOf(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return -1;
  const i = Math.round((toUtc(dateStr) - startMs) / DAY);
  return i >= 0 && i < days ? i : -1;
}

/* --------------------------------- 采集 --------------------------------- */

const series = {};
for (const kind of KINDS) series[kind] = new Array(days).fill(0);

const dayMap = new Map(); // "YYYY-MM-DD" → [entry, ...]

/** 压成一行、去掉多余空白；超长截断 */
function clip(text, max) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * 运动轨迹压成最省的一版：坐标取整、点太密就隔点抽稀。
 * 卡片宽度只有 272px、轨迹是 `preserveAspectRatio="none"` 拉伸铺底纹，
 * 整数坐标足够（原数据一位小数），体积能砍掉近一半。
 */
function slimTrack(track) {
  if (!track || !track.d || !track.s || !track.e) return null;
  const nums = String(track.d).match(/-?\d+(?:\.\d+)?/g) || [];
  if (nums.length < 4) return null;

  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push([+nums[i], +nums[i + 1]]);

  const keep = pts.length > 60 ? pts.filter((_, i) => i % 2 === 0 || i === pts.length - 1) : pts;
  const d = keep.map((p, i) => (i ? 'L' : 'M') + Math.round(p[0]) + ' ' + Math.round(p[1])).join('');

  return {
    d,
    s: [Math.round(track.s[0]), Math.round(track.s[1])],
    e: [Math.round(track.e[0]), Math.round(track.e[1])],
  };
}

function push(kind, dateStr, fields) {
  const i = indexOf(dateStr);
  if (i < 0) return;
  series[kind][i] += 1;

  const e = { k: kind };
  if (fields.t) e.t = fields.t;
  if (fields.n) e.n = fields.n;
  if (fields.u) e.u = fields.u;
  if (fields.x) e.x = fields.x;
  if (fields.m) e.m = fields.m;
  if (fields.c) e.c = fields.c;
  if (fields.p) e.p = fields.p;
  if (fields.tr) e.tr = fields.tr;
  if (fields.w) e.w = fields.w;

  let list = dayMap.get(dateStr);
  if (!list) dayMap.set(dateStr, (list = []));
  list.push(e);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
  } catch (err) {
    console.warn(`[heatmap] 跳过 ${file}：${err.message}`);
    return null;
  }
}

// 1) 时间线六类（不含「发生」）
//    iso 是 UTC，先落到东八区再取日期/时刻（见文件头「日期口径」）。
const timeline = readJson('assets/timeline.json') || [];
for (const item of timeline) {
  if (!KINDS.includes(item.kind)) continue;
  const at = localParts(item.iso);
  if (!at) continue;
  const isMemo = item.kind === 'memo';
  const meta = clip(item.meta || '', 40);

  push(item.kind, at.date, {
    t: at.time,
    n: clip(item.title || item.text || '', 60),
    u: item.url,
    // 哔哔弹窗要显示整段，其余给摘要即可
    x: clip(isMemo ? item.full || item.text || '' : item.text || '', isMemo ? 200 : 120),
    // 音乐、观影的 meta 常和标题重复，重复就不必再占一行
    m: meta && meta !== clip(item.title || '', 60) ? meta : '',
    c: item.cover ? String(item.cover).replace(/^http:/, 'https:') : '',
    p: item.pics,
    // 运动：轨迹底纹 + 当日体能状态，与时间线浮窗同款
    tr: item.kind === 'move' ? slimTrack(item.track) : null,
    w: item.kind === 'move' ? clip(item.wellness || '', 60) : '',
  });
}

// 2) 文章：直接读 front matter，不依赖 Hugo 构建产物
//    URL 必须走 lib/hugo-path.mjs，不能拿 slug 原样拼：slug 里的大写 / 空格 /
//    符号都会被 Hugo 改写，手拼出来的是线上不存在的地址（Vercel 大小写敏感 → 404）。
const postsDir = path.join(ROOT, 'content/posts');
const unquote = (s) => String(s || '').trim().replace(/^["']|["']$/g, '');

for (const name of fs.readdirSync(postsDir)) {
  if (!name.endsWith('.md') || name.startsWith('_')) continue;
  const raw = fs.readFileSync(path.join(postsDir, name), 'utf8');
  const cut = raw.indexOf('\n---', 3);
  const head = cut < 0 ? raw.slice(0, 2000) : raw.slice(0, cut + 4);
  if (/^draft:\s*["']?true/m.test(head)) continue;

  const dateM = head.match(/^date:\s*["']?(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}))?/m);
  if (!dateM) continue;

  const slug = unquote((head.match(/^slug:\s*(.+)$/m) || [])[1]);
  const title = unquote((head.match(/^title:\s*(.+)$/m) || [])[1]);

  // tags 是 YAML 列表，取成「·」分隔的一行
  const tags = [];
  const tagBlock = head.match(/^tags:\s*\n((?:[ \t]*-[ \t]*.+\n)+)/m);
  if (tagBlock) {
    for (const line of tagBlock[1].split('\n')) {
      const t = unquote(line.replace(/^[ \t]*-[ \t]*/, ''));
      if (t) tags.push(t);
    }
  }

  // 正文首段当摘要：去掉代码块、图片、标题、链接语法
  const body = raw.slice(cut < 0 ? 0 : cut + 4)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+.*$/gm, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');

  push('post', dateM[1], {
    t: dateM[2] || '',
    n: clip(title, 60),
    u: postURL(name, slug),
    x: clip(body, 120),
    m: tags.slice(0, 3).join(' · '),
  });
}

/* -------------------------------- 汇总 -------------------------------- */

const all = new Array(days).fill(0);
for (const kind of KINDS) {
  for (let i = 0; i < days; i += 1) all[i] += series[kind][i];
}
series.all = all;

/** 取非零值的分位数，避免某天爆发把整条色阶压扁 */
function levelsOf(arr) {
  const nz = arr.filter((n) => n > 0).sort((a, b) => a - b);
  if (!nz.length) return [1, 2, 3, 4];
  const at = (q) => nz[Math.min(nz.length - 1, Math.floor((nz.length - 1) * q))];
  const l = [at(0.5), at(0.75), at(0.9), at(0.97)];
  for (let i = 1; i < l.length; i += 1) if (l[i] <= l[i - 1]) l[i] = l[i - 1] + 1;
  return l;
}

const levels = {};
const max = {};
for (const kind of Object.keys(series)) {
  levels[kind] = levelsOf(series[kind]);
  max[kind] = series[kind].reduce((a, b) => (b > a ? b : a), 0);
}

const countsTarget = path.join(ROOT, 'assets/heatmap.json');
fs.writeFileSync(
  countsTarget,
  JSON.stringify({ start: startDate, end: endDate, days, max, levels, kinds: series }),
  'utf8'
);

/* ---------------------------- 每天条目明细 ---------------------------- */

const byDay = {};
for (const date of [...dayMap.keys()].sort()) {
  const list = dayMap.get(date);
  list.sort((a, b) => ((a.t || '') < (b.t || '') ? -1 : (a.t || '') > (b.t || '') ? 1 : 0));
  byDay[date] = list;
}

const itemsTarget = path.join(ROOT, 'static/heatmap-days.json');
fs.writeFileSync(itemsTarget, JSON.stringify(byDay), 'utf8');

/* -------------------------------- 报告 -------------------------------- */

const sum = (arr) => arr.reduce((a, b) => a + b, 0);
const active = (arr) => arr.filter((n) => n > 0).length;
const kb = (file) => (fs.statSync(file).size / 1024).toFixed(1);

console.log(`Heatmap: ${startDate} → ${endDate}，${days} 天`);
console.log(
  '  ' +
    ['all', ...KINDS]
      .map((k) => `${k} ${sum(series[k])}条/${active(series[k])}天(峰值${max[k]})`)
      .join('  ')
);
console.log(`  ${path.relative(ROOT, countsTarget)} · ${kb(countsTarget)}KB`);
console.log(
  `  ${path.relative(ROOT, itemsTarget)} · ${kb(itemsTarget)}KB · ` +
    `${Object.keys(byDay).length} 天有动态（七类，不含发生）`
);
