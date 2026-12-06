import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

const chatJson = (res) => sendJson(res, {
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

test('path reader supports bracket indexes in endpoint readPath', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { data: [{ embedding: [1, 2] }] }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].embed = { readPath: '$.data[0].embedding' };
  const llm = createLLM(config);
  const result = await llm.embed({ model: 'chat-1', input: 'x' });
  assert.deepEqual(result.vectors, [[1, 2]]);
});

test('ids may contain slash and colon; exact declared ids win over provider prefixes', async (t) => {
  const mock = await startMock(({ res }) => chatJson(res));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [
      { id: 'anthropic', interfaceType: 'openai-chat-completions', baseUrl: mock.url, apiKey: 'k' },
      { id: 'p', interfaceType: 'openai-chat-completions', baseUrl: mock.url, apiKey: 'k' },
      { id: 'gateway/openai', interfaceType: 'openai-chat-completions', baseUrl: mock.url, apiKey: 'k' },
    ],
    families: [
      { id: 'a', match: ['a-'], provider: 'anthropic' },
      { id: 'p', match: ['p-'], provider: 'p' },
      { id: 'g', match: ['gw-'], provider: 'gateway/openai' },
    ],
    models: [
      { id: 'anthropic/claude', provider: 'p', family: 'p', upstream: 'remote/claude' },
      { id: 'llama3.2:7b', provider: 'p', family: 'p', upstream: 'llama3.2:7b' },
      { id: 'gw-model', provider: 'gateway/openai', family: 'g' },
    ],
  };
  const llm = createLLM(config);

  await llm.chat({ model: 'anthropic/claude', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.model, 'remote/claude');
  assert.equal(llm.model('anthropic/claude').id, 'anthropic/claude');

  await llm.chat({ model: 'llama3.2:7b', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.model, 'llama3.2:7b');

  await llm.chat({ model: 'gateway/openai/gw-model', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.model, 'gw-model');
  assert.equal(llm.model('gateway/openai/gw-model').id, 'gw-model');
});

test('provider views include family-level configuration errors', () => {
  const config = {
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-responses', baseUrl: 'http://127.0.0.1:1' }],
    families: [{
      id: 'f',
      match: ['r-'],
      provider: 'p',
      fieldMap: { topP: 'messages' },
    }],
  };
  const llm = createLLM(config);
  const provider = llm.providers()[0];
  assert.equal(provider.state, 'error');
  assert.ok(provider.diagnostics.some((item) => item.path.includes('families[f]')));
});

test('empty provider.path and model.upstream are configuration errors', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].path = '  ';
  config.models = [{ id: 'chat-1', provider: 'mock-chat', family: 'chat', upstream: ' ' }];
  const llm = createLLM(config);
  const diagnostics = llm.validate();
  assert.ok(diagnostics.some((item) => item.severity === 'error' && item.path === 'providers[0].path'));
  assert.ok(diagnostics.some((item) => item.severity === 'error' && item.path.includes('upstream')));
});

test('unsupported capability declarations stay valid until a request uses them', async () => {
  const config = {
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-responses', baseUrl: 'http://127.0.0.1:1' }],
    families: [{
      id: 'f',
      match: ['r-'],
      provider: 'p',
      capabilities: { thinking: ['enabled'], thinkingStyle: 'effort_only' },
    }],
  };
  const llm = createLLM(config);
  assert.equal(llm.validate().filter((item) => item.severity === 'error').length, 0);
  await assert.rejects(
    () => llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }], thinking: 'enabled' }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /暂不支持该功能/.test(error.message),
  );
});

test('strictCapabilities opts back into config-time capability errors', () => {
  const config = {
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-responses', baseUrl: 'http://127.0.0.1:1' }],
    families: [{
      id: 'f',
      match: ['r-'],
      provider: 'p',
      capabilities: { thinking: ['enabled'], thinkingStyle: 'effort_only' },
    }],
  };
  const lenient = createLLM(config);
  assert.equal(lenient.validate().some((item) => item.code === 'UNSUPPORTED_FEATURE'), false);
  const strict = createLLM(config, { strictCapabilities: true });
  assert.ok(strict.validate().some((item) => item.code === 'UNSUPPORTED_FEATURE' && item.path.includes('thinking')));
});

test('request-level thinking without a style is allowed at config time and fails when used', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.families[0].capabilities = { thinking: ['enabled'] };
  const llm = createLLM(config);
  assert.equal(llm.model('chat-1').state, 'ok');
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], thinking: 'enabled' }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /暂不支持该功能/.test(error.message),
  );
});

test('Gemini tool image results are rejected before transport', async () => {
  const config = {
    version: 1,
    providers: [{ id: 'g', interfaceType: 'gemini-generate-content', baseUrl: 'http://127.0.0.1:1' }],
    families: [{ id: 'g', match: ['g-'], provider: 'g' }],
  };
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({
      model: 'g-1',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'tool', toolCallId: 'c1', content: [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }] },
      ],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /图片输入/.test(error.message),
  );
});
