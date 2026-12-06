/**
 * Cue Studio 的二级路由。
 *
 * 这里收到的每个请求都已经过 adminGate（除了 /api/cue/imports/text，它走设备令牌，
 * 在最外层就被分走了）。所以本文件不做认证，只管「这条路径该由谁处理」。
 *
 * 为什么用前缀 + 二级拆分，而不是在 worker/src/index.js 里继续写 if：
 * Cue 的接口会一路长到二十几个（录音、文稿、任务、提示词、模型），全塞进主路由会让
 * 那个文件从「一屏能看完」变成「要翻三屏」。前缀分流只加两行，之后都长在这里。
 */

import { fail } from '../util.js';
import { importDraft } from './drafts.js';
import {
  createImportToken,
  listImportTokens,
  revokeImportToken,
} from './imports.js';
import {
  deleteRecording,
  getRecording,
  getTranscript,
  listRecordings,
  listTranscripts,
  updateRecording,
} from './recordings.js';

export async function handleCue(request, env, url) {
  const path = url.pathname.replace(/\/+$/, '');
  const rest = path.replace(/^\/api\/cue\/?/, '');
  const parts = rest ? rest.split('/') : [];
  const method = request.method;

  // GET /api/cue/recordings?q=&limit=&offset=&status=
  if (parts.length === 1 && parts[0] === 'recordings') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '录音列表只接受 GET');
    return listRecordings(env, url);
  }

  // POST /api/cue/recordings/from-draft —— Beta 草稿「转为 AI 录音文稿」
  // 必须排在 /recordings/:id 前面：否则会被当成 id 叫 "from-draft" 的录音去查/改/删。
  if (parts.length === 2 && parts[0] === 'recordings' && parts[1] === 'from-draft') {
    return importDraft(request, env);
  }

  // /api/cue/recordings/:id
  if (parts.length === 2 && parts[0] === 'recordings') {
    const id = decodeURIComponent(parts[1]);
    if (method === 'GET') return getRecording(env, id);
    if (method === 'PATCH') return updateRecording(request, env, id);
    if (method === 'DELETE') return deleteRecording(env, id);
    return fail(405, 'method_not_allowed', '这条路径只接受 GET / PATCH / DELETE');
  }

  // GET /api/cue/recordings/:id/transcripts
  if (parts.length === 3 && parts[0] === 'recordings' && parts[2] === 'transcripts') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '文稿版本列表只接受 GET');
    return listTranscripts(env, decodeURIComponent(parts[1]));
  }

  // GET /api/cue/transcripts/:id   —— 单版本全文
  if (parts.length === 2 && parts[0] === 'transcripts') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '文稿只接受 GET');
    return getTranscript(env, decodeURIComponent(parts[1]));
  }

  // 设备令牌：列表 / 生成 / 撤销
  if (parts.length === 1 && parts[0] === 'import-tokens') {
    if (method === 'GET') return listImportTokens(env);
    if (method === 'POST') return createImportToken(request, env);
    return fail(405, 'method_not_allowed', '设备令牌只接受 GET 和 POST');
  }

  if (parts.length === 2 && parts[0] === 'import-tokens') {
    if (method === 'DELETE') return revokeImportToken(env, decodeURIComponent(parts[1]));
    return fail(405, 'method_not_allowed', '撤销设备令牌只接受 DELETE');
  }

  return fail(404, 'not_found', 'Cue Studio 没有这个接口');
}
