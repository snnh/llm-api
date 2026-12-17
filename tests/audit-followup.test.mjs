import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigState, createLLM } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

test('tool messages reject empty string content before transport', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));

  await assert.rejects(
    llm.chat({
      model: 'chat-1',
      messages: [{ role: 'tool', toolCallId: 'call_1', content: '' }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /content 不能为空/.test(error.message),
  );
  assert.equal(mock.captured.length, 0);
});

test('missing readPath leaf yields empty response instead of undefined item error', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { object: 'list' }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].embed = { readPath: '$.data' };
  const llm = createLLM(config);

  await assert.rejects(
    llm.embed({ model: 'chat-1', input: ['x'] }),
    (error) => error.code === 'EMPTY_RESPONSE',
  );
});

test('apiKeyEnv and auth.env require valid own environment keys', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());

  const bad = baseConfig(mock.url);
  bad.providers[0].apiKeyEnv = 'bad-name';
  bad.providers[0].auth = { env: '1BAD' };
  const diagnostics = createLLM(bad).validate();
  assert.ok(diagnostics.some((d) => d.severity === 'error' && d.path === 'providers[0].apiKeyEnv'));
  assert.ok(diagnostics.some((d) => d.severity === 'error' && d.path === 'providers[0].auth.env'));

  const ownOnly = baseConfig(mock.url);
  delete ownOnly.providers[0].apiKey;
  ownOnly.providers[0].apiKeyEnv = 'constructor';
  const inheritedEnv = Object.create({ constructor: 'inherited-secret' });
  const llm = createLLM(ownOnly, { env: inheritedEnv });
  await assert.rejects(
    llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'MISSING_CREDENTIAL',
  );
  assert.equal(mock.captured.length, 0);
});

test('Responses POSTs do not retry after ambiguous status', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { error: { message: 'bad gateway' } }, 502));
  t.after(() => mock.close());
  const config = {
    version: 1,
    defaults: { retry: { maxAttempts: 3, statuses: [429, 500, 502, 503, 504] } },
    providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'resp', match: ['r-'], provider: 'resp', capabilities: { background: true } }],
  };
  const llm = createLLM(config);

  await assert.rejects(
    llm.responses.create({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && error.status === 502,
  );
  assert.equal(mock.captured.length, 1);
});

test('duplicate content-type headers with different casing are normalized', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].headers = { 'Content-Type': 'application/json; charset=utf-8' };
  const llm = createLLM(config);

  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  const contentType = mock.captured[0].headers['content-type'];
  assert.equal(contentType, 'application/json; charset=utf-8');
});

test('400 context and quota hints are classified without false quota matches', async (t) => {
  const messages = [
    'insufficient tool results for the assistant message',
    'insufficient context length for this request',
    'insufficient quota: credit balance is too low',
  ];
  let index = 0;
  const mock = await startMock(({ res }) => {
    sendJson(res, { error: { message: messages[index++] } }, 400);
  });
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  const ask = () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });

  await assert.rejects(ask(), (error) => error.code === 'INVALID_REQUEST');
  await assert.rejects(ask(), (error) => error.code === 'CONTEXT_WINDOW_EXCEEDED');
  await assert.rejects(ask(), (error) => error.code === 'QUOTA_EXHAUSTED' && error.reason === 'quota-exhausted');
});

test('provider views include family index diagnostics from global inspection', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.families[0].baseUrl = 'ftp://invalid.example';
  const llm = createLLM(config);
  const view = llm.providers().find((provider) => provider.id === 'mock-chat');
  assert.equal(view.state, 'error');
  assert.ok(view.diagnostics.some((item) => item.code === 'INVALID_URL' && item.path === 'families[0].baseUrl'));
});

test('config validation warns on remote http and unanchored regex meta, rejects empty match', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].baseUrl = 'http://remote.example/v1';
  config.providers[1].baseUrl = 'http://127.0.0.1.evil.example/v1';
  config.families[0].match = ['chat-'];
  config.families.push({ id: 'empty', match: [''], provider: 'mock-chat' });
  config.families.push({ id: 'meta', match: ['gpt-(5|6)'], provider: 'mock-chat' });
  const diagnostics = createLLM(config).validate();
  assert.ok(diagnostics.some((d) => d.severity === 'warning' && d.path === 'providers[0].baseUrl' && /http/.test(d.message)));
  assert.ok(diagnostics.some((d) => d.severity === 'warning' && d.path === 'providers[1].baseUrl' && /http/.test(d.message)));
  assert.ok(diagnostics.some((d) => d.severity === 'error' && d.path === 'families[2].match'));
  assert.ok(diagnostics.some((d) => d.severity === 'warning' && d.path === 'families[3].match'));
});

test('compat.maxTokensField null clears inherited mapping', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].compat = { maxTokensField: 'max_completion_tokens' };
  config.models = [{
    id: 'chat-clear',
    provider: 'mock-chat',
    family: 'chat',
    compat: { maxTokensField: null },
  }];
  const llm = createLLM(config);
  assert.equal(llm.validate().filter((d) => d.severity === 'error').length, 0);

  await llm.chat({ model: 'chat-clear', messages: [{ role: 'user', content: 'x' }], maxTokens: 123 });
  const body = mock.captured[0].body;
  assert.equal(body.max_tokens, 123);
  assert.equal(body.max_completion_tokens, undefined);
});

test('base64 data URLs with media-type parameters are normalized', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { modalities: ['text', 'image'] };
  const llm = createLLM(config);

  await llm.chat({
    model: 'chat-1',
    messages: [{
      role: 'user',
      content: [{
        type: 'image',
        data: 'data:image/png;charset=utf-8;base64,AAAA',
        mediaType: 'image/png',
      }],
    }],
  });
  const body = mock.captured[0].body;
  assert.equal(body.messages[0].content[0].image_url.url, 'data:image/png;base64,AAAA');
});

test('prototype-like keys in extra are ignored', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  const extra = JSON.parse('{"__proto__":{"polluted":"yes"},"custom":"ok"}');

  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], extra });
  const body = mock.captured[0].body;
  assert.equal(body.custom, 'ok');
  assert.equal(Object.hasOwn(body, 'polluted'), false);
  assert.equal({}.polluted, undefined);
});

test('aggregated chat result keeps web search call items', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    id: 'resp_ws',
    status: 'completed',
    output: [
      { type: 'web_search_call', id: 'ws_1', status: 'completed' },
      { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'resp', match: ['r-'], provider: 'resp' }],
  };
  const result = await createLLM(config).chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'ok');
  assert.equal(result.webSearchCalls.length, 1);
  assert.equal(result.webSearchCalls[0].id, 'ws_1');
});

test('reserved prototype keys are rejected in config mappings and skipped in headers', async (t) => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].headers = JSON.parse('{"__proto__":"x","x-ok":"1"}');
  config.providers[0].extraBody = JSON.parse('{"__proto__":{"polluted":true},"x-ok":"1"}');
  config.providers[0].fieldMap = { topP: '__proto__' };
  const llmConfig = createLLM(config);
  const diagnostics = llmConfig.validate();
  assert.ok(diagnostics.some((d) => d.severity === 'error' && /fieldMap\.topP/.test(d.path) && /保留字段/.test(d.message)));
  const described = llmConfig.describe();
  assert.equal(Object.hasOwn(described.providers[0].headers, '__proto__'), false);
  assert.equal(Object.hasOwn(described.providers[0].extraBody, '__proto__'), false);

  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const clean = baseConfig(mock.url);
  const llm = createLLM(clean);
  await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    headers: JSON.parse('{"__proto__":"x","x-ok":"1"}'),
  });
  assert.equal(mock.captured[0].headers['x-ok'], '1');
  assert.equal(Object.hasOwn(mock.captured[0].headers, '__proto__'), false);
});

test('discovered model view cache invalidates on refresh', async (t) => {
  let version = 1;
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/models')) {
      sendJson(res, { data: [{ id: `disc-${version}`, context_length: 1000 * version }] });
      return;
    }
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-chat-completions', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
  };
  const llm = createLLM(config);
  await llm.refresh('p');
  assert.equal(llm.models().some((model) => model.id === 'disc-1'), true);
  version = 2;
  await llm.refresh('p');
  const ids = llm.models().map((model) => model.id);
  assert.equal(ids.includes('disc-1'), false);
  assert.equal(ids.includes('disc-2'), true);
});

test('family match cache resolves distinct model ids without cross-contamination', () => {
  const state = new ConfigState({
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-chat-completions', baseUrl: 'https://p.example/v1' }],
    families: [
      { id: 'short', match: ['m-'], provider: 'p', contextWindow: 100 },
      { id: 'long', match: ['m-pro-'], provider: 'p', contextWindow: 200 },
    ],
  });
  assert.equal(state.resolve('m-mini').family?.id, 'short');
  assert.equal(state.resolve('m-pro-1').family?.id, 'long');
  assert.equal(state.resolve('m-pro-1').contextWindow, 200);
  assert.equal(state.resolve('m-mini').contextWindow, 100);
});

test('model lookup resolves declared aliases with or without provider prefix', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.models = [{ id: 'real-1', aliases: ['alias-1'], provider: 'mock-chat', family: 'chat' }];
  const llm = createLLM(config);
  assert.equal(llm.model('alias-1')?.id, 'real-1');
  assert.equal(llm.model('mock-chat/alias-1')?.id, 'real-1');
  assert.equal(llm.model('mock-chat/real-1')?.id, 'real-1');
});

test('discovered model lookup uses cached index and refreshes cleanly', async (t) => {
  let version = 1;
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/models')) {
      sendJson(res, { data: [{ id: `pick-${version}`, context_window: 1000 }] });
      return;
    }
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => mock.close());
  const llm = createLLM({
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-chat-completions', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
  });
  await llm.refresh('p');
  assert.equal(llm.model('pick-1', 'p')?.source, 'discovered');
  const result = await llm.chat({ model: 'pick-1', provider: 'p', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'ok');

  version = 2;
  await llm.refresh('p');
  assert.notEqual(llm.model('pick-1', 'p')?.source, 'discovered');
  assert.equal(llm.model('pick-2', 'p')?.source, 'discovered');
  await assert.rejects(
    llm.chat({ model: 'pick-1', provider: 'p', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'INVALID_CONFIG' || error.code === 'UNKNOWN_MODEL',
  );
});

test('maxEventBytes precheck does not reject short ASCII events', async (t) => {
  const ascii = JSON.stringify({ choices: [{ delta: { content: 'ok' } }] });
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${ascii}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  // The 3x code-unit precheck triggers, but exact UTF-8 bytes stay under limit.
  config.providers[0].maxEventBytes = ascii.length + 10;
  const events = [];
  for await (const event of createLLM(config).chatStream({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
  })) {
    events.push(event);
  }
  assert.equal(events.some((event) => event.type === 'error'), false);
  assert.equal(events.filter((event) => event.type === 'text_delta').map((event) => event.text).join(''), 'ok');
});
