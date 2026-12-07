/**
 * 抓两类「Hugo 自己算不出来」的数据，落成 assets/ 下的 json：
 *
 *   assets/music.json     网易云「我喜欢的音乐」，一首一条，带收藏时间
 *   assets/wellness.json  intervals.icu 每日身体指标（ctl / atl / hrv / 静息心率）
 *
 * 为什么不塞进 Vercel 的 buildCommand
 * ─────────────────────────────────
 * 这两样都要凭证，而且网易云那侧会过期。放进构建期意味着凭证要进 Vercel、
 * 每次构建都得连外网、抓失败连站都出不来。所以跟 activities.json 一样：
 * 用 GitHub Actions 定时跑这个脚本，把结果提交进仓库。构建只读本地文件，
 * 抓不到就沿用上一版，最坏是数据停更，不是站点挂掉。
 *
 * 用法
 * ────
 *   # 红心：需要一个跑在本地（或内网）的 NeteaseCloudMusicApi
 *   #   npx NeteaseCloudMusicApi@latest     # 默认 http://127.0.0.1:3000
 *   # 登录态靠 NETEASE_COOKIE（浏览器里复制整条 cookie，至少要有 MUSIC_U）。
 *   # 不填 NETEASE_UID 时会从 /login/status 里把 userId 读出来。
 *   NETEASE_API_BASE=http://127.0.0.1:3000 NETEASE_COOKIE='MUSIC_U=xxx; __csrf=yyy' \
 *     node scripts/fetch-timeline-sources.mjs --music
 *
 *   # 身体指标
 *   INTERVALS_API_KEY=xxx INTERVALS_ATHLETE_ID=i123456 \
 *     node scripts/fetch-timeline-sources.mjs --wellness
 *
 * 网易云那侧的 Cookie 要在 NeteaseCloudMusicApi 启动时通过环境变量或登录接口
 * 拿到，本脚本只跟它的 HTTP 接口说话，不自己实现 weapi 加密。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const fail = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

const write = (rel, data) => {
  const file = path.join(ROOT, rel);
  fs.writeFileSync(file, JSON.stringify(data, null, 1), 'utf8');
  console.log(`✓ 已写入 ${rel}`);
};

/** 网易云图床支持 ?param=WxH 按需裁缩：专辑原图动辄 120KB，而卡里只要 62px 宽的缩略图。
 *  130 是给 2x 屏留的余量；不加这个参数，每首歌会白拉一张两三百 KB 的大图。 */
const ncmPic = (u) => (u ? `${u}${u.includes('?') ? '&' : '?'}param=130y130` : '');

/* ------------------------------ 红心 ------------------------------ */

/**
 * 「我喜欢的音乐」是账号里 specialType === 5 的那张歌单，不在普通歌单列表里，
 * 所以先 /user/playlist 找出它，再取详情。
 *
 * 收藏时间取 trackIds[].at（毫秒）。曲目详情里的 addTime 现在恒为 null，别用那个。
 * 缺 at 的条目不能凭空编一个时间，直接跳过并报数。
 */
async function fetchMusic() {
  const base = (process.env.NETEASE_API_BASE || 'http://127.0.0.1:3000').replace(/\/$/, '');
  const cookie = (process.env.NETEASE_COOKIE || '').trim();
  let uid = process.env.NETEASE_UID;
  // 「我喜欢的音乐」是私有歌单，没有登录态连列表都读不出来，所以 cookie 是硬门槛
  if (!cookie) fail('缺少 NETEASE_COOKIE：登录 music.163.com 后从浏览器复制整条 cookie（至少含 MUSIC_U）');

  /**
   * 登录态由 cookie 承载：NeteaseCloudMusicApi 的每个接口都认 ?cookie= 覆盖，
   * 所以不用在服务端做登录流程，把浏览器里那条 cookie 整条丢进来就行。
   */
  const call = async (p) => {
    const u = new URL(base + p);
    if (cookie) u.searchParams.set('cookie', cookie);
    let res;
    try {
      res = await fetch(u);
    } catch (e) {
      fail(`连不上 ${base}：${e.message}。NeteaseCloudMusicApi 起了吗？`);
    }
    if (!res.ok) fail(`${p} → HTTP ${res.status}`);
    const j = await res.json();
    if (j.code && j.code !== 200) fail(`${p} → code ${j.code} ${j.message || ''}（Cookie 可能过期）`);
    return j;
  };

  /* 没给 uid 就问一次登录状态——少一个要手填的东西，也顺手验证 cookie 到底活不活 */
  if (!uid) {
    const st = await call('/login/status');
    uid = st.data && st.data.profile && st.data.profile.userId;

    /* 转发服务说没登录时，直连官方接口再验一次：两者结论不同就说明问题在
       中间那一层（cookie 没被带过去），而不是 cookie 本身失效。
       这一步也只打结构，不打值。 */
    if (!uid) {
      const d = st.data || {};
      const keys = cookie.split(';').map((s) => s.trim().split('=')[0]).filter(Boolean);
      console.error(`  cookie 结构：${keys.length} 个键 [${keys.join(', ')}]，整串长度 ${cookie.length}`);
      console.error(`  /login/status：code=${st.code} account=${JSON.stringify(d.account || null)}`);
      try {
        const r = await fetch('https://music.163.com/api/nuser/account/get', {
          headers: {
            Cookie: cookie,
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            Referer: 'https://music.163.com/',
          },
        });
        const j = await r.json();
        const prof = j.profile || (j.data && j.data.profile);
        console.error(`  官方接口直验：HTTP ${r.status}，profile.userId=${prof && prof.userId ? prof.userId : 'null'}`);
        if (prof && prof.userId) {
          uid = prof.userId;
          console.log(`官方接口认了这条 cookie，uid ${uid}（转发层没带上，已改用官方接口的结果）`);
        }
      } catch (e) {
        console.error(`  官方接口直验失败：${e.message}`);
      }
    }
    if (!uid) fail('未登录：NETEASE_COOKIE 没给，或 cookie 已失效（重新从浏览器复制整条）');
    console.log(`从登录态取到 uid ${uid}`);
  }

  const lists = await call(`/user/playlist?uid=${uid}`);
  const all = lists.playlist || [];
  /* 收藏别人的「我喜欢的音乐」也是 specialType 5，光看这个字段会认错歌单，
     所以先用 creator.userId 认领自己的那张，认不到再退回宽松匹配。 */
  const liked =
    all.find((p) => p.specialType === 5 && String((p.creator || {}).userId) === String(uid)) ||
    all.find((p) => p.specialType === 5);
  if (!liked) fail('没找到「我喜欢的音乐」（specialType=5）。Cookie 失效，或这个 uid 没有点赞歌单');
  console.log(`歌单「${liked.name}」${liked.trackCount} 首`);

  const detail = await call(`/playlist/detail?id=${liked.id}`);
  const pl = (detail.playlist || {});
  const ids = pl.trackIds || [];
  const tracks = pl.tracks || [];
  const total = pl.trackCount;

  if (!ids.length) fail('歌单详情里没有 trackIds。Cookie 权限不足时网易云会返回空歌单');

  /* 曲目信息按 id 索引。详情一次只回 1000 首，超出的部分要另外按 id 补，
     否则尾巴上那几十首会既没歌名也没时间，直接从时间线里消失。 */
  const byId = new Map(tracks.map((t) => [String(t.id), t]));
  const lacked = ids.filter((x) => !byId.has(String(x.id))).map((x) => String(x.id));
  if (total && tracks.length < total) {
    console.warn(`! 歌单共 ${total} 首，详情只给了 ${tracks.length} 首，按 id 补齐 ${lacked.length} 首`);
  }
  for (let i = 0; i < lacked.length; i += 200) {
    const chunk = lacked.slice(i, i + 200);
    const d = await call(`/song/detail?ids=${chunk.join(',')}`);
    for (const t of d.songs || []) byId.set(String(t.id), t);
  }

  /* 收藏时间只有 trackIds[].at（毫秒）这一个来源：tracks[].addTime 现在恒为 null。
     缺 at 的条目不能凭空编时间，跳过并报数。 */
  const missing = [];
  const out = [];
  for (const x of ids) {
    const t = byId.get(String(x.id));
    const addTime = Number(x.at);
    if (!t) { missing.push(x.id); continue; }
    if (!addTime || addTime < 0) { missing.push(x.id); continue; }
    const ar = (t.ar || t.artists || []).map((a) => a.name).filter(Boolean).join(' / ');
    const rec = {
      ts: Math.floor(addTime / 1000),
      songId: t.id,
      title: t.name || '未知曲目',
      artist: ar,
      album: (t.al && t.al.name) || '',
    };
    // 专辑封面同理：没有就别写空键，timeline.json 才不会多出一堆空 cover
    const pic = (t.al && t.al.picUrl) || '';
    if (pic) rec.cover = ncmPic(pic);
    out.push(rec);
  }

  if (!out.length) {
    fail('所有条目都缺 addTime。这个接口现在不给收藏时间了，得换数据来源（先看下面的键名）');
  }

  out.sort((a, b) => b.ts - a.ts);
  console.log(`红心 ${out.length} 首，最早 ${new Date(out[out.length - 1].ts * 1000).toISOString().slice(0, 10)}`);
  // 封面取自 tracks[].al.picUrl。哪次接口少给这个字段，时间线上就只剩文字，
  // 不报错但肉眼看得出来，所以这里留一句，翻日志时能立刻定位。
  const noCover = out.filter((x) => !x.cover).length;
  if (noCover) console.warn(`! ${noCover} 首没有专辑封面（tracks[].al.picUrl 缺失）`);
  if (missing.length) console.warn(`! ${missing.length} 首缺 addTime，已跳过`);
  if (missing.length) console.warn(`  样例 id：${missing.slice(0, 5).join(', ')}`);

  write('assets/music.json', out);
}

/* --------------------------- 身体指标 --------------------------- */

/**
 * intervals.icu 的 /wellness 一天一条。ctl 是 42 天加权平均的体能，atl 是 7 天的
 * 疲劳，hrv / restingHR 是手表当天传上来的测量值——后两个没有设备就是空的，
 * 不是脚本的问题。
 */
async function fetchWellness() {
  const key = process.env.INTERVALS_API_KEY;
  const athlete = process.env.INTERVALS_ATHLETE_ID;
  if (!key || !athlete) fail('缺少 INTERVALS_API_KEY / INTERVALS_ATHLETE_ID');

  const day = (d) => d.toISOString().slice(0, 10);
  const newest = day(new Date());
  const oldest = day(new Date(Date.now() - 400 * 864e5));
  const url = `https://intervals.icu/api/v1/athlete/${athlete}/wellness?oldest=${oldest}&newest=${newest}`;
  const auth = Buffer.from(`API_KEY:${key}`).toString('base64');

  const res = await fetch(url, { headers: { Authorization: `Basic ${auth}` } });
  if (!res.ok) fail(`wellness → HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const rows = await res.json();
  if (!Array.isArray(rows)) fail('返回不是数组，athlete id 对吗？（形如 i123456）');

  const out = {};
  for (const w of rows) {
    const date = w.id || w.date;
    if (!date) continue;
    const rec = {};
    if (w.ctl != null) rec.ctl = Math.round(w.ctl * 10) / 10;
    if (w.atl != null) rec.atl = Math.round(w.atl * 10) / 10;
    if (w.hrv != null) rec.hrv = Math.round(w.hrv);
    if (w.restingHR != null) rec.rhr = Math.round(w.restingHR);
    if (w.weight != null) rec.weight = w.weight;
    if (Object.keys(rec).length) out[date] = rec;
  }

  const days = Object.keys(out).length;
  if (!days) fail('wellness 全是空的：账号里没有训练负荷也没有 HRV，先同步一次设备');

  console.log(`身体指标 ${days} 天（${oldest} ~ ${newest}）`);
  const last = out[newest] || out[Object.keys(out).sort().pop()];
  if (last) console.log(`  最近一条：${JSON.stringify(last)}`);

  write('assets/wellness.json', out);
}

/* ------------------------------- 入口 ------------------------------- */

const want = process.argv.slice(2);
if (!want.length) fail('用法：node scripts/fetch-timeline-sources.mjs --music | --wellness');

(async () => {
  if (want.includes('--music')) await fetchMusic();
  if (want.includes('--wellness')) await fetchWellness();
})();
