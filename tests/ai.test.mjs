import test from 'node:test';
import assert from 'node:assert/strict';
import { translateQuestion, translationPayload } from '../ai.js';

const config = { endpoint: 'https://ai.example/v1/chat/completions', model: 'test-model', apiKey: 'test-secret' };
const question = { stem: 'Hello?', options: [{ key: 'A', text: 'World' }], answer: ['A'], explanation: 'private explanation' };

test('translation payload excludes answers and explanations', () => {
  assert.deepEqual(translationPayload(question), { stem: 'Hello?', options: [{ key: 'A', text: 'World' }] });
});

test('default AI provider uses official DeepSeek endpoint and model; key is never part of synced data', async () => {
  const { DEFAULT_SECRETS, DEFAULT_DATA } = await import('../store.js');
  assert.equal(DEFAULT_SECRETS.ai.endpoint, 'https://api.deepseek.com/chat/completions');
  assert.equal(DEFAULT_SECRETS.ai.model, 'deepseek-chat');
  assert.equal(DEFAULT_SECRETS.ai.apiKey, '');
  // 可同步的数据默认值里不含任何 AI 配置或密钥
  assert.deepEqual(DEFAULT_DATA.settings, { theme: 'auto', sound: true, shuffleOptions: true });
  assert.ok(!JSON.stringify(DEFAULT_DATA).includes('apiKey'));
});

test('translation calls OpenAI-compatible chat endpoint and validates translated fields', async () => {
  let request;
  const translated = await translateQuestion(question, config, async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ stem: '你好？', options: { A: '世界' } }) } }] }) };
  });
  assert.equal(request.url, config.endpoint);
  assert.equal(request.options.headers.Authorization, 'Bearer test-secret');
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, 'test-model');
  assert.equal(body.messages[1].content.includes('private explanation'), false);
  assert.deepEqual(translated.options, { A: '世界' });
  assert.ok(translated.updatedAt > 0);
});

test('translation requires complete config, HTTPS and every option', async () => {
  await assert.rejects(() => translateQuestion(question, {}, async () => {}), /填写接口地址/);
  await assert.rejects(() => translateQuestion(question, { ...config, endpoint: 'http://ai.example/api' }, async () => {}), /HTTPS/);
  await assert.rejects(() => translateQuestion(question, config, async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"stem":"你好","options":{}}' } }] }) })), /选项 A/);
});

test('retry classifier only retries transient failures', async () => {
  const { isRetryableAiError } = await import('../ai.js');
  const httpError = status => Object.assign(new Error(`AI 服务返回 HTTP ${status}`), { status });
  assert.equal(isRetryableAiError(httpError(429)), true);
  assert.equal(isRetryableAiError(httpError(500)), true);
  assert.equal(isRetryableAiError(httpError(503)), true);
  assert.equal(isRetryableAiError(Object.assign(new TypeError('Failed to fetch'))), true);
  assert.equal(isRetryableAiError(httpError(401)), false);
  assert.equal(isRetryableAiError(httpError(402)), false);
  assert.equal(isRetryableAiError(new Error('AI 返回字段不完整')), false);
});

test('HTTP failures keep the status code for retry decisions', async () => {
  await assert.rejects(
    () => translateQuestion(question, config, async () => ({ ok: false, status: 429, json: async () => ({ error: { message: 'rate limited' } }) })),
    err => err.status === 429 && /HTTP 429/.test(err.message)
  );
});

test('fenced JSON, lowercase option keys and empty option placeholders are tolerated', async () => {
  const q2 = {
    stem: 'Match the pictures.',
    options: [{ key: 'A', text: '' }, { key: 'B', text: 'Apple' }]
  };
  const payload = { stem: '匹配图片。', options: { b: '苹果' } };
  const fenced = '```json\n' + JSON.stringify(payload) + '\n```';
  const translated = await translateQuestion(q2, config, async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: fenced } }] }) }));
  assert.equal(translated.stem, '匹配图片。');
  assert.deepEqual(translated.options, { A: '', B: '苹果' });
});
