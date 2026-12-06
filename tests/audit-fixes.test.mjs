import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

test('describe redacts secrets in root-level unknown fields too', () => {
  const secret = 'sk-root-secret-123456';
  const config = baseConfig('http://127.0.0.1:1');
  config.rootToken = secret;
  config.future = { credentials: [secret] };
  const serialized = JSON.stringify(createLLM(config).describe());
  assert.equal(serialized.includes(secret), false);
  assert.match(serialized, /••/);
});

test('invalid baseUrl still has credentials masked in describe and provider views', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].baseUrl = 'not-a-url?token=sk-invalid-url-secret';
  const llm = createLLM(config);
  assert.equal(JSON.stringify(llm.describe()).includes('sk-invalid-url-secret'), false);
  assert.equal(llm.providers()[0].baseUrl.includes('sk-invalid-url-secret'), false);
});

test('baseUrl validation accepts uppercase schemes and rejects non-URL values', () => {
  const upper = baseConfig('http://127.0.0.1:1');
  upper.providers[0].baseUrl = 'HTTPS://example.com/v1';
  assert.equal(createLLM(upper).validate().some((d) => d.code === 'INVALID_URL'), false);

  for (const value of ['https://', 'ftp://example.com/v1']) {
    const config = baseConfig('http://127.0.0.1:1');
    config.providers[0].baseUrl = value;
    assert.ok(createLLM(config).validate().some((d) => d.code === 'INVALID_URL'), value);
  }
});

test('empty auth headers, endpoint paths and readPaths are configuration errors', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].auth = { header: '' };
  config.providers[0].headers = { 'bad header': 'x' };
  config.providers[0].embed = { path: '' };
  config.providers[0].discover = { readPath: '   ' };
  const diagnostics = createLLM(config).validate();
  for (const suffix of ['auth.header', 'headers.bad header']) {
    assert.ok(diagnostics.some((d) => d.path.endsWith(suffix) && d.severity === 'error'), suffix);
  }
  for (const suffix of ['embed.path', 'discover.readPath']) {
    assert.ok(diagnostics.some((d) => d.path.endsWith(suffix) && d.severity === 'warning'), suffix);
  }

  const badEmbed = baseConfig('http://127.0.0.1:1');
  badEmbed.providers[0].embed = { path: '' };
  await assert.rejects(
    () => createLLM(badEmbed).embed({ model: 'chat-1', input: 'x' }),
    (error) => error.code === 'INVALID_CONFIG' && /path 不能为空/.test(error.message),
  );

  const badDiscover = baseConfig('http://127.0.0.1:1');
  badDiscover.providers[0].discover = { readPath: ' ' };
  await assert.rejects(
    () => createLLM(badDiscover).discover('mock-chat'),
    (error) => error.code === 'INVALID_CONFIG' && /readPath 不能为空/.test(error.message),
  );
});

test('baseUrl query strings stay before the endpoint path', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].baseUrl = `${mock.url}/v1?api-version=2026-01-01`;
  config.providers[0].query = { tenant: 'acme' };
  await createLLM(config).chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[0].path, '/v1/chat/completions?api-version=2026-01-01&tenant=acme');
});

test('Anthropic honors fieldMap names for output cap and sampling fields', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[1].fieldMap = {
    maxTokens: 'max_output_tokens',
    topP: 'custom_top_p',
    topK: 'custom_top_k',
  };
  await createLLM(config).chat({
    model: 'claude-1',
    messages: [{ role: 'user', content: 'x' }],
    topP: 0.5,
    topK: 10,
  });
  const body = mock.captured[0].body;
  assert.equal(body.max_output_tokens, 65536);
  assert.equal(body.max_tokens, undefined);
  assert.equal(body.custom_top_p, 0.5);
  assert.equal(body.custom_top_k, 10);
});

test('SSE content type is treated case-insensitively', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'Text/Event-Stream; charset=utf-8' });
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
  });
  t.after(() => mock.close());
  const events = [];
  for await (const event of createLLM(baseConfig(mock.url)).chatStream({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
  })) events.push(event);
  assert.equal(events.filter((event) => event.type === 'text_delta').map((event) => event.text).join(''), 'ok');
  assert.equal(events.at(-1).stopReason, 'end_turn');
});

test('assistant messages without content, tools or reasoning are rejected before transport', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));

  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'assistant' }] }),
    (error) => error.code === 'INVALID_REQUEST' && /content 不能为空/.test(error.message),
  );
  assert.equal(mock.captured.length, 0);
});

test('embedding custom readPath can point at the data container', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    data: [
      { index: 1, embedding: [0.2] },
      { index: 0, embedding: [0.1] },
    ],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].embed = { readPath: '$.data' };
  const result = await createLLM(config).embed({ model: 'chat-1', input: ['a', 'b'] });
  assert.deepEqual(result.vectors, [[0.1], [0.2]]);
});

test('discovery deduplicates ids and uses model-map keys as ids', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/v1/models')) {
      sendJson(res, { models: { realKey: { id: 'wrong' }, duplicate: {} } });
      return;
    }
    sendJson(res, {});
  });
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  assert.deepEqual((await llm.discover('mock-chat')).map((item) => item.id), ['realKey', 'duplicate']);

  const duplicateMock = await startMock(({ res }) => sendJson(res, {
    data: [{ id: 'dup' }, { id: 'dup' }, { id: 'other' }],
  }));
  t.after(() => duplicateMock.close());
  const duplicateLlm = createLLM(baseConfig(duplicateMock.url));
  assert.deepEqual((await duplicateLlm.discover('mock-chat')).map((item) => item.id), ['dup', 'other']);
});
