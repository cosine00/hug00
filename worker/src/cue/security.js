/**
 * Cue Studio 的安全与边界。
 *
 * 只有三件事，集中放一处，免得散在各模块里各写一遍口径：
 *   1. 设备令牌的生成与摘要（只存 sha256，不存令牌本身）；
 *   2. 转写正文的规范化与长度上限（超限一律报错，绝不截断）；
 *   3. 文本指纹（幂等判断用）。
 *
 * 为什么令牌不做成 wrangler secret
 * ──────────────────────────────
 * 快捷指令跑在手机上。如果令牌只能靠 `wrangler secret put` 换，换手机、多加一台
 * 设备都要开电脑、改配置、重新部署。改成「在 Beta 页面点一下生成、显示一次、随时
 * 撤销」，多设备是零成本，而且 last_used_at 能看出哪台还在用。
 *
 * 为什么上限不做成「截断后继续」
 * ────────────────────────────
 * 录音转写被砍掉后半段，是最坏的一种静默错误：导入成功、界面正常、总结用的是残稿，
 * 而人根本看不出来。所以宁可 413 失败，让用户知道要做什么。
 */

import { randomHex, sha256 } from '../util.js';

/** 设备令牌前缀，方便在日志/界面上和人眼区分。 */
export const TOKEN_PREFIX = 'cue_';
const TOKEN_BYTES = 24; // → 48 位十六进制，约 192 bit

/**
 * 单份转写的字符上限。
 *
 * 为什么是 20 万：D1 对单行有大小限制（SQLite 单值上限约 1MB，D1 还会更严），
 * 20 万中文字符 UTF-8 约 600KB，留足余量。这个数在阶段 1 用真实长文实测后会再调，
 * 调整时同步改前端提示文案。
 */
export const MAX_TRANSCRIPT_CHARS = 200000;

/** 单次请求体上限（JSON 转义后可能膨胀，比正文上限宽出一圈）。 */
export const MAX_IMPORT_BODY_BYTES = 800000;

/** 标题上限：文件名可能很长，但标题不该进数据库当一篇文章。 */
export const MAX_TITLE_CHARS = 200;

/** 生成一枚设备令牌，返回明文。**只在生成那一刻出现一次，之后无法再取回。** */
export function generateToken() {
  return TOKEN_PREFIX + randomHex(TOKEN_BYTES);
}

/** 令牌摘要。进库的永远是它。 */
export async function hashToken(token) {
  return sha256(`cue-token|${String(token || '')}`);
}

/**
 * 把正文整理成「可逐字比对」的形态。
 *
 * 只做三件无损的事：去掉 BOM、统一 CRLF/CR 为 LF、去掉首尾空白。
 * 不做的事（很重要）：不合并空行、不补标点、不删口水词、不 trim 行内空格 ——
 * 这些都是「优化」环节的职责，原始文稿必须保持原样。
 */
export function normalizeTranscript(input) {
  return String(input || '')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/^\s+|\s+$/g, '');
}

/** 正文指纹：入库、去重、追溯都用它。 */
export async function transcriptHash(text) {
  return sha256(`cue-raw|${String(text || '')}`);
}

/**
 * 客户端没给 importId 时的兜底幂等键。
 *
 * 用「来源 + 正文」算：同一份 TXT 反复分享，算出来的是同一个值，不会长出多条。
 * 不掺时间戳 —— 掺了就完全不幂等，快捷指令重试一次就多一条。
 */
export async function fallbackImportId(sourceApp, text) {
  const digest = await sha256(`cue-import|${String(sourceApp || '')}|${String(text || '')}`);
  return `auto-${digest.slice(0, 40)}`;
}

/** 录音/文稿 ID。前缀是给人看的，调试时一眼能分清是哪种记录。 */
export function recordingId() {
  return `cr-${crypto.randomUUID()}`;
}

export function transcriptId() {
  return `ct-${crypto.randomUUID()}`;
}
