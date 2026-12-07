/**
 * 时间线的数据来源：七类动态各读各的原始文件，压成同一种形状。
 *
 * 为什么单独抽一层
 * ────────────────
 * build-timeline.mjs 只负责「编排 + 落盘」，采集逻辑放这里，是为了让
 * tests/timeline-data.test.mjs 能直接 import 同一份代码去和原始数据源对数——
 * 测试和构建必须走同一套规则，否则「核对一致」只是自己证明自己。
 *
 * 全量原则
 * ────────
 * 这里不设任何每类条数上限。上游拿到多少条就吐多少条，只在时间上收口：
 * 起点统一 2023-01-01（含）。要收窄数据，改 CUTOFF，不要在半路 slice。
 *
 * 时区
 * ────
 * 站点所有「日期」都是北京时间。哔哔 / 红心本身是秒级时间戳，不含时区；
 * 运动、足迹、豆瓣给的是「本地日期字符串」，必须显式按 +08:00 解析，
 * 否则构建机跑在 UTC 时，1 月 1 日凌晨那几条会被判到 2022 年。
 */
import fs from 'node:fs';
import path from 'node:path';

/** 2023-01-01 00:00（北京时间）= 1672502400。含当天。 */
export const CUTOFF = Math.floor(new Date('2023-01-01T00:00:00+08:00').getTime() / 1000);

const read = (root, p) => JSON.parse(fs.readFileSync(path.join(root, p), 'utf8'));

/** 可选数据源：文件不存在就当作「这一类还没接上」，不让构建挂掉。
 *  红心与身体指标是定时抓来的，cookie 过期、接口抽风、Actions 没跑成功时，
 *  最坏的结果应该是这两类暂时消失，而不是整站构建失败。 */
const readOpt = (root, p, dflt) => {
  try { return read(root, p); } catch { return dflt; }
};

/** Markdown 压成一行纯文本：图片、链接、标题符号、行内代码全去掉。 */
export function plain(md) {
  return String(md || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_>#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export const clip = (s, n) => (s.length > n ? s.slice(0, n).replace(/[，。、；：]?$/, '') + '…' : s);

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

/** 秒级时间戳 → 「2026/12/07 21:35」。浮窗里的日期统一用这个格式：
 *  时间线能一直翻到 2023 年，只有「月.日」的话跨年那几条根本分不清。
 *  同样固定 +08:00 再取 UTC 字段——直接 toISOString 会把 0~8 点的记录算成前一天。
 *
 *  withTime 由各类型的**原始精度**决定，不是看时分是不是 00:00：
 *    哔哔 / 红心是秒级时间戳，运动带 start_date_local 的分秒，豆瓣 CSV 的
 *    star_time 到秒 —— 这些一律带时分；足迹只存了日期字符串，就不补 00:00。
 *  真实的 00:00（深夜零点发的哔哔）照原样显示，不因为它长得像默认值就吞掉。 */
export const day = (sec, withTime = true) => {
  const d = new Date((sec + 8 * 3600) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  const ymd = `${d.getUTCFullYear()}/${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}`;
  return withTime ? `${ymd} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}` : ymd;
};

const secOf = (s) => Math.floor(new Date(s).getTime() / 1000) || 0;

/* ------------------------------ 哔哔 ------------------------------ */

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

export function memos(root) {
  return read(root, 'static/memos.json')
    .map((m) => {
      const ts = Number(m.createdTs) || 0;
      const text = plain(m.content);
      const lead = splitLead(text);
      return {
        kind: 'memo',
        ts,
        iso: ts ? iso(ts) : '',
        label: ts ? label(ts) : '',
        day: ts ? day(ts) : '',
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
    .filter((x) => x.ts);
}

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

export function trackPath(polyline) {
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
function wellnessLine(wellness, date) {
  const w = wellness[date];
  if (!w) return '';
  const bits = [];
  if (w.ctl != null) bits.push(`体能 ${Math.round(w.ctl)}`);
  if (w.atl != null) bits.push(`疲劳 ${Math.round(w.atl)}`);
  if (w.hrv != null) bits.push(`HRV ${Math.round(w.hrv)}`);
  if (w.rhr != null) bits.push(`静息 ${Math.round(w.rhr)}`);
  return bits.join(' · ');
}

export function moves(root, wellness = {}) {
  /** 两个来源的文件有重叠记录，按 run_id 去重，否则同一次跑步会在浮窗里出现两遍。 */
  const map = new Map();
  for (const a of [...read(root, 'assets/activities.json'), ...read(root, 'assets/act.json')]) {
    if (!a || a.run_id == null) continue;
    map.set(String(a.run_id), a);
  }

  return [...map.values()].map((a) => {
    const local = String(a.start_date_local || '');
    // "2026-11-11 06:58" / "2020-01-02 19:42:11" → 当作本地时间，补成 ISO
    const norm = local.length === 16 ? `${local}:00` : local.slice(0, 19).replace(' ', 'T');
    const ts = norm ? secOf(`${norm}+08:00`) : 0;
    const sec = duration(a.moving_time);
    const type = TYPE_CN[a.type] || a.type || '运动';
    const km = a.distance ? `${(a.distance / 1000).toFixed(2)} km` : '';
    const bits = [km, sec ? hhmmss(sec) : '', a.average_heartrate ? `${a.average_heartrate} bpm` : ''].filter(Boolean);
    /* start_date_local 有 16 位（"2026-11-11 06:58"）才是带时分的记录；
       只到日期的运动记录不补 00:00。 */
    const hasTime = local.length >= 16;
    const item = {
      kind: 'move',
      ts,
      iso: ts ? iso(ts) : '',
      label: ts ? label(ts) : '',
      day: ts ? day(ts, hasTime) : '',
      title: a.name || type,
      text: '',
      meta: [type, ...bits].join(' · '),
      // 点图标直接落到悦动页那一条记录上：切年份、翻页、飞地图都交给页面自己处理
      url: `/exercise/?run=${a.run_id}`,
      track: trackPath(a.summary_polyline) || '',
    };
    // 同一天的身体状态：没接上 wellness.json 就不写这个键，
    // 否则时间线文件里会平白多出几十行空字符串，每次 diff 都是噪音
    const wline = wellnessLine(wellness, local.slice(0, 10));
    if (wline) item.wellness = wline;
    return item;
  }).filter((x) => x.ts);
}

/* ------------------------------ 足迹 ------------------------------ */

/** 足迹只存了字符串地址，没有缩略图服务（img.hux.ink 不支持 /cdn-cgi/image），
 *  所以这里原样取一张。前端只在悬停时才去请求它——一张原图 500KB 上下，
 *  11 枚节点一进 DOM 就全下的话，光滚动就会白拉几 MB。
 *  取图顺序：先认专门的封面子段（现在没有，将来加了就自动用上），
 *  再退回该条足迹的第一张有效图。 */
const pickCover = (p) =>
  [p.cover, p.image, ...(p.photos || [])]
    .map((s) => String(s || '').trim())
    .find((s) => /^https?:\/\//.test(s)) || '';

export function places(root) {
  return (read(root, 'assets/footprints.json').locations || [])
    .map((p) => {
      const d = String(p.date || '').trim();
      // 足迹只有日期，没有时刻：取当地正午，既不会因时区跨天，也和展示的 月.日 对得上
      const ts = d ? secOf(`${d.slice(0, 10)}T12:00:00+08:00`) : 0;
      const cat = (p.categories || []).filter(Boolean);
      const item = {
        kind: 'place',
        ts,
        iso: ts ? iso(ts) : '',
        label: ts ? label(ts, false) : '',
        day: ts ? day(ts, false) : '',
        title: p.name || '足迹',
        text: clip(plain(p.description || ''), 110),
        meta: cat.join(' · ') || '足迹',
        url: '/footprints/',
        /* 稳定标识：日期 + 坐标 + 名字。足迹的 url 全是 /footprints/，标题也不唯一，
           同一天再去一次同一个地方会被当成重复记录吃掉；坐标是这份数据里真正
           能区分两个地点的那一列。 */
        uid: `place|${d.slice(0, 10)}|${String(p.coordinates || '').trim()}|${p.name || ''}`,
      };
      const photo = pickCover(p);
      if (photo) item.cover = photo;
      return item;
    })
    .filter((x) => x.ts);
}

/* --------------------------- 阅读 / 观影 --------------------------- */

/** 豆瓣 CSV：字段里既有引号也有换行，必须自己按状态机切，别用 split('\n')。 */
export function parseCSV(text) {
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

export function douban(root, file, kind, page) {
  const rows = parseCSV(fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, ''));
  const head = rows[0] || [];
  const at = (name) => head.indexOf(name);
  const [iT, iS, iR, iC, iI, iCard, iPos, iUrl] =
    ['title', 'star_time', 'rating', 'comment', 'intro', 'card', 'poster', 'url'].map(at);

  return rows.slice(1)
    .filter((r) => r.length > 5 && r[iT] && r[iS])
    .map((r) => {
      const ts = secOf(`${r[iS].replace(' ', 'T')}+08:00`);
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
        /* 豆瓣 CSV 的 star_time 是 "2026-12-06 23:10:54"；万一哪天导出成只到日，
           那条就只显示日期，不硬编一个 00:00。 */
        day: ts ? day(ts, /\d{1,2}:\d{2}/.test(String(r[iS]))) : '',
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
    .filter((x) => x.ts);
}

/* ------------------------------ 红心 ------------------------------
   网易云的「我喜欢的音乐」，由 scripts/fetch-timeline-sources.mjs 抓成
   assets/music.json。字段只要四样：收藏时间、歌名、歌手（专辑可选）、歌曲页地址。
   一首一条，不按天合并——用户明确要的是「每首一条」。 */
export function music(root) {
  return readOpt(root, 'assets/music.json', [])
    .map((m) => {
      const ts = Number(m.ts) || 0;
      const songId = m.songId ? String(m.songId) : '';
      const item = {
        kind: 'music',
        ts,
        iso: ts ? iso(ts) : '',
        label: ts ? label(ts) : '',
        day: ts ? day(ts) : '',
        title: m.title || '未知曲目',
        text: '',
        meta: [m.artist, m.album].filter(Boolean).join(' · '),
        // 站外：点进去就是网易云那一首歌，模板里会补 target
        url: m.url || (songId ? `https://music.163.com/#/song?id=${songId}` : 'https://music.163.com/'),
      };
      if (m.cover) item.cover = m.cover;
      return item;
    })
    .filter((x) => x.ts);
}

/* ------------------------------ 发生（博友 RSS） ------------------------------
   「发生」页面读的就是 assets/rss.json，由 .github/scripts/fetch-friend-circle.py
   在 GitHub Actions 里每 6 小时抓一次（static/friends.json 是订阅清单）。
   这里只做投影和清洗，不另建一套订阅、也不额外发一次请求。

   时区：抓取脚本把每个源的 pubDate 统一 astimezone(utc) 之后再 strftime，
   所以 created 是**裸 UTC**（"2026-12-07 07:40:00"）。「发生」页面直接
   slice(0, 10) 显示，于是凌晨那几条在页面上是前一天——那个页面不动，但时间线
   这边要按真实时刻换成 +08:00 再显示，否则跨年那几条会差一天。

   安全：标题 / 摘要 / 作者是外部文本，一律 plain() 压成纯文本（模板那边
   还有 Hugo 的自动转义兜底）；链接只认 http(s)，别的协议整条丢掉。
*/
/** RSS 的 title / excerpt 常带整段 HTML（<div class="el-p"><p>…）。模板会把 <
   转义掉，不会执行，但浮窗里读起来就是一堆标签。这里先剥成一句话：
   去掉标签、还原常见的五个实体、压掉空白。剥完才 clip，截断位置才算得准。 */
function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, ' ')
    /* 源站给的 excerpt 是自己截断过的，末尾常留下半截标签（"…<svg aria-hidden=…"），
       没有 '>' 就配不上上面那条，所以再收一次尾巴和落单的尖括号。 */
    .replace(/<[^>]*$/, ' ')
    .replace(/[<>]/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

export function feeds(root) {
  const raw = readOpt(root, 'assets/rss.json', null);
  const list = Array.isArray(raw) ? raw : (raw && raw.article_data) || [];
  const out = [];
  const seen = new Set();
  for (const a of list) {
    const link = String(a.link || '').trim();
    if (!/^https?:\/\//i.test(link)) continue;        // javascript: / data: 一律不要
    const created = String(a.created || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(created)) continue;  // 无效日期
    const ts = secOf(`${created.slice(0, 19).replace(' ', 'T')}Z`);    // 裸 UTC
    if (!ts || ts < CUTOFF) continue;
    /* 去重：同一篇文章会被多个源转发，或者源自己改过链接。优先原文链接；
       链接为空时才退回「作者 + 标题」。 */
    const key = link.replace(/\/+$/, '') || `${a.author || ''}|${a.title || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const site = String(a.site_url || '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    out.push({
      kind: 'rss',
      ts,
      iso: iso(ts),
      label: label(ts),
      day: day(ts),
      title: clip(stripHtml(a.title), 78) || '无标题',
      text: clip(stripHtml(a.excerpt), 110),
      meta: [stripHtml(a.author), site].filter(Boolean).join(' · ').slice(0, 88),
      url: link,
      uid: `rss|${key}`,
    });
  }
  return out.sort((x, y) => y.ts - x.ts);
}

/* ------------------------------- 汇总 ------------------------------- */

/**
 * 去重键：这条动态「是不是同一条」的唯一判据。
 *
 * 有 uid 的（足迹）用它——同一天、同一个名字的两个地方，靠坐标分开；
 * 没 uid 的退回 kind+时间+地址+标题。
 * 标题必须算进去：足迹的地址全部是 /footprints/，同一天去了两个地方时，
 * 只用 kind+ts+url 会把第二条吃掉（踩过，少 4 条）。
 * 不同类型之间同地址也绝不合并——那是两条不同的动态。
 */
export const dedupeKey = (x) =>
  x.uid || `${x.kind}|${x.ts}|${x.url}|${x.title}`;

/**
 * 七类（不含博客文章，那类的地址只有 Hugo 的 permalink 是权威的）合起来，
 * 按时间倒序。截到 CUTOFF 为止，之前的一条不留——这是唯一的「收窄」，
 * 不存在每类多少条的上限。
 */
export function collect(root) {
  const wellness = readOpt(root, 'assets/wellness.json', {});
  const all = [
    ...memos(root),
    ...moves(root, wellness),
    ...places(root),
    ...douban(root, 'assets/data/douban/book.csv', 'book', '/books/'),
    ...douban(root, 'assets/data/douban/movie.csv', 'movie', '/movies/'),
    ...music(root),
  ].filter((x) => x.ts >= CUTOFF);

  const seen = new Set();
  const out = [];
  for (const x of all.sort((a, b) => b.ts - a.ts)) {
    const k = dedupeKey(x);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(x);
  }
  return out;
}
