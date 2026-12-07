/**
 * 把「哔哔 / 运动 / 足迹 / 阅读 / 观影」压成一份小 JSON，供首页那条时间线用。
 *
 * 为什么不在 Hugo 模板里现算
 * ────────────────────────
 * memos.json 有 1200 多条、activities.json 700 多条，模板里 parse 一遍太慢，
 * 而且「把 Markdown 正文压成 90 字摘要」「把 polyline 画成小轨迹 SVG」这种活
 * 写在 Go template 里既难读也难改。这里只取每类最近 40 条——首页最多显示 10 条，留 40 足够。
 *
 * 博客文章不在这里处理：它们的 URL 由 Hugo 的 permalink 规则决定
 * （/posts/:slug/），只有 .RelPermalink 是权威的，所以交给模板拼。
 *
 * 产出：assets/timeline.json（进 Hugo 资源管线，不乱丢文件）
 * 用法：node scripts/build-timeline.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PER_KIND = 40;

const read = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

/** 可选数据源：文件不存在就当作「这一类还没接上」，不让构建挂掉。
 *  红心与身体指标是定时抓来的，cookie 过期、接口抽风、Actions 没跑成功时，
 *  最坏的结果应该是这两类暂时消失，而不是整站构建失败。 */
const readOpt = (p, dflt) => {
  try { return read(p); } catch { return dflt; }
};

/** Markdown 压成一行纯文本：图片、链接、标题符号、行内代码全去掉。 */
function plain(md) {
  return String(md || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const clip = (s, n) => (s.length > n ? s.slice(0, n).replace(/[，。、；：]?$/, '') + '…' : s);

/**
 * 把一条哔哔拆成「标题 + 正文」。
 * 浮窗里标题下面紧跟着摘要，如果摘要从第一句开始抄，同一句话会连着出现两遍
 * （第一版就是这样，读起来像手抖）。所以标题吃掉第一句，正文从第二句接着写。
 */
function splitLead(text) {
  const m = text.match(/^(.{6,30}?)[。！？!?]/);
  // 整条只有一句话时，它就是全部内容：标题放宽，别在 24 字上砍断
  if (!m) return { title: clip(text, 44), text: '' };
  const title = m[1];
  const rest = text.slice(m[0].length).trim();
  return { title, text: clip(rest, 110) };
}

/** 图片张数：只报数不给图，浮窗里铺开九张图会把一张 300px 的卡片撑成半屏。 */
function imageCount(md) {
  const md_ = String(md || '').match(/!\[[^\]]*\]\([^)\s]+\)/g) || [];
  const html = String(md || '').match(/<img\b/gi) || [];
  return md_.length + html.length;
}

const KIND_LABEL = { memo: '哔哔', move: '运动', place: '足迹', book: '阅读', movie: '观影', music: '红心' };

/** 秒级时间戳 → ISO8601（模板按字符串排序，统一成同一格式才可比） */
const iso = (sec) => new Date(sec * 1000).toISOString().slice(0, 19);

/** 秒级时间戳 → 「12.06 17:22」。固定 Asia/Shanghai，避免构建机时区把日期挪一天。
 *  只有日期没有时刻的记录（足迹）不要凭空补一个 12:00 上去，只显示月.日。 */
const label = (sec, withTime = true) => {
  const d = new Date((sec + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const md = `${p(d.getUTCMonth() + 1)}.${p(d.getUTCDate())}`;
  return withTime ? `${md} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : md;
};

/* ------------------------------ 哔哔 ------------------------------ */
const memos = read('static/memos.json')
  .map((m) => {
    const ts = Number(m.createdTs) || 0;
    const text = plain(m.content);
    const lead = splitLead(text);
    return {
      kind: 'memo',
      ts,
      iso: ts ? iso(ts) : '',
      label: ts ? label(ts) : '',
      title: lead.title,
      text: lead.text,
      // 浮窗里哔哔不拆「标题 + 摘要」，整条连着读才像哔哔本身的样子
      full: clip(text, 120),
      // 没打标签就留空：浮窗头部已经写了「哔哔」，再重复一遍没意义
      meta: (m.tags || []).join(' · '),
      pics: imageCount(m.content),
      url: `/m/${m.id}`,
    };
  })
  .filter((x) => x.ts)
  .sort((a, b) => b.ts - a.ts)
  .slice(0, PER_KIND);

/* ------------------------------ 运动 ------------------------------ */
const TYPE_CN = {
  Run: '跑步', TrailRun: '越野跑', Treadmill: '跑步机', VirtualRun: '跑步',
  Ride: '骑行', EBikeRide: '骑行', VirtualRide: '骑行',
  Walk: '徒步', Hike: '徒步', Swim: '游泳',
  Stair: '爬楼', StairStepper: '爬楼', RopeSkipping: '跳绳', Workout: '训练', HIIT: '训练',
};

/** "0:42:42" / "1:14:36" / "17:30" 都当成 时:分:秒 逐段累加。 */
function duration(str) {
  const parts = String(str || '').split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return 0;
  return parts.reduce((acc, n) => acc * 60 + n, 0);
}
const hhmmss = (sec) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.round(sec % 60);
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
};

/* --- 轨迹：Google polyline 解码 → 投影 → 抽稀 → SVG path ---
   悦动页用的是 Mapbox + 一张静态缩略 SVG（38px）。首页浮窗要的是能看清形状的
   小地图，所以这里直接算 300×92 的 path，页面里不用加载任何地图库。 */
function decodePolyline(str) {
  const out = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    let b, shift = 0, res = 0;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lat += res & 1 ? ~(res >> 1) : res >> 1;
    shift = 0; res = 0;
    do { b = str.charCodeAt(i++) - 63; res |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
    lng += res & 1 ? ~(res >> 1) : res >> 1;
    out.push([lng / 1e5, lat / 1e5]);
  }
  return out;
}

/** 点到线段的垂距（像素空间），只为了抽稀。 */
function perp(p, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len = Math.hypot(dx, dy) || 1e-9;
  return Math.abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / len;
}

/** Douglas–Peucker：一条 2000 点的跑步轨迹抽到 60 点左右，形状不变。 */
function simplify(points, eps) {
  if (points.length < 3) return points;
  const a = points[0], b = points[points.length - 1];
  let idx = -1, max = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = perp(points[i], a, b);
    if (d > max) { max = d; idx = i; }
  }
  if (max <= eps || idx < 0) return [a, b];
  const left = simplify(points.slice(0, idx + 1), eps);
  const right = simplify(points.slice(idx), eps);
  return left.slice(0, -1).concat(right);
}

const TRACK_W = 300, TRACK_H = 92, TRACK_PAD = 9;

function trackPath(polyline) {
  const raw = decodePolyline(String(polyline || ''));
  if (raw.length < 2) return null;
  // 经度在深圳纬度上会被拉宽约 1.1 倍，先按平均值校正，轨迹才不会变形
  const lat0 = raw.reduce((s, p) => s + p[1], 0) / raw.length;
  const k = Math.cos((lat0 * Math.PI) / 180);
  const pts = raw.map(([lng, lat]) => [lng * k, -lat]);

  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const spanX = maxX - minX, spanY = maxY - minY;
  if (spanX + spanY <= 0) return null; // 原地不动的记录（跳绳、HIIT）没有轨迹可画

  const scale = Math.min(
    (TRACK_W - TRACK_PAD * 2) / (spanX || 1),
    (TRACK_H - TRACK_PAD * 2) / (spanY || 1),
  );
  const offX = (TRACK_W - spanX * scale) / 2;
  const offY = (TRACK_H - spanY * scale) / 2;
  const px = pts.map(([x, y]) => [
    +((x - minX) * scale + offX).toFixed(1),
    +((y - minY) * scale + offY).toFixed(1),
  ]);

  const thin = simplify(px, 0.9);
  if (thin.length < 2) return null;
  const r = (n) => Math.round(n * 10) / 10;
  const a = thin[0], b = thin[thin.length - 1];
  return {
    d: `M${r(a[0])} ${r(a[1])}` + thin.slice(1).map(([x, y]) => `L${r(x)} ${r(y)}`).join(''),
    // 来回一条直线跑出來的轨迹在宽卡片里就是一根竖线，加上首尾点才看得出方向和范围
    s: [r(a[0]), r(a[1])],
    e: [r(b[0]), r(b[1])],
  };
}

/* ------------------------- 身体指标（wellness） -------------------------
   来自 intervals.icu 的 /wellness，一天一条：ctl 是 42 天加权平均出来的「体能」，
   atl 是 7 天的「疲劳」，hrv / restingHR 是当天的测量值。

   它不进时间线做节点——那是一天一条的曲线，摆成节点只会把事件淹掉。
   这里只把它按日期索引起来，挂到同一天的运动记录上，做成浮窗里的注脚。 */
const wellness = readOpt('assets/wellness.json', {});

function wellnessLine(date) {
  const w = wellness[date];
  if (!w) return '';
  const bits = [];
  if (w.ctl != null) bits.push(`体能 ${Math.round(w.ctl)}`);
  if (w.atl != null) bits.push(`疲劳 ${Math.round(w.atl)}`);
  if (w.hrv != null) bits.push(`HRV ${Math.round(w.hrv)}`);
  if (w.rhr != null) bits.push(`静息 ${Math.round(w.rhr)}`);
  return bits.join(' · ');
}

/** 两个来源的文件有重叠记录，按 run_id 去重，否则同一次跑步会在浮窗里出现两遍。 */
const moveMap = new Map();
for (const a of [...read('assets/activities.json'), ...read('assets/act.json')]) {
  if (!a || a.run_id == null) continue;
  moveMap.set(String(a.run_id), a);
}

const moves = [...moveMap.values()]
  .map((a) => {
    const local = String(a.start_date_local || '');
    // "2026-11-11 06:58" / "2020-01-02 19:42:11" → 当作本地时间，补成 ISO
    const norm = local.length === 16 ? `${local}:00` : local.slice(0, 19).replace(' ', 'T');
    const ts = norm ? Math.floor(new Date(`${norm}+08:00`).getTime() / 1000) : 0;
    const sec = duration(a.moving_time);
    const type = TYPE_CN[a.type] || a.type || '运动';
    const km = a.distance ? `${(a.distance / 1000).toFixed(2)} km` : '';
    const bits = [km, sec ? hhmmss(sec) : '', a.average_heartrate ? `${a.average_heartrate} bpm` : ''].filter(Boolean);
    const item = {
      kind: 'move',
      ts,
      iso: ts ? iso(ts) : '',
      label: ts ? label(ts) : '',
      title: a.name || type,
      text: '',
      meta: [type, ...bits].join(' · '),
      // 点图标直接落到悦动页那一条记录上：切年份、翻页、飞地图都交给页面自己处理
      url: `/exercise/?run=${a.run_id}`,
      track: trackPath(a.summary_polyline) || '',
    };
    // 同一天的身体状态：没接上 wellness.json 就不写这个键，
    // 否则时间线文件里会平白多出几十行空字符串，每次 diff 都是噪音
    const day = wellnessLine(local.slice(0, 10));
    if (day) item.wellness = day;
    return item;
  })
  .filter((x) => x.ts)
  .sort((a, b) => b.ts - a.ts)
  .slice(0, PER_KIND);

/* ------------------------------ 足迹 ------------------------------ */
const places = (read('assets/footprints.json').locations || [])
  .map((p) => {
    const d = String(p.date || '').trim();
    const ts = d ? Math.floor(new Date(`${d.slice(0, 10)}T12:00:00+08:00`).getTime() / 1000) : 0;
    const cat = (p.categories || []).filter(Boolean);
    return {
      kind: 'place',
      ts,
      iso: ts ? iso(ts) : '',
      label: ts ? label(ts, false) : '',
      title: p.name || '足迹',
      text: clip(plain(p.description || ''), 110),
      meta: [cat.join(' · ') || '足迹', d.slice(0, 10)].filter(Boolean).join(' · '),
      url: '/footprints/',
    };
  })
  .filter((x) => x.ts)
  .sort((a, b) => b.ts - a.ts)
  .slice(0, PER_KIND);

/* --------------------------- 阅读 / 观影 --------------------------- */
/** 豆瓣 CSV：字段里既有引号也有换行，必须自己按状态机切，别用 split('\n')。 */
function parseCSV(text) {
  const rows = [];
  let row = [], cur = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cur); cur = ''; }
    else if (c === '\n') { row.push(cur); cur = ''; rows.push(row); row = []; }
    else if (c !== '\r') cur += c;
  }
  if (cur || row.length) { row.push(cur); rows.push(row); }
  return rows;
}

function douban(file, kind, page) {
  const rows = parseCSV(fs.readFileSync(path.join(ROOT, file), 'utf8').replace(/^\uFEFF/, ''));
  const head = rows[0] || [];
  const at = (name) => head.indexOf(name);
  const [iT, iS, iR, iC, iI, iCard, iPos, iUrl] =
    ['title', 'star_time', 'rating', 'comment', 'intro', 'card', 'poster', 'url'].map(at);

  return rows.slice(1)
    .filter((r) => r.length > 5 && r[iT] && r[iS])
    .map((r) => {
      const ts = Math.floor(new Date(`${r[iS].replace(' ', 'T')}+08:00`).getTime() / 1000) || 0;
      const card = String(r[iCard] || '').split('/').map((s) => s.trim()).filter(Boolean);
      // 书卡片是「作者 / 年 / 出版社」，影卡片是「年 / 国家 / 类型 / 导演 / 演员」，
      // 浮窗只要一行元信息，取最前面的作者或年份+首个国家就够（合拍片的地区列有六七个）。
      const who = kind === 'book'
        ? card[0]
        : [card[0], (card[1] || '').split(/\s+/)[0]].filter(Boolean).join(' · ');
      const rating = String(r[iR] || '').trim();
      const item = {
        kind,
        ts,
        iso: ts ? iso(ts) : '',
        label: ts ? label(ts) : '',
        title: r[iT],
        text: clip(plain(r[iC] || r[iI] || ''), 110),
        meta: [rating ? `★ ${rating}` : '', who].filter(Boolean).join(' · '),
        // 点节点直接去豆瓣那条目：CSV 的 url 是权威地址，缺失时才退回站内列表页
        url: String(r[iUrl] || '').trim() || page,
      };
      // 封面只在确实有图时才写键，缺图的条目不要留一个空字符串进 timeline.json
      const cover = String(r[iPos] || '').trim();
      if (cover) item.cover = cover;
      return item;
    })
    .filter((x) => x.ts)
    .sort((a, b) => b.ts - a.ts)
    .slice(0, PER_KIND);
}

const books = douban('assets/data/douban/book.csv', 'book', '/books/');
const movies = douban('assets/data/douban/movie.csv', 'movie', '/movies/');

/* ------------------------------ 红心 ------------------------------
   网易云的「我喜欢的音乐」，由 scripts/fetch-timeline-sources.mjs 抓成
   assets/music.json。字段只要四样：收藏时间、歌名、歌手（专辑可选）、歌曲页地址。
   一首一条，不按天合并——用户明确要的是「每首一条」。 */
const music = readOpt('assets/music.json', [])
  .map((m) => {
    const ts = Number(m.ts) || 0;
    const songId = m.songId ? String(m.songId) : '';
    const item = {
      kind: 'music',
      ts,
      iso: ts ? iso(ts) : '',
      label: ts ? label(ts) : '',
      title: m.title || '未知曲目',
      text: '',
      meta: [m.artist, m.album].filter(Boolean).join(' · '),
      // 站外：点进去就是网易云那一首歌，模板里会补 target
      url: m.url || (songId ? `https://music.163.com/#/song?id=${songId}` : 'https://music.163.com/'),
    };
    if (m.cover) item.cover = m.cover;
    return item;
  })
  .filter((x) => x.ts)
  .sort((a, b) => b.ts - a.ts)
  .slice(0, PER_KIND);

const out = [...memos, ...moves, ...places, ...books, ...movies, ...music].sort((a, b) => b.ts - a.ts);

const file = path.join(ROOT, 'assets/timeline.json');
fs.writeFileSync(file, JSON.stringify(out, null, 1), 'utf8');

console.log(
  `哔哔 ${memos.length} · 运动 ${moves.length} · 足迹 ${places.length} · 阅读 ${books.length} · 观影 ${movies.length} · 红心 ${music.length} → 合计 ${out.length} 条`,
);
console.log(`身体指标覆盖 ${Object.keys(wellness).length} 天，挂到运动记录上`);
console.log(`最新 12 条：`);
out.slice(0, 12).forEach((x) => console.log(`  ${x.iso}  [${KIND_LABEL[x.kind]}] ${x.title} — ${x.meta}`));
console.log(`已写入 ${path.relative(ROOT, file)}`);
