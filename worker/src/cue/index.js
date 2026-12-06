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
import { cancelRun, createOptimizeRun, getRun, listRuns, stepRun } from './optimize.js';
import {
  deleteRecording,
  getRecording,
  getTranscript,
  listRecordings,
  listTranscripts,
  updateRecording,
} from './recordings.js';
import { confirmVersion, createVersion } from './versions.js';
import { createSummary, getSummary, listSummaries, stepSummary } from './summary.js';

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

  // POST /api/cue/recordings/:id/versions —— 人工新建版本（永不原地修改）
  if (parts.length === 3 && parts[0] === 'recordings' && parts[2] === 'versions') {
    if (method !== 'POST') {
      return fail(405, 'method_not_allowed', '新建版本只接受 POST；改已有版本请基于它另存一版');
    }
    return createVersion(request, env, decodeURIComponent(parts[1]));
  }

  // GET /api/cue/recordings/:id/runs —— 最近一次优化任务（刷新后接上进度）
  if (parts.length === 3 && parts[0] === 'recordings' && parts[2] === 'runs') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '任务查询只接受 GET');
    return listRuns(env, decodeURIComponent(parts[1]));
  }

  // POST /api/cue/recordings/:id/optimize —— 建 AI 优化任务（同录音只允许一个在跑）
  if (parts.length === 3 && parts[0] === 'recordings' && parts[2] === 'optimize') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', '跑优化只接受 POST');
    return createOptimizeRun(request, env, decodeURIComponent(parts[1]));
  }

  // POST /api/cue/recordings/:id/summary —— 建一次总结（只接受已确认的正式文稿）
  if (parts.length === 3 && parts[0] === 'recordings' && parts[2] === 'summary') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', '生成总结只接受 POST');
    return createSummary(request, env, decodeURIComponent(parts[1]));
  }

  // GET /api/cue/recordings/:id/summaries —— 总结历史（新的在前）
  if (parts.length === 3 && parts[0] === 'recordings' && parts[2] === 'summaries') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '总结历史只接受 GET');
    return listSummaries(env, decodeURIComponent(parts[1]));
  }

  // /api/cue/summaries/:id —— 一份总结
  if (parts.length === 2 && parts[0] === 'summaries') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '总结只读；要重做请新建一次');
    return getSummary(env, decodeURIComponent(parts[1]));
  }

  // POST /api/cue/summaries/:id/step —— 跑（或重试）这一次总结
  if (parts.length === 3 && parts[0] === 'summaries' && parts[2] === 'step') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', '跑总结只接受 POST');
    return stepSummary(request, env, decodeURIComponent(parts[1]));
  }

  // /api/cue/runs/:id —— 任务进度
  if (parts.length === 2 && parts[0] === 'runs') {
    if (method !== 'GET') return fail(405, 'method_not_allowed', '任务进度只接受 GET');
    return getRun(env, decodeURIComponent(parts[1]));
  }

  // /api/cue/runs/:id/step —— 跑下一段（可带 {retry:true} 把被拦的段放回待办）
  if (parts.length === 3 && parts[0] === 'runs' && parts[2] === 'step') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', '推进任务只接受 POST');
    return stepRun(request, env, decodeURIComponent(parts[1]));
  }

  // /api/cue/runs/:id/cancel —— 取消，中间结果保留但永不拼成版本
  if (parts.length === 3 && parts[0] === 'runs' && parts[2] === 'cancel') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', '取消任务只接受 POST');
    return cancelRun(request, env, decodeURIComponent(parts[1]));
  }

  // GET /api/cue/transcripts/:id   —— 单版本全文
  if (parts.length === 2 && parts[0] === 'transcripts') {
    if (method !== 'GET') {
      return fail(405, 'method_not_allowed', '文稿只能读，不能改；要改请基于它另存新版本');
    }
    return getTranscript(env, decodeURIComponent(parts[1]));
  }

  // POST /api/cue/versions/:id/confirm —— 确认这一版为正式文稿
  if (parts.length === 3 && parts[0] === 'versions' && parts[2] === 'confirm') {
    if (method !== 'POST') return fail(405, 'method_not_allowed', '确认只接受 POST');
    return confirmVersion(request, env, decodeURIComponent(parts[1]));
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
