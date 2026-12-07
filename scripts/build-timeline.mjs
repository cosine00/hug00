/**
 * 把「哔哔 / 运动 / 足迹 / 阅读 / 观影 / 红心」压成一份 JSON，供首页那条时间线用。
 *
 * 为什么不在 Hugo 模板里现算
 * ────────────────────────
 * memos.json 有 1200 多条、activities.json 700 多条，模板里 parse 一遍太慢，
 * 而且「把 Markdown 正文压成 90 字摘要」「把 polyline 画成小轨迹 SVG」这种活
 * 写在 Go template 里既难读也难改。
 *
 * 取数逻辑全在 scripts/lib/timeline-sources.mjs：一条不截，只按 2023-01-01 收口。
 * 这里只负责编排、落盘，以及打一张「每类多少条、最早到哪一天」的核对表。
 *
 * 博客文章不在这里处理：它们的 URL 由 Hugo 的 permalink 规则决定
 * （/posts/:slug/），只有 .RelPermalink 是权威的，所以交给模板拼。
 *
 * 「发生」是独立类目（博友 RSS），单独产出 assets/timeline-rss.json：
 * 它不进全类型时间序、不进首屏、不参与折叠与兜底，只在自己的分类分片里出现。
 *
 * 产出：assets/timeline.json + assets/timeline-rss.json（进 Hugo 资源管线，不乱丢文件）
 * 用法：node scripts/build-timeline.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, feeds, CUTOFF } from './lib/timeline-sources.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const KIND_LABEL = { memo: '哔哔', move: '运动', place: '足迹', book: '阅读', movie: '观影', music: '红心' };

const out = collect(ROOT);

const file = path.join(ROOT, 'assets/timeline.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1), 'utf8');

/* 「发生」是独立类目：不进全类型时间序、不参与首屏和兜底，只发一份自己的
   分类分片（timeline/k/rss/<n>.json）。所以它单独成一份资源，
   首页那边由 timeline-rail.html 读进来渲染分片，不混进 timeline.json。 */
const rss = feeds(ROOT);
const rssFile = path.join(ROOT, 'assets/timeline-rss.json');
fs.writeFileSync(rssFile, JSON.stringify(rss, null, 1), 'utf8');

const day = (ts) => new Date((ts + 8 * 3600) * 1000).toISOString().slice(0, 10);
const stat = {};
for (const x of out) {
  const s = stat[x.kind] || (stat[x.kind] = { n: 0, min: Infinity, max: 0, cover: 0 });
  s.n += 1;
  s.min = Math.min(s.min, x.ts);
  s.max = Math.max(s.max, x.ts);
  if (x.cover) s.cover += 1;
}

console.log(`起点 ${day(CUTOFF)}（含），不设每类条数上限`);
for (const k of ['memo', 'move', 'place', 'book', 'movie', 'music']) {
  const s = stat[k] || { n: 0, min: 0, max: 0, cover: 0 };
  console.log(
    `  ${KIND_LABEL[k]} ${String(s.n).padStart(5)} 条  ${s.n ? `${day(s.min)} ~ ${day(s.max)}` : '—'}` +
      `${s.cover ? `  带封面 ${s.cover}` : ''}`,
  );
}
console.log(`合计 ${out.length} 条（不含博客文章）`);
console.log(`最新 8 条：`);
out.slice(0, 8).forEach((x) => console.log(`  ${x.iso}  [${KIND_LABEL[x.kind]}] ${x.title} — ${x.meta}`));
console.log(`已写入 ${path.relative(ROOT, file)}`);
if (rss.length) {
  console.log(
    `发生（博友 RSS）${String(rss.length).padStart(5)} 条  ${day(rss[rss.length - 1].ts)} ~ ${day(rss[0].ts)}` +
      `，已写入 ${path.relative(ROOT, rssFile)}`,
  );
} else {
  console.log('发生（博友 RSS）暂时没有可用记录，时间线里这一类会显示「暂无动态」');
}
