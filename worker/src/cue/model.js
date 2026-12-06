/**
 * DeepSeek 的一次调用。
 *
 * 为什么单独抽出来：阶段 2 的「优化」和阶段 3 的「总结」打的是同一个接口、
 * 同一套错误映射（401/402/400 致命，429/超时/断网可重试），只是 max_tokens、
 * 超时、提示词不同。写两遍的唯一结果是两边对错误码的解释慢慢跑偏。
 *
 * 返回结构化结果、不抛异常：调用方要把「哪一类失败」写进自己的账本
 * （分段表 or 总结表），而不是让异常直接冒到 HTTP 层。
 *
 * fatal=true 表示配置或账户层面的问题，重试没有意义，整个任务停下来。
 */

const ENDPOINT = 'https://api.deepseek.com/chat/completions';

/** 整理与总结都是确定性任务，温度要低：越高越容易自作主张。 */
const DEFAULT_TEMPERATURE = 0.2;

export async function callDeepSeek(env, { model, messages, maxTokens, timeoutMs, temperature }) {
  const apiKey = String(env.DEEPSEEK_API_KEY || '').trim();
  if (!apiKey) {
    return { ok: false, kind: 'config', fatal: true, message: '还没配 DEEPSEEK_API_KEY（wrangler secret put）' };
  }

  const limitMs = Number(timeoutMs) || 90000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);

  let response;
  try {
    response = await fetch(ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: temperature == null ? DEFAULT_TEMPERATURE : temperature,
        max_tokens: Number(maxTokens) || 4000,
        stream: false,
        // 整理/总结是确定性任务，不要思考链：既省钱，温度也才真正生效
        thinking: { type: 'disabled' },
        response_format: { type: 'json_object' },
      }),
    });
  } catch (error) {
    clearTimeout(timer);
    if (error && error.name === 'AbortError') {
      return {
        ok: false,
        kind: 'timeout',
        fatal: false,
        message: `等了 ${Math.round(limitMs / 1000)} 秒没有回音，上游拥塞或输入太长`,
      };
    }
    return { ok: false, kind: 'network', fatal: false, message: '连不上 DeepSeek，先检查网络再重试' };
  }
  clearTimeout(timer);

  const payload = await response.json().catch(() => null);

  if (!response.ok) {
    const detail = String(
      (payload && payload.error && payload.error.message) || (payload && payload.message) || ''
    ).slice(0, 160);
    if (response.status === 401 || response.status === 403) {
      return { ok: false, kind: 'auth', fatal: true, message: 'DeepSeek 密钥无效或没权限' };
    }
    if (response.status === 402) {
      return { ok: false, kind: 'balance', fatal: true, message: 'DeepSeek 余额不足' };
    }
    if (response.status === 400) {
      return { ok: false, kind: 'bad_request', fatal: true, message: `DeepSeek 拒绝了请求：${detail || '参数有问题'}` };
    }
    if (response.status === 429) {
      return { ok: false, kind: 'busy', fatal: false, message: 'DeepSeek 排队了，过一会儿再试' };
    }
    return { ok: false, kind: 'upstream', fatal: false, message: `上游返回 ${response.status}${detail ? '：' + detail : ''}` };
  }

  const choice = payload && Array.isArray(payload.choices) ? payload.choices[0] : null;
  const content = choice && choice.message && typeof choice.message.content === 'string' ? choice.message.content : '';
  const usage = (payload && payload.usage) || {};

  if (!content.trim()) {
    return { ok: false, kind: 'empty', fatal: false, message: '模型这次没返回内容' };
  }
  if (choice && choice.finish_reason === 'length') {
    return {
      ok: false,
      kind: 'truncated',
      fatal: false,
      // 半截内容照样带回去：失败也要能看清模型写到哪、被切在什么地方
      content,
      tokensIn: Number(usage.prompt_tokens || 0),
      tokensOut: Number(usage.completion_tokens || 0),
      finishReason: 'length',
      message: `结果被 ${Number(maxTokens) || 4000} token 上限截断，没有完整产出`,
    };
  }

  return {
    ok: true,
    content,
    tokensIn: Number(usage.prompt_tokens || 0),
    tokensOut: Number(usage.completion_tokens || 0),
    finishReason: String((choice && choice.finish_reason) || ''),
  };
}
