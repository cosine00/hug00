/**
 * 时间线的数据核对：collect() 出来的每一类，必须和原始数据源数出来的一致。
 *
 * 为什么要这么较真
 * ────────────────
 * 上一版的坑是「每类只取最近 40 条」，外面看起来一切正常，只是越滚越空。
 * 只数最终 JSON 的条数是发现不了的——得拿原始文件按同一口径再数一遍：
 * 起点 2023-01-01、只算公开记录、去重后还剩多少。
 *
 * 这里刻意不复用 lib 里的取数函数（除了 CSV 解析器本身，它太容易被换掉），
 * 用一套独立的读法重新数，两边对上才算数。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, feeds, day, CUTOFF, parseCSV, dedupeKey } from '../scripts/lib/timeline-sources.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

const items = collect(ROOT);
const byKind = (k) => items.filter((x) => x.kind === k);

/** 北京时间字符串（2023-06-01 08:00:00）比较用：字典序就是时间序，不必解析。 */
const CUT_STR = '2023-01-01 00:00:00';

/* ------------------------------ 起点与排序 ------------------------------ */

test('全部动态都在 2023-01-01 之后，且确实覆盖到 2023 年初', () => {
  const bad = items.filter((x) => !(x.ts >= CUTOFF));
  assert.equal(bad.length, 0, `有 ${bad.length} 条早于起点`);
  const earliest = Math.min(...items.map((x) => x.ts));
  // 不是「只要有一条在 2023 年」就行：要能贴到年头，否则说明历史还是被截断了
  assert.ok(earliest < CUTOFF + 8 * 86400, `最早一条是 ${new Date(earliest * 1000).toISOString()}，没到 2023 年初`);
});

test('严格按时间倒序', () => {
  for (let i = 1; i < items.length; i++) {
    assert.ok(items[i - 1].ts >= items[i].ts, `第 ${i} 条时间比前一条新`);
  }
});

test('同一类型的重复记录被合并，不同类型的同地址不会被误删', () => {
  const seen = new Set();
  for (const x of items) {
    const k = `${x.kind}|${x.ts}|${x.url}|${x.title}`;
    assert.ok(!seen.has(k), `重复：${k}`);
    seen.add(k);
  }
  // 足迹的地址全是 /footprints/：同一天去两个地方，必须留两条。
  // （曾经按 kind+ts+url 去重，把同日的第二、三条吃掉了，少 4 条。）
  const places = byKind('place');
  const byDay = new Map();
  for (const p of places) {
    const day = new Date((p.ts + 8 * 3600) * 1000).toISOString().slice(0, 10);
    byDay.set(day, (byDay.get(day) || 0) + 1);
  }
  assert.ok([...byDay.values()].some((n) => n > 1), '样本里应当存在「同一天两个足迹」的情况，否则这条检查没意义');
});

/* ------------------------------ 逐类核对 ------------------------------ */

test('哔哔：条数与 static/memos.json 中 2023 年起的公开条目一致', () => {
  const raw = read('static/memos.json').filter((m) => Number(m.createdTs) >= CUTOFF);
  assert.equal(byKind('memo').length, raw.length);
  assert.ok(raw.length > 1000, '哔哔是最高频的一类，不该只有几十条');
});

test('运动：按 run_id 去重后与两份来源的并集一致', () => {
  const all = [...read('assets/activities.json'), ...read('assets/act.json')];
  const seen = new Map();
  for (const a of all) {
    if (!a || a.run_id == null) continue;
    const local = String(a.start_date_local || '');
    const ts = Math.floor(new Date(`${local.length === 16 ? local + ':00' : local.slice(0, 19).replace(' ', 'T')}+08:00`).getTime() / 1000) || 0;
    if (ts >= CUTOFF) seen.set(String(a.run_id), ts);
  }
  assert.equal(byKind('move').length, seen.size);
});

test('足迹：只在有日期时入列，条数与原始 locations 一致', () => {
  const locs = read('assets/footprints.json').locations;
  const valid = locs.filter((p) => {
    const d = String(p.date || '').slice(0, 10);
    if (!d) return false;
    return Math.floor(new Date(`${d}T12:00:00+08:00`).getTime() / 1000) >= CUTOFF;
  });
  assert.equal(byKind('place').length, valid.length);
});

test('足迹封面：有图的取第一张，没图的不留空键', () => {
  const locs = read('assets/footprints.json').locations;
  const byTitle = new Map(locs.map((p) => [String(p.name), p]));
  let withCover = 0;
  for (const p of byKind('place')) {
    const src = byTitle.get(String(p.title));
    const first = [src && src.cover, src && src.image, ...((src && src.photos) || [])]
      .map((s) => String(s || '').trim())
      .find((s) => /^https?:\/\//.test(s));
    if (first) {
      assert.equal(p.cover, first, `${p.title} 的封面不是第一张图`);
      withCover += 1;
    } else {
      assert.ok(!('cover' in p), `${p.title} 没有图却写了 cover`);
    }
  }
  assert.ok(withCover > 20, `只有 ${withCover} 条带封面，图应该更多`);
});

test('阅读 / 观影：与豆瓣 CSV 的 2023 年起条目数一致', () => {
  const cases = [
    ['assets/data/douban/book.csv', 'book'],
    ['assets/data/douban/movie.csv', 'movie'],
  ];
  for (const [file, kind] of cases) {
    const text = fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, '');
    /* 独立数法：直接数文件里的 star_time 时间戳，再拿字符串比大小。
       不走 CSV 解析器，也就不受解析器本身的对齐问题影响。 */
    const stamps = text.match(/\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\b/g) || [];
    const rows = parseCSV(text).slice(1).filter((r) => r.length > 5 && r[0] && r[11]);
    assert.equal(stamps.length, rows.length, `${file} 一行一个 star_time，数量对不上说明解析错位`);
    const want = stamps.filter((s) => s >= CUT_STR).length;
    assert.equal(byKind(kind).length, want, `${kind} 条数与 CSV 里 2023 年起的条目数不一致`);
  }
});

test('红心：与 assets/music.json 中 2023 年起的条目一致', () => {
  const raw = read('assets/music.json').filter((m) => Number(m.ts) >= CUTOFF);
  assert.equal(byKind('music').length, raw.length);
});

test('七类都在，且没有第八种混进来', () => {
  const kinds = new Set(items.map((x) => x.kind));
  assert.deepEqual([...kinds].sort(), ['book', 'memo', 'move', 'movie', 'music', 'place']);
  // 博客文章由 Hugo 侧补进来，不在这个文件里
  assert.ok(!kinds.has('post'));
});

/* ------------------------------ 字段完整性 ------------------------------ */

test('每条都能点、都有日期标签', () => {
  for (const x of items) {
    assert.ok(x.ts > 0, 'ts 缺失');
    assert.ok(/^\d{2}\.\d{2}( \d{2}:\d{2})?$/.test(x.label), `label 形状不对：${x.label}`);
    assert.ok(String(x.title || '').length > 0, `标题为空：${x.iso}`);
    assert.ok(/^https?:\/\/|^\//.test(String(x.url)), `url 不是相对或绝对地址：${x.url}`);
    if (x.cover) assert.ok(/^https?:\/\//.test(x.cover), `封面不是绝对地址：${x.cover}`);
  }
});

/* 浮窗显示的是 .day。它是独立算出来的字段，不是从 label 拼的——
   一旦有人把 +08:00 的换算改坏，凌晨那几条会整体错一天，这里就会炸。 */
test('浮窗日期 .day 是 yyyy/mm/dd[ HH:MM]，且与时间戳的北京时间对得上', () => {
  const p2 = (n) => String(n).padStart(2, '0');
  for (const x of items) {
    assert.match(x.day, /^\d{4}\/\d{2}\/\d{2}( \d{2}:\d{2})?$/, `day 形状不对：${x.day}`);
    const d = new Date((x.ts + 8 * 3600) * 1000);
    const ymd = `${d.getUTCFullYear()}/${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())}`;
    /* 带时分时必须精确到分钟；不带时分时只能是「原始精度就只有日期」的那几类。 */
    const hhmm = `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
    assert.ok(x.day === ymd || x.day === `${ymd} ${hhmm}`,
      `${x.kind} ${x.title} 的日期和 +08:00 对不上：${x.day} vs ${ymd} ${hhmm}`);
  }
  // 跨年边界：最早那几条必须是 2023 年开头，别被时区推到 2022
  const first = items[items.length - 1];
  assert.match(first.day, /^2023\//, `最早的记录落在 ${first.day}，时区处理有问题`);
});

test('运动轨迹只在算得出来时才有，且形状可渲染', () => {
  const withTrack = byKind('move').filter((x) => x.track);
  assert.ok(withTrack.length > 100, '大部分跑步/骑行应当带轨迹');
  for (const m of withTrack) {
    assert.ok(m.track.d.startsWith('M'), 'path 必须以 M 开头');
    assert.equal(m.track.s.length, 2);
    assert.equal(m.track.e.length, 2);
  }
});

/* ---------------------------- 去重键的可靠性 ----------------------------
   足迹的 url 全是 /footprints/，名字也不唯一：同一天同名的两个地方若只用
   kind+ts+url+title 就会被合成一条（真实数据里目前没有，但这条得先顶住）。
   有 uid 的按 uid 判，uid 里带坐标。 */
test('去重键：同一天同名的两个足迹不会互相吃掉', () => {
  const a = places0({ date: '2026-05-01', name: '西湖', coordinates: '120.1,30.2' });
  const b = places0({ date: '2026-05-01', name: '西湖', coordinates: '120.9,30.9' });
  const c = places0({ date: '2026-05-01', name: '西湖', coordinates: '120.1,30.2' });
  assert.notEqual(dedupeKey(a), dedupeKey(b), '坐标不同的两个地方被当成同一条了');
  assert.equal(dedupeKey(a), dedupeKey(c), '同一条记录两次出现应当判重');

  // 不同类型同地址、同时间，绝不能合并
  const memo = { kind: 'memo', ts: a.ts, url: '/footprints/', title: '西湖' };
  assert.notEqual(dedupeKey(a), dedupeKey(memo));
});

/** 造一条足迹记录（不落盘、不依赖真实数据）。 */
function places0(over) {
  return {
    kind: 'place',
    ts: 1777000000,
    url: '/footprints/',
    title: over.name,
    uid: `place|${over.date}|${over.coordinates}|${over.name}`,
  };
}

/* --------------------------- 第四阶段：时间精度 --------------------------- */

test('带时分的类型都显示到分钟，只有足迹只到天（它本来就只有日期）', () => {
  const withTime = { memo: 0, move: 0, book: 0, movie: 0, music: 0 };
  for (const x of items) {
    const has = / \d{2}:\d{2}$/.test(x.day);
    if (x.kind === 'place') {
      assert.ok(!has, `足迹只存了日期，不该补出时分：${x.day}`);
    } else {
      withTime[x.kind] += has ? 1 : 0;
    }
  }
  for (const [k, n] of Object.entries(withTime)) {
    assert.equal(n, byKind(k).length, `${k} 有 ${byKind(k).length - n} 条丢了时分`);
  }
});

test('真实的 00:00 照原样显示，不因为它长得像默认值就被吞掉', () => {
  // 2026-12-07 00:00（北京时间）→ 秒级时间戳
  const ts = Math.floor(new Date('2026-12-07T00:00:00+08:00').getTime() / 1000);
  assert.equal(day(ts), '2026/12/07 00:00');
  assert.equal(day(ts, false), '2026/12/07');
  // 跨日边界仍然是北京时间：UTC 16:30 是次日 00:30
  const late = Math.floor(new Date('2026-12-07T16:30:00Z').getTime() / 1000);
  assert.equal(day(late), '2026/12/08 00:30');
});

/* ------------------------------ 发生（RSS） ------------------------------ */

const rss = feeds(ROOT);
const rssRaw = read('assets/rss.json').article_data;

test('发生：条数与 rss.json 里有效记录一致，按发布时间倒序', () => {
  const ok = rssRaw.filter((a) => /^https?:\/\//i.test(String(a.link || '')) &&
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(String(a.created || '')));
  const uniq = new Set(ok.map((a) => String(a.link).replace(/\/+$/, '')));
  assert.equal(rss.length, uniq.size, `发生 ${rss.length} 条，源文件去重后 ${uniq.size} 条`);
  assert.ok(rss.length > 100, '发生的记录太少，数据链路可能断了');
  for (let i = 1; i < rss.length; i++) assert.ok(rss[i - 1].ts >= rss[i].ts, `发生第 ${i} 条时间比前一条新`);
});

test('发生：created 按 UTC 解析，day 换成北京时间（不是直接切字符串）', () => {
  const a = rss.find((x) => /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(x.iso));
  assert.ok(a, '没有可用的样本');
  /* rss.json 的 created 是抓取脚本 astimezone(utc) 之后 strftime 的裸 UTC，
     所以 iso 与原始字符串必须逐字相同，而 day 是它 +08:00 之后的时刻。 */
  const raw = rssRaw.find((x) => x.link === a.url);
  assert.equal(a.iso.replace('T', ' '), raw.created, 'created 没有被当作 UTC 读进来');
  const d = new Date((a.ts + 8 * 3600) * 1000);
  const p2 = (n) => String(n).padStart(2, '0');
  assert.equal(a.day, `${d.getUTCFullYear()}/${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`);
});

test('发生：文本压成纯文本、只留 http(s) 链接、同一篇只留一条', () => {
  for (const x of rss) {
    assert.ok(/^https?:\/\//.test(x.url), `链接协议不安全：${x.url}`);
    assert.ok(!/<[a-z!/]/i.test(x.title + x.text + x.meta), `外部 HTML 没被剥掉：${x.title}`);
    assert.ok(!/javascript:/i.test(x.url), '出现了 javascript: 链接');
  }
  const keys = rss.map((x) => x.uid);
  assert.equal(new Set(keys).size, keys.length, '发生里有重复记录');
});
