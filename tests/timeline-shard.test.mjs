/**
 * 分片产物的结构核对：时间序片（timeline/a/*）与分类片（timeline/k/<kind>/*）。
 *
 * 这套文件是 Hugo 在构建期从同一个 partial 渲染出来的，模板里的循环写错一个
 * 下标，页面看上去仍然「有东西」，只是某些记录再也滚不到。所以这里不看页面，
 * 直接把分片拼回去，跟 assets/timeline.json 和首页上的 data-* 对数。
 *
 * 没跑过 hugo（public/ 不存在）时整体跳过：这个仓库的 CI 只跑 node 单测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUB = path.join(ROOT, 'public');
const IDX = path.join(PUB, 'index.html');
const hasBuild = fs.existsSync(IDX);
const skip = hasBuild ? false : '没有 public/index.html，先跑一次 hugo';

const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const listDir = (p) => (fs.existsSync(p) ? fs.readdirSync(p) : []);

/** 分片文件名是 0.json / 1.json … 必须按数字排，否则 10 会排到 2 前面。 */
function shards(dir) {
  return listDir(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10))
    .map((f) => ({ i: parseInt(f, 10), items: readJSON(path.join(dir, f)).items }));
}

const unescape = (s) => String(s)
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** 一枚节点的身份：类型 + 日期 + 链接 + 浮窗里那段正文。
 *  日期改用 day 之后只剩到天，同一天同一类型的几条会撞车，所以链接也得算进去
 *  （哔哔 / 运动 / 豆瓣各有自己的 id 地址，足迹虽然都是 /footprints/，但标题不同）。 */
function identity(html) {
  const kind = (html.match(/data-kind="([^"]+)"/) || [])[1];
  const label = (html.match(/class="tl-pop-k"><b>[^<]+<\/b><span>([^<]*)<\/span>/) || [])[1];
  const isMemo = /class="tl-pop-memo"/.test(html);
  const body = isMemo
    ? (html.match(/class="tl-pop-memo">([^<]*)/) || [])[1]
    : (html.match(/class="tl-pop-t">([^<]*)/) || [])[1];
  const href = unescape((html.match(/class="tl-node" href="([^"]*)"/) || [])[1] || '');
  return `${kind}|${unescape(label)}|${href}|${unescape(body)}`;
}

/** timeline.json 侧的身份，口径必须和 identity() 完全一样。
 *  浮窗头部显示的是 .day（yyyy/mm/dd），不是 .label（12.06 17:22）。 */
const expectOf = (x) =>
  `${x.kind}|${x.day}|${x.url}|${x.kind === 'memo' ? (x.full || x.title) : x.title}`;

test('时间序分片拼回去，条数等于首页的 data-rows', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const total = Number((html.match(/data-rows="(\d+)"/) || [])[1]);
  assert.ok(total > 2000, `首页只声明了 ${total} 条，历史仍然被截断`);

  const parts = shards(path.join(PUB, 'timeline/a'));
  assert.ok(parts.length > 1, '两千多条不该只有一片');
  parts.forEach((p, i) => assert.equal(p.i, i, `片号断档：第 ${i} 片叫 ${p.i}`));

  const all = parts.flatMap((p) => p.items);
  assert.equal(all.length, total, `分片合计 ${all.length} 条，首页声明 ${total} 条`);

  // 除最后一片外，每片都应当是满的
  const chunk = Number((html.match(/data-chunk="(\d+)"/) || [])[1]);
  for (const p of parts.slice(0, -1)) assert.equal(p.items.length, chunk, `第 ${p.i} 片只有 ${p.items.length} 条`);

  const ids = all.map(identity);
  assert.equal(new Set(ids).size, ids.length, '分片之间有重复节点');
});

test('时间序分片没有折叠 / 兜底节点，每个元素只装一枚', { skip }, () => {
  for (const p of shards(path.join(PUB, 'timeline/a'))) {
    for (const h of p.items) {
      assert.ok(!/is-more/.test(h), '全类型历史里不该再有省略号节点');
      assert.ok(!/is-fallback/.test(h), '全类型历史里不该再有兜底节点');
      assert.equal((h.match(/<li /g) || []).length, 1, '一个分片元素只能装一枚节点');
    }
  }
});

test('时间序分片的顺序与 assets/timeline.json 完全一致', { skip }, () => {
  const src = readJSON(path.join(ROOT, 'assets/timeline.json')).map(expectOf);
  const got = shards(path.join(PUB, 'timeline/a')).flatMap((p) => p.items)
    .map(identity)
    .filter((id) => !id.startsWith('post|'));   // 文章是 Hugo 侧补的，源文件里没有

  assert.equal(got.length, src.length, '去掉文章之后条数应当相等');
  const at = got.findIndex((x, i) => x !== src[i]);
  assert.equal(at, -1, at >= 0
    ? `第 ${at} 条对不上：分片是「${got[at]}」，源文件是「${src[at]}」`
    : '');
});

test('分类分片各自的条数等于首页 data-kinds', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const raw = (html.match(/data-kinds="([^"]*)"/) || [])[1];
  const want = Object.fromEntries(raw.split(',').map((s) => {
    const [k, n] = s.split(':');
    return [k, Number(n)];
  }));

  const dir = path.join(PUB, 'timeline/k');
  const kinds = listDir(dir);
  assert.deepEqual(kinds.sort(), Object.keys(want).sort(), '分类分片的目录和首页声明的类型不一致');

  let sum = 0;
  for (const k of kinds) {
    const items = shards(path.join(dir, k)).flatMap((p) => p.items);
    assert.equal(items.length, want[k], `${k} 分片合计 ${items.length} 条，声明 ${want[k]} 条`);
    for (const h of items) assert.ok(h.includes(`data-kind="${k}"`), `${k} 的分片里混进了别的类型`);
    /* 「发生」是博友的动态，独立成序列：不进时间序、不计入七类的总数。 */
    if (k !== 'rss') sum += items.length;
  }
  /* 每条个人动态只属于一个类型（文章也算一类），所以七类分片加起来必须正好等于
     时间序那一条的总数。少一条说明某条动态掉出了分类，多一条说明被渲染了两次。 */
  const total = Number((html.match(/data-rows="(\d+)"/) || [])[1]);
  assert.equal(sum, total, '分类合计不等于总条数，说明有动态掉出了分类或被渲染了两次');
});

test('分类分片的顺序与源文件里同类记录的先后一致', { skip }, () => {
  const src = readJSON(path.join(ROOT, 'assets/timeline.json'));
  const dir = path.join(PUB, 'timeline/k');
  for (const k of listDir(dir)) {
    if (k === 'post') continue;   // 文章不在 assets/timeline.json 里
    if (k === 'rss') continue;    // 发生单独一份源，下面单测
    const want = src.filter((x) => x.kind === k).map(expectOf);
    const got = shards(path.join(dir, k)).flatMap((p) => p.items).map(identity);
    const at = got.findIndex((x, i) => x !== want[i]);
    assert.equal(at, -1, at >= 0
      ? `${k} 第 ${at} 条对不上：分片是「${got[at]}」，源文件是「${want[at]}」`
      : '');
  }
});

/* ---------------------- 第三阶段：序号 / 日期 / 控制区 ---------------------- */

/** 浮窗里所有「日期」都在 .tl-pop-k 的 span 和折叠组每行的 <i> 里。
 *  统一之后只认 yyyy/mm/dd：跨年浏览时「12.06」分不清是哪一年。 */
test('首屏与全部分片的浮窗日期都是 yyyy/mm/dd[ HH:MM]，没有月.日的老格式', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const i = html.indexOf('<ol class="tl-list">');
  const j = html.indexOf('</ol>', i);
  const init = html.slice(i, j);

  const dates = [...init.matchAll(/class="tl-pop-k"><b>[^<]+<\/b><span>([^<]*)<\/span>/g)]
    .map((m) => m[1]).filter(Boolean);
  assert.ok(dates.length >= 5, '首屏没抓到几枚浮窗，测试没意义');
  const shape = /^\d{4}\/\d{2}\/\d{2}( \d{2}:\d{2})?$/;
  for (const d of dates) assert.match(d, shape, `首屏日期格式不对：${d}`);
  /* 至少要有几条带时分的：上一轮把时分整个删掉了，这里顶住「不被删回去」。 */
  assert.ok(dates.some((d) => /\d{2}:\d{2}$/.test(d)), '首屏浮窗里一条时分都没有，时间精度被吞了');

  // 折叠组里的每一行也走同一个格式
  const rows = [...init.matchAll(/class="tl-mrow"><i>([^<]*)<\/i>/g)].map((m) => m[1]);
  for (const d of rows) assert.match(d, shape, `折叠组日期格式不对：${d}`);

  // 分片（时间序 + 分类）整份扫一遍：不许再出现 12.06 19:52 这种
  const files = [
    ...listDir(path.join(PUB, 'timeline/a')).map((f) => path.join(PUB, 'timeline/a', f)),
    ...listDir(path.join(PUB, 'timeline/k')).flatMap((k) =>
      listDir(path.join(PUB, 'timeline/k', k)).map((f) => path.join(PUB, 'timeline/k', k, f))),
  ].filter((f) => f.endsWith('.json'));
  assert.ok(files.length > 10, '分片文件太少，检查不到什么');
  for (const f of files) {
    const body = fs.readFileSync(f, 'utf8');
    const bad = [...body.matchAll(/class=\\"tl-pop-k\\"><b>[^<]+<\/b><span>([^<]*)<\/span>/g)]
      .map((m) => m[1]).filter((d) => !shape.test(d));
    assert.deepEqual(bad.slice(0, 3), [], `${path.basename(f)} 里有非 yyyy/mm/dd 的日期`);
  }
});

test('每枚节点都带一个空的序号槽，首屏不预填任何数字', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const i = html.indexOf('<ol class="tl-list">');
  const j = html.indexOf('</ol>', i);
  const seg = html.slice(i, j);
  const li = (seg.match(/<li /g) || []).length;
  const slots = (seg.match(/<span class="tl-idx" aria-hidden="true"><\/span>/g) || []).length;
  assert.equal(slots, li, '序号槽的数量必须和节点数一致（每个 <li> 一枚）');

  // 分片里也必须有槽：不然滚动到历史里就没有序号可填
  const first = readJSON(path.join(PUB, 'timeline/a', '0.json'));
  assert.ok(first.items.every((h) => h.includes('class="tl-idx"')), '时间序分片缺序号槽');
});

test('控制区：三个方向箭头 + 一枚默认隐藏的重置', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const side = html.slice(html.indexOf('<aside class="tl-rail"'));
  for (const cls of ['tl-more-prev', 'tl-more-down', 'tl-more-next', 'tl-more-reset']) {
    assert.ok(side.includes(`class="tl-more ${cls}"`), `缺少 ${cls}`);
  }
  // 重置初始必须是 hidden，进入历史后由脚本放开
  const reset = side.match(/<button class="tl-more tl-more-reset"[^>]*>/)[0];
  assert.ok(/\bhidden\b/.test(reset), '重置按钮默认应隐藏');
  assert.ok(reset.includes('aria-label="恢复初始状态"'), '重置按钮要有无障碍名字');
  assert.match(side, /tl-more-reset[\s\S]*?class="control-tooltip"[^>]*>恢复初始状态<\/span>/, '重置按钮要有悬停提示');
  // 另外三枚不得带 hidden（向下箭头由脚本按边界控制，初始是显示的）
  assert.ok(!/\bhidden\b/.test(side.match(/<button class="tl-more tl-more-prev"[^>]*>/)[0]), '左箭头初始不该隐藏');
});

test('类型轮换顺序：全部 → 运动 → 文章 → 哔哔 → 红心 → 观影 → 阅读 → 足迹 → 发生', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const order = (html.match(/var ORDER = \[([^\]]+)\]/) || [])[1];
  assert.ok(order, '页面脚本里找不到 ORDER');
  const list = order.split(',').map((s) => s.trim().replace(/^'|'$/g, ''));
  assert.deepEqual(list, ['all', 'move', 'post', 'memo', 'music', 'movie', 'book', 'place', 'rss']);
  /* 首屏右键必须是「运动」、左键必须是「发生」——这两个位置由数组首尾决定：
     下标 1 是 move，最后一个（下标 −1）是 rss。 */
  assert.equal(list[1], 'move', '右键从首屏落不到运动');
  assert.equal(list[list.length - 1], 'rss', '左键从首屏落不到发生');

  /* 提示文案是运行时按 ORDER 的下标算的（首屏是静态的占位），所以只核这一步：
     左键取下标 −1、右键取 +1，并且确实用 ORDER 而不是另抄一份数组。 */
  const script = html.slice(html.indexOf('var ORDER'));
  assert.match(script, /var i = ORDER\.indexOf\(seq\);/, '提示文案没有按 ORDER 定位');
  assert.match(script, /\(i \+ ORDER\.length - 1\) % ORDER\.length/, '左键不是往回一个');
  assert.match(script, /\(i \+ 1\) % ORDER\.length/, '右键不是往后一个');
});

test('首屏进历史不再按 data-count 累加算锚点', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const script = html.slice(html.indexOf('var ORDER'));
  assert.ok(script.includes('initMode'), '缺少首屏 / 历史的双态标记');
  assert.ok(!/function anchor\(/.test(script), 'data-count 累加的锚点应该已经删掉');
  // 第一次向下只把 initMode 关掉、pos 归 0，不推进
  const older = script.slice(script.indexOf('function older('), script.indexOf('function newer('));
  assert.match(older, /initMode = false;\s*\n\s*pos = 0;/, '进入历史的第一步没有落在索引 0');
  // 反过来：在索引 0 再往上一滚才回首屏
  const newer = script.slice(script.indexOf('function newer('), script.indexOf('function reset('));
  assert.match(newer, /initMode = true;/, '索引 0 往上一滚没有恢复首屏');
});

/* ------------------------ 第四阶段：发生 / 序号 / 文案 ------------------------ */

test('发生的分片：只在自己的分类目录里，不进时间序，条数与顺序都对得上', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const src = readJSON(path.join(ROOT, 'assets/timeline-rss.json'));

  const dir = path.join(PUB, 'timeline/k', 'rss');
  assert.ok(fs.existsSync(dir), '发生的分类分片目录不存在');
  const got = shards(dir).flatMap((p) => p.items);
  assert.equal(got.length, src.length, `发生分片 ${got.length} 条，源文件 ${src.length} 条`);

  const want = src.map(expectOf);
  const ids = got.map(identity);
  const at = ids.findIndex((x, i) => x !== want[i]);
  assert.equal(at, -1, at >= 0
    ? `发生第 ${at} 条对不上：分片是「${ids[at]}」，源文件是「${want[at]}」`
    : '');

  // 时间序分片里一条 RSS 都不能有：那是「我的七类」的序列
  for (const p of shards(path.join(PUB, 'timeline/a'))) {
    for (const h of p.items) assert.ok(!h.includes('data-kind="rss"'), '时间序里混进了博友动态');
  }
  // 发生的分片里也不该有折叠 / 兜底
  for (const h of got) {
    assert.ok(!/is-more/.test(h), '发生类目不该有折叠节点');
    assert.ok(!/is-fallback/.test(h), '发生类目不该有兜底节点');
  }
});

test('发生的节点：外链新窗口 + noreferrer，文本已转义', { skip }, () => {
  const got = shards(path.join(PUB, 'timeline/k', 'rss')).flatMap((p) => p.items);
  for (const h of got) {
    const a = h.match(/<a class="tl-node" href="([^"]*)"([^>]*)>/);
    assert.ok(a, '节点缺链接');
    assert.ok(/^https?:\/\//.test(unescape(a[1])), `链接协议不安全：${a[1]}`);
    assert.match(a[2], /target="_blank"/, '外链应当新窗口打开');
    assert.match(a[2], /rel="noopener noreferrer"/, '外部来源要带 noreferrer');
    assert.ok(!/<script/i.test(h), '分片里出现了 script');
    assert.ok(!/\son\w+=/i.test(h), '分片里出现了内联事件处理器');
  }
});

test('向下箭头的悬停提示是「你滚」，无障碍名字仍然是功能描述', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const btn = html.match(/<button class="tl-more tl-more-down"[^>]*>/);
  assert.ok(btn, '找不到向下箭头');
  assert.match(html, /tl-more-down[\s\S]*?class="control-tooltip"[^>]*>你滚<\/span>/, '悬停提示不是「你滚」');
  assert.match(btn[0], /aria-label="浏览更早的动态"/, '无障碍名字不该被替换成玩笑文案');
  // 其余控件不动
  assert.match(html.match(/<button class="tl-more tl-more-prev"[^>]*>/)[0], /aria-label="上一个类型"/);
  assert.match(html, /tl-more-up[\s\S]*?class="control-tooltip"[^>]*>你滚<\/span>/);
});

test('序号整串顺时针旋转 90°，贴着线且不占正文', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const css = html.slice(html.indexOf('.tl-idx{'), html.indexOf('.tl-idx:empty'));
  assert.match(css, /transform:rotate\(90deg\)/, '序号没有整串旋转 90°');
  assert.match(css, /display:flex/, '缺少零尺寸锚点（flex 居中），四位数会左右漂');
  assert.match(css, /width:0/, '锚点不是零宽，数字宽度会带着位置一起变');
  assert.match(css, /left:11px/, '序号没有贴紧分割线');
  // 旋转靠 transform，不能改成 writing-mode（那会把每位数字竖排）
  assert.ok(!/writing-mode/.test(css), '逐位竖排不是要的效果');
});

test('浮窗头部一行：日期带上时分也不许折行（曾把「观影」拆成观/影）', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const start = html.indexOf('.tl-pop-k{');
  assert.ok(start > 0, '找不到浮窗头部样式');
  const block = html.slice(start, html.indexOf('.tl-pop-k b{', start));
  assert.match(block, /flex-wrap:nowrap/, '头部行允许折行，类型名会被压成竖排');
  /* 光 nowrap 不够：flex 默认还会把每个片段压到内容宽度以下，照样在片段内部折行。 */
  const kids = html.match(/\.tl-pop-k > \*\{[^}]*\}/);
  assert.ok(kids, '缺少「子项不许压窄」的规则');
  assert.match(kids[0], /flex:none/, '子项仍可被压窄，日期会折成两行');
  assert.match(kids[0], /white-space:nowrap/, '子项内部仍会折行');
  /* 带封面的卡片宽度比别家少一截，靠借回 6px（封面左缘是渐隐透明区）才装得下。 */
  assert.match(html, /\.tl-pop\.has-cv \.tl-pop-k\{margin-right:-6px\}/, '带封面的头部行没有借回那 6px');
});

test('浮窗头部一行：日期带上时分也不许折行（曾把「观影」拆成观/影）', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const start = html.indexOf('.tl-pop-k{');
  assert.ok(start > 0, '找不到浮窗头部样式');
  const block = html.slice(start, html.indexOf('.tl-pop-k b{', start));
  assert.match(block, /flex-wrap:nowrap/, '头部行允许折行，类型名会被压成竖排');
  /* 光 nowrap 不够：flex 默认还会把每个片段压到内容宽度以下，照样在片段内部折行。 */
  const kids = html.match(/\.tl-pop-k > \*\{[^}]*\}/);
  assert.ok(kids, '缺少「子项不许压窄」的规则');
  assert.match(kids[0], /flex:none/, '子项仍可被压窄，日期会折成两行');
  assert.match(kids[0], /white-space:nowrap/, '子项内部仍会折行');
  /* 带封面的卡片宽度比别家少一截，靠借回 6px（封面左缘是渐隐透明区）才装得下。 */
  assert.match(html, /\.tl-pop\.has-cv \.tl-pop-k\{margin-right:-6px\}/, '带封面的头部行没有借回那 6px');
});

test('序号只在滚动过之后才出现：首屏与刚切进来的类型都先空着', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const script = html.slice(html.indexOf('var ORDER'));
  assert.match(script, /var idxOn = false;/, '缺少「是否已经滚动过」的标记');
  /* 画序号时两个条件都要看：首屏态、以及有没有滚动过。 */
  const paint = script.slice(script.indexOf('function paintIndex('), script.indexOf('function commit('));
  assert.match(paint, /initMode \|\| !idxOn/, 'paintIndex 没有同时看首屏态与滚动标记');
  assert.match(paint, /\? '' : String\(base \+ i \+ 1\)/, '序号没有在未滚动时留空');
  /* 推进/回退都算「滚动过」 */
  for (const fn of ['older', 'newer']) {
    const body = script.slice(script.indexOf('function ' + fn + '('), script.indexOf('function ' + (fn === 'older' ? 'newer' : 'reset') + '('));
    assert.match(body, /idxOn = true;/, `${fn} 没有把序号亮出来`);
    // 位置没变就别亮：闸门仍在最前面
    assert.ok(body.indexOf('if (!can') < body.indexOf('idxOn = true;'), `${fn} 的顺序不对：先亮序号再判断能不能滚`);
  }
  /* 重置与换类型把它收起来 */
  assert.match(script.slice(script.indexOf('function reset('), script.indexOf('function syncArrows(')), /idxOn = false;/,
    '重置后序号没有收起来');
  assert.match(script.slice(script.indexOf('function switchKind('), script.indexOf('function blurList(')), /idxOn = false;/,
    '切换类型后序号没有收起来');
});

test('序号只在滚动过之后才出现：首屏与刚切进来的类型都先空着', { skip }, () => {
  const html = fs.readFileSync(IDX, 'utf8');
  const script = html.slice(html.indexOf('var ORDER'));
  assert.match(script, /var idxOn = false;/, '缺少「是否已经滚动过」的标记');
  /* 画序号时两个条件都要看：首屏态、以及有没有滚动过。 */
  const paint = script.slice(script.indexOf('function paintIndex('), script.indexOf('function commit('));
  assert.match(paint, /initMode \|\| !idxOn/, 'paintIndex 没有同时看首屏态与滚动标记');
  assert.match(paint, /\? '' : String\(base \+ i \+ 1\)/, '序号没有在未滚动时留空');
  /* 推进/回退都算「滚动过」 */
  for (const fn of ['older', 'newer']) {
    const body = script.slice(script.indexOf('function ' + fn + '('), script.indexOf('function ' + (fn === 'older' ? 'newer' : 'reset') + '('));
    assert.match(body, /idxOn = true;/, `${fn} 没有把序号亮出来`);
    // 位置没变就别亮：闸门仍在最前面
    assert.ok(body.indexOf('if (!can') < body.indexOf('idxOn = true;'), `${fn} 的顺序不对：先亮序号再判断能不能滚`);
  }
  /* 重置与换类型把它收起来 */
  assert.match(script.slice(script.indexOf('function reset('), script.indexOf('function syncArrows(')), /idxOn = false;/,
    '重置后序号没有收起来');
  assert.match(script.slice(script.indexOf('function switchKind('), script.indexOf('function blurList(')), /idxOn = false;/,
    '切换类型后序号没有收起来');
});
