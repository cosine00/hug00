/**
 * 复刻 Hugo 的「文件名 / slug → URL 段」规则。
 *
 * 为什么需要它
 * ────────────
 * config.toml 里 `posts = "/posts/:slug/"`，文章的 URL 由 Hugo 在构建时算出来。
 * 任何在 Hugo 之外手拼 `/posts/${slug}/` 的地方（目前是 build-heatmap.mjs），
 * 只要 slug 里出现大写、空格或符号，就会拼出一条线上并不存在的地址：
 *
 *   slug: Jensen-Huang        → Hugo 生成 /posts/jensen-huang/    手拼 /posts/Jensen-Huang/
 *   slug: roll-back- to-xxx   → Hugo 生成 /posts/roll-back-to-xxx/ 手拼 /posts/roll-back- to-xxx/
 *   slug: travel-to-Zhuhai&Macau → Hugo 生成 /posts/travel-to-zhuhaimacau/
 *
 * 本地是 Windows（大小写不敏感、且空格路径多半也能点开），看不出来；
 * Vercel 是 Linux，大小写敏感，于是 404。
 *
 * 规则（照 Hugo 的 urlize 实测反推，见 tests/hugo-path.test.mjs 的用例）
 * ──────────────────────────────────────────────────────────────
 *   1. 转小写（大小写一律压平）
 *   2. 空白 → 「-」
 *   3. 除「字母 / 数字 / -」之外的字符直接丢弃（& + 《》 , 等）
 *   4. 连续「-」合并成一个，去掉首尾「-」
 *   5. 汉字原样保留（config.toml 里 hasCJKLanguage = true）
 */

/** Hugo 从文件名里剥掉的日期前缀：`2026-11-24 ` 或 `2026-11-24-` */
const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}[-_\s]+/;

/** 把任意字符串压成 Hugo 风格的 URL 段 */
export function urlize(input) {
  return String(input ?? '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^\p{Letter}\p{Number}-]+/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * 一篇文章的 URL 段：front matter 有 slug 就用 slug，没有就用文件名（剥掉日期前缀）。
 * @param {string} fileName  content/posts 下的文件名，如 `2026-11-24 适才相戏耳.md`
 * @param {string} [slug]    front matter 里的 slug（已去掉引号）
 */
export function postSlug(fileName, slug) {
  const s = String(slug ?? '').trim();
  if (s) return urlize(s);
  return urlize(String(fileName).replace(/\.md$/i, '').replace(DATE_PREFIX, ''));
}

/** 一篇文章的站内地址，与 config.toml 的 `posts = "/posts/:slug/"` 对齐 */
export function postURL(fileName, slug) {
  return `/posts/${postSlug(fileName, slug)}/`;
}
