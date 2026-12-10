/**
 * 文章的站内地址：手拼 `/posts/${slug}/` 拼错过一次，这里把它钉死。
 *
 * 起因：热力图里点「适才相戏耳」404。那篇的 slug 是 `Jensen-Huang`，
 * Hugo 生成的是 /posts/jensen-huang/，但 build-heatmap.mjs 直接拿 slug 拼 URL，
 * 线上（Linux，大小写敏感）就成了 /posts/Jensen-Huang/ → 404。
 *
 * 钉住三件事：
 *   1. urlize 的规则（大小写、空格、符号、汉字）与 Hugo 实测结果一致；
 *   2. 没有 slug 的文章按「文件名剥掉日期前缀」取值；
 *   3. 库里每一篇文章算出来的地址，都能在 public/posts 下找到同名目录
 *      （public 没构建就跳过，不让测试依赖构建）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { urlize, postSlug, postURL } from '../scripts/lib/hugo-path.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const POSTS = path.join(ROOT, 'content', 'posts');
const BUILT = path.join(ROOT, 'public', 'posts');

test('urlize：大小写压平', () => {
  assert.equal(urlize('Jensen-Huang'), 'jensen-huang');
  assert.equal(urlize('AppleCare+'), 'applecare');
  assert.equal(urlize('A-chu'), 'a-chu');
});

test('urlize：空格变连字符，且与相邻连字符合并', () => {
  assert.equal(urlize('roll-back- to-previous-version'), 'roll-back-to-previous-version');
  assert.equal(urlize(' hello  hugo '), 'hello-hugo');
});

test('urlize：符号直接丢弃，# 和 & 不会变成连字符', () => {
  assert.equal(urlize('travel-to-Zhuhai&Macau'), 'travel-to-zhuhaimacau');
  assert.equal(urlize('《被讨厌的勇气》'), '被讨厌的勇气');
});

test('urlize：汉字原样保留（hasCJKLanguage = true）', () => {
  assert.equal(urlize('临时换行测试'), '临时换行测试');
  assert.equal(urlize('在Obsidian中写Hugo博客发布'), '在obsidian中写hugo博客发布');
});

test('postSlug：有 slug 用 slug，没有就剥掉文件名的日期前缀', () => {
  assert.equal(postSlug('2026-11-24 适才相戏耳.md', 'Jensen-Huang'), 'jensen-huang');
  assert.equal(postSlug('2026-11-24 适才相戏耳.md', ''), '适才相戏耳');
  assert.equal(postSlug('2023-02-24 WIN平台开机自启动设置.md'), 'win平台开机自启动设置');
  assert.equal(postSlug('2023-01-01 Hello,Hugo.md'), 'hellohugo');
});

test('postURL：与 config.toml 的 posts = "/posts/:slug/" 一致', () => {
  assert.equal(postURL('2026-11-24 适才相戏耳.md', 'Jensen-Huang'), '/posts/jensen-huang/');
});

test('库里每篇文章的地址都能对上构建产物（public 存在时）', () => {
  if (!fs.existsSync(BUILT)) return; // 没构建过就跳过，不制造假失败
  const dirs = new Set(fs.readdirSync(BUILT));
  const broken = [];

  for (const name of fs.readdirSync(POSTS)) {
    if (!name.endsWith('.md') || name.startsWith('_')) continue; // _index.md 是 section 首页
    const raw = fs.readFileSync(path.join(POSTS, name), 'utf8');
    const cut = raw.indexOf('\n---', 3);
    const head = cut < 0 ? raw : raw.slice(0, cut + 4);
    if (/^draft:\s*["']?true/m.test(head)) continue;

    const m = head.match(/^slug:\s*(.+)$/m);
    const slug = m ? m[1].trim().replace(/^["']|["']$/g, '') : '';
    const seg = postSlug(name, slug);
    if (!dirs.has(seg)) broken.push(`${name} → /posts/${seg}/`);
  }

  assert.deepEqual(broken, [], '这些文章算出来的地址在 public/posts 里没有对应目录：\n' + broken.join('\n'));
});

test('热力图明细里的文章地址逐条能打开（public 存在时）', () => {
  if (!fs.existsSync(BUILT)) return;
  const file = path.join(ROOT, 'static', 'heatmap-days.json');
  if (!fs.existsSync(file)) return;

  const dirs = new Set(fs.readdirSync(BUILT));
  const days = JSON.parse(fs.readFileSync(file, 'utf8'));
  const broken = [];

  for (const [date, list] of Object.entries(days)) {
    for (const e of list) {
      if (e.k !== 'post') continue;
      const seg = String(e.u || '').split('/')[2];
      if (!dirs.has(seg)) broken.push(`${date} ${e.n} → ${e.u}`);
    }
  }

  assert.deepEqual(broken, [], '热力图里这些文章点进去会 404：\n' + broken.join('\n'));
});
