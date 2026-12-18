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
