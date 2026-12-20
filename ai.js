export function translationPayload(question) {
  return {
    stem: String(question.stem ?? ''),
    options: (question.options || []).map(option => ({ key: String(option.key), text: String(option.text ?? '') }))
  };
}

export async function translateQuestion(question, config, fetchImpl = fetch) {
  const endpoint = String(config?.endpoint ?? '').trim();
  const model = String(config?.model ?? '').trim();
  const apiKey = String(config?.apiKey ?? '').trim();
  if (!endpoint || !model || !apiKey) throw new Error('请先在设置中填写接口地址、模型名称和 API Key。');
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('接口地址不是有效的 URL。'); }
  if (url.protocol !== 'https:') throw new Error('AI 接口必须使用 HTTPS。');
  const source = translationPayload(question);
  const response = await fetchImpl(endpoint, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model, temperature: 0.2, response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: 'Translate the supplied English question stem and answer options into natural Simplified Chinese. Return only a JSON object with keys "stem" (string) and "options" (object mapping each supplied option key to a Chinese translation string). Preserve meaning, names, and numbers. Do not solve the question. Do not add answers or explanations.' },
        { role: 'user', content: JSON.stringify(source) }
      ]
    })
  });
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).error?.message || ''; } catch { /* response may not be JSON */ }
    const error = new Error(`AI 服务返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
    error.status = response.status;
    throw error;
  }
  const envelope = await response.json();
  let content = envelope?.choices?.[0]?.message?.content;
  if (Array.isArray(content)) content = content.map(part => part.text || '').join('');
  let result;
  try {
    let text = content;
    if (typeof text === 'string') text = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    result = typeof text === 'string' ? JSON.parse(text) : text;
  } catch { throw new Error('AI 返回内容不是有效 JSON，请检查所选模型是否支持 JSON 输出。'); }
  if (!result || typeof result.stem !== 'string' || !result.stem.trim() || !result.options || typeof result.options !== 'object' || Array.isArray(result.options)) {
    throw new Error('AI 返回字段不完整，需要 stem 字符串和 options 对象。');
  }
  const pick = key => result.options[key] ?? result.options[key.toLowerCase()]
    ?? Object.entries(result.options).find(([k]) => k.toUpperCase() === key)?.[1];
  const options = {};
  for (const option of source.options) {
    const key = option.key;
    // 空文本选项（纯符号或图片占位）无需翻译，直接保留原文
    if (!option.text.trim()) { options[key] = option.text; continue; }
    const value = pick(key);
    if (typeof value !== 'string' || !value.trim()) throw new Error(`AI 没有返回选项 ${key} 的翻译。`);
    options[key] = value.trim();
  }
  return { stem: result.stem.trim(), options, updatedAt: Date.now() };
}

// 网络抖动、限流（429）与服务端临时错误（5xx）值得自动重试；配置错误、Key 无效、余额不足等直接报错。
export function isRetryableAiError(error) {
  const status = Number(error?.status ?? 0);
  if (status === 429 || status >= 500) return true;
  return error?.name === 'TypeError';
}
