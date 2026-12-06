import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, sendSse, startMock } from './helpers/mock.mjs';

const chatConfig = (url) => baseConfig(url);

test('breaking a stream aborts the upstream request and releases the slot', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
    // Keep the response open; the consumer will break after the first event.
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].maxConcurrent = 1;
  const llm = createLLM(config);
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    if (event.type === 'text_delta') break;
  }
  for (let i = 0; i < 20 && llm.concurrency()['mock-chat'].active > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(llm.concurrency()['mock-chat'].active, 0);
});

test('a consumer exception cancels the upstream stream', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].maxConcurrent = 1;
  const llm = createLLM(config);
  await assert.rejects(async () => {
    for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
      if (event.type === 'text_delta') throw new Error('consumer failed');
    }
  }, /consumer failed/);
  for (let i = 0; i < 20 && llm.concurrency()['mock-chat'].active > 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(llm.concurrency()['mock-chat'].active, 0);
});

test('a [DONE] frame ends the stream without waiting for an idle timeout', async (t) => {
  let heartbeat;
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
    res.write('data: [DONE]\n\n');
    heartbeat = setInterval(() => {
      try { res.write(': keep-alive\n\n'); } catch { /* closed */ }
    }, 5);
  });
  t.after(() => {
    clearInterval(heartbeat);
    return mock.close();
  });
  const config = chatConfig(mock.url);
  config.providers[0].streamIdleTimeoutMs = 40;
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).stopReason, 'end_turn');
  assert.equal(events.some((event) => event.type === 'error'), false);
});

test('SSE idle timeout is reported as an idle timeout, not a generic abort', async (t) => {
  let heartbeat;
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
    heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* closed */ }
    }, 10);
  });
  t.after(() => {
    clearInterval(heartbeat);
    return mock.close();
  });
  const config = chatConfig(mock.url);
  config.providers[0].streamIdleTimeoutMs = 30;
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.ok(events.some((event) => event.type === 'error' && /流空闲超时/.test(event.error.message)));
});

test('non-stream bodies use bodyIdleTimeoutMs independently from streamIdleTimeoutMs', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"choices":');
    await new Promise((resolve) => setTimeout(resolve, 80));
    res.end('[{"message":{"content":"slow"},"finish_reason":"stop"}]}');
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].streamIdleTimeoutMs = 20;
  config.providers[0].bodyIdleTimeoutMs = 1_000;
  const llm = createLLM(config);
  const result = await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'slow');
});

test('non-SSE fallback for a stream request uses bodyIdleTimeoutMs', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"choices":');
    await new Promise((resolve) => setTimeout(resolve, 80));
    res.end('[{"message":{"content":"fallback"},"finish_reason":"stop"}]}');
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].streamIdleTimeoutMs = 20;
  config.providers[0].bodyIdleTimeoutMs = 1_000;
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.equal(events.find((event) => event.type === 'text_end')?.text, 'fallback');
  assert.equal(events.at(-1).type, 'done');
});

test('bodyIdleTimeoutMs can be stricter than streamIdleTimeoutMs', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"choices":');
    await new Promise((resolve) => setTimeout(resolve, 80));
    res.end('[{"message":{"content":"slow"},"finish_reason":"stop"}]}');
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].streamIdleTimeoutMs = 1_000;
  config.providers[0].bodyIdleTimeoutMs = 30;
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /响应体读取超时/.test(error.message),
  );
});

test('non-stream response bodies use the idle watchdog', async (t) => {
  const mock = await startMock(async ({ res }) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"choices":');
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].streamIdleTimeoutMs = 40;
  const llm = createLLM(config);
  const started = Date.now();
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /超时/.test(error.message),
  );
  assert.ok(Date.now() - started < 500);
});

test('chat refusal is surfaced instead of EMPTY_RESPONSE', async (t) => {
  const mock = await startMock(({ res, body }) => {
    if (body.stream) {
      sendSse(res, [
        { data: { choices: [{ delta: { refusal: 'cannot help' } }] } },
        'data: [DONE]\n\n',
      ]);
      return;
    }
    sendJson(res, {
      choices: [{ message: { content: null, refusal: 'cannot help' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  const result = await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'cannot help');
  assert.equal(result.stopReason, 'refusal');

  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) events.push(event);
  assert.equal(events.filter((event) => event.type === 'text_delta').map((event) => event.text).join(''), 'cannot help');
  assert.equal(events.at(-1).stopReason, 'refusal');
});

test('Anthropic maps explicit sampling, stop and required max_tokens fallback', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.families[1].maxOutput = 123;
  config.families[1].defaults = { temperature: 0.2, topP: 0.1, topK: 2, maxTokens: 123 };
  const llm = createLLM(config);
  await llm.chat({
    model: 'claude-1',
    system: 'base',
    systemSuffix: 'tail',
    messages: [{ role: 'user', content: 'x' }],
    temperature: 0,
    topP: 0.9,
    topK: 5,
    stop: ['END'],
  });
  let body = mock.captured[0].body;
  assert.equal(body.temperature, 0);
  assert.equal(body.top_p, 0.9);
  assert.equal(body.top_k, 5);
  assert.equal(body.max_tokens, 123);
  assert.deepEqual(body.stop_sequences, ['END']);
  assert.equal(body.system, 'base\n\ntail');

  await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content: 'x' }] });
  body = mock.captured[1].body;
  assert.equal(body.temperature, undefined);
  assert.equal(body.top_p, undefined);
  assert.equal(body.top_k, undefined);
  assert.equal(body.max_tokens, 123);
});

test('Anthropic explicit caching applies up to four breakpoints and merges parallel tool results', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[1].caching = 'explicit';
  const llm = createLLM(config);
  await llm.chat({
    model: 'claude-1',
    system: 'prefix',
    messages: [
      { role: 'user', id: 'u1', content: 'one' },
      { role: 'assistant', content: 'calling', toolCalls: [
        { id: 'c1', name: 'a', input: {} },
        { id: 'c2', name: 'b', input: {} },
      ] },
      { role: 'tool', toolCallId: 'c1', content: 'one' },
      { role: 'tool', toolCallId: 'c2', content: 'two' },
      { role: 'user', id: 'u2', content: 'two' },
    ],
    tools: [{ name: 'a', parameters: { type: 'object' } }, { name: 'b', parameters: { type: 'object' } }],
    cacheBreakpoints: ['u1', 'u2'],
  });
  const body = mock.captured[0].body;
  const toolMessages = body.messages.filter((message) => message.role === 'user' && message.content.some((part) => part.type === 'tool_result'));
  assert.equal(toolMessages.length, 1);
  assert.equal(toolMessages[0].content.length, 2);
  assert.ok((JSON.stringify(body).match(/cache_control/g) ?? []).length <= 4);
});

test('Responses reasoning item is retained in the aggregated result', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC', summary: [{ type: 'summary_text', text: 'think' }] },
      { type: 'message', content: [{ type: 'output_text', text: 'answer' }] },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'gpt', match: ['gpt-'], provider: 'resp' }],
  };
  const llm = createLLM(config);
  const result = await llm.chat({ model: 'gpt-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.thinking.item.id, 'rs_1');
  assert.equal(result.thinking.item.encrypted_content, 'ENC');
});

test('disabled providers and models are rejected, but remain visible for repair', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].enabled = false;
  config.models = [{ id: 'chat-1', provider: 'mock-chat', family: 'chat' }];
  const llm = createLLM(config);
  assert.equal(llm.model('chat-1').enabled, false);
  assert.equal(llm.model('chat-1').state, 'error');
  const provider = llm.providers().find((item) => item.id === 'mock-chat');
  assert.equal(provider.enabled, false);
  assert.equal(provider.state, 'ok');
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'INVALID_CONFIG' && /已停用/.test(error.message),
  );

  config.providers[0].enabled = true;
  config.models[0].enabled = false;
  const llm2 = createLLM(config);
  assert.equal(llm2.model('chat-1').state, 'error');
});

test('describe masks secrets in provider query strings', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].query = { key: 'sk-secret-query-value' };
  const described = createLLM(config).describe();
  assert.equal(described.providers[0].query.key.includes('secret'), false);
});

test('regex-only family matches do not create false NO_MATCH diagnostics', () => {
  const config = {
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
    families: [{ id: 'g', match: ['^gpt-6\\.2$'], provider: 'p' }],
  };
  const llm = createLLM(config);
  assert.deepEqual(llm.validate(), []);
  assert.equal(llm.model('gpt-6.2').state, 'ok');
});

test('save preserves the existing file permissions', async () => {
  const { mkdtempSync, writeFileSync, statSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-perm-'));
  const file = path.join(dir, 'config.json');
  const config = baseConfig('http://127.0.0.1:1');
  writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
  const llm = createLLM(config, { source: file });
  await llm.save();
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('rawBody requests can omit messages and bypass request-level mapping', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'raw-ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  const rawBody = { model: 'upstream-chat', messages: [{ role: 'user', content: 'raw' }], custom: true };
  const result = await llm.chat({ model: 'chat-1', rawBody });
  assert.equal(result.text, 'raw-ok');
  assert.deepEqual(mock.captured[0].body, rawBody);
});

test('rawBody does not inject an upstream model field', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'raw-ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  const rawBody = { messages: [{ role: 'user', content: 'raw' }], custom: true };
  const result = await llm.chat({ model: 'chat-1', rawBody });
  assert.equal(result.text, 'raw-ok');
  assert.deepEqual(mock.captured[0].body, rawBody);
  assert.equal('model' in mock.captured[0].body, false);
});

test('messageFields cannot override wire core fields', async (t) => {
  const mock = await startMock(({ req, res }) => {
    if (req.url.includes('/messages')) {
      sendJson(res, {
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      return;
    }
    sendJson(res, {
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    });
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  const fields = { role: 'system', content: 'overridden', parts: ['bad'], type: 'bad', call_id: 'bad', custom: 'kept' };
  config.providers[0].messageFields = fields;
  config.providers[1].messageFields = fields;
  const llm = createLLM(config);
  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'hello' }] });
  await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content: 'hello' }] });

  const chatMessage = mock.captured[0].body.messages[0];
  assert.equal(chatMessage.role, 'user');
  assert.equal(chatMessage.content, 'hello');
  assert.equal(chatMessage.type, undefined);
  assert.equal(chatMessage.call_id, undefined);
  assert.equal(chatMessage.custom, 'kept');

  const anthropicMessage = mock.captured[1].body.messages[0];
  assert.equal(anthropicMessage.role, 'user');
  assert.deepEqual(anthropicMessage.content, [{ type: 'text', text: 'hello' }]);
  assert.equal(anthropicMessage.type, undefined);
  assert.equal(anthropicMessage.call_id, undefined);
  assert.equal(anthropicMessage.custom, 'kept');
});

test('rawBody works on Anthropic without a messages array', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'raw-ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  const rawBody = { model: 'upstream', messages: [{ role: 'user', content: 'raw' }], max_tokens: 8 };
  const result = await llm.chat({ model: 'claude-1', rawBody });
  assert.equal(result.text, 'raw-ok');
  assert.deepEqual(mock.captured[0].body, rawBody);
});

test('Chat systemSuffix is appended and omitMaxTokens suppresses the cap', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].compat = { omitMaxTokens: true };
  const llm = createLLM(config);
  await llm.chat({
    model: 'chat-1',
    system: 'base',
    systemSuffix: 'tail',
    messages: [{ role: 'user', content: 'x' }],
    maxTokens: 100,
  });
  const body = mock.captured[0].body;
  assert.equal(body.messages[0].content, 'base\n\ntail');
  assert.equal(body.max_tokens, undefined);
});

test('Anthropic empty refusal is a refusal, not EMPTY_RESPONSE', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [],
    stop_reason: 'refusal',
    usage: { input_tokens: 1, output_tokens: 0 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  const result = await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.stopReason, 'refusal');
  assert.equal(result.text, '');
});

test('Responses rejects tools on a tools:false model and deferred tools', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0 } }));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'gpt', match: ['gpt-'], provider: 'resp', capabilities: { tools: false } }],
  };
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({ model: 'gpt-1', messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'a', parameters: {} }] }),
    (error) => error.code === 'INVALID_REQUEST' && /tools/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({ model: 'gpt-1', messages: [{ role: 'user', content: 'x' }], tools: [{ name: 'a', parameters: {} }], deferredTools: ['a'] }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /延迟加载/.test(error.message),
  );
});

test('config apply reports root-level defaults changes to listeners', () => {
  const llm = createLLM(baseConfig('http://127.0.0.1:1'));
  const events = [];
  llm.onConfigChange((event) => events.push(event));
  const next = baseConfig('http://127.0.0.1:1');
  next.defaults = { streamIdleTimeoutMs: 1234 };
  const result = llm.apply(next);
  assert.equal(result.ok, true);
  assert.ok(result.changed.includes('config:global:update'));
  assert.deepEqual(events[0].global, ['config:global:update']);
});

test('config validates model baseUrl and family references', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.models = [{ id: 'broken', provider: 'mock-chat', family: 'missing' }];
  const llm = createLLM(config);
  assert.ok(llm.validate().some((diagnostic) => diagnostic.code === 'NO_MATCH'));
  config.models = [{ id: 'bad-url', provider: 'mock-chat', baseUrl: 'ftp://nope' }];
  const llm2 = createLLM(config);
  assert.ok(llm2.validate().some((diagnostic) => diagnostic.code === 'INVALID_URL' && diagnostic.path === 'models[0].baseUrl'));
});

test('model-level compat.systemPrompt overrides provider-level', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].compat = { systemPrompt: 'field' };
  config.models = [{ id: 'chat-1', provider: 'mock-chat', family: 'chat', compat: { systemPrompt: 'message' } }];
  const llm = createLLM(config);
  await llm.chat({ model: 'chat-1', system: 'be brief', messages: [{ role: 'user', content: 'x' }] });
  const body = mock.captured[0].body;
  assert.equal(body.system, undefined);
  assert.equal(body.messages[0].content, 'be brief');
});

test('invalid YAML reports a parse error rather than a missing dependency', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { loadConfig } = await import('../dist/index.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-yaml-'));
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, 'version: [1\n');
  assert.throws(
    () => loadConfig(file),
    (error) => error.code === 'INVALID_CONFIG' && /YAML 解析失败/.test(error.message),
  );
});

test('ConfigState.diagnostics is a compatibility alias of globalDiagnostics', async () => {
  const { ConfigState } = await import('../dist/index.js');
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[1].id = 'mock-chat';
  const state = new ConfigState(config);
  assert.equal(state.diagnostics, state.globalDiagnostics);
  assert.ok(state.diagnostics.some((diagnostic) => diagnostic.code === 'DUPLICATE_ID'));
});

test('YAML save preserves flow style and comments', async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { loadConfig, saveConfigFile } = await import('../dist/index.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-yaml-flow-'));
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, `# top comment
version: 1
providers: [{ id: p, interfaceType: openai-chat-completions, baseUrl: "http://127.0.0.1:1" }] # providers
families: [{ id: f, match: ["m-"], provider: p }]
`);

  const config = loadConfig(file);
  config.providers[0].displayName = 'P';
  config.families[0].contextWindow = 1000;
  saveConfigFile(file, config);

  const text = readFileSync(file, 'utf8');
  assert.match(text, /# top comment/);
  assert.match(text, /# providers/);
  assert.match(text, /providers: \[ \{/);
  assert.match(text, /displayName: P/);
  assert.match(text, /contextWindow: 1000/);
  const reloaded = loadConfig(file);
  assert.equal(reloaded.providers[0].displayName, 'P');
  assert.equal(reloaded.families[0].contextWindow, 1000);
});

test('YAML save keeps anchors and aliases when their values are unchanged', async () => {
  const { mkdtempSync, writeFileSync, readFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { loadConfig, saveConfigFile } = await import('../dist/index.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-yaml-alias-'));
  const file = path.join(dir, 'config.yaml');
  writeFileSync(file, `# anchor comment
version: 1
providers:
  - id: p
    interfaceType: openai-chat-completions
    baseUrl: http://127.0.0.1:1
    headers: &shared
      x-keep: plain # header comment
  - id: q
    interfaceType: openai-chat-completions
    baseUrl: http://127.0.0.1:2
    headers: *shared
`);

  const config = loadConfig(file);
  config.providers[0].displayName = 'P';
  saveConfigFile(file, config);

  const text = readFileSync(file, 'utf8');
  assert.match(text, /# anchor comment/);
  assert.match(text, /&shared/);
  assert.match(text, /\*shared/);
  assert.match(text, /# header comment/);
  const reloaded = loadConfig(file);
  assert.equal(reloaded.providers[1].headers['x-keep'], 'plain');
});

test('a queued request aborts without waiting for a concurrency slot', async (t) => {
  const mock = await startMock(async ({ res }) => {
    await new Promise((resolve) => setTimeout(resolve, 120));
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].maxConcurrent = 1;
  const llm = createLLM(config);
  const first = llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'a' }] });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const controller = new AbortController();
  const second = llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'b' }],
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort(new Error('cancel queued'));
  await assert.rejects(second, (error) => error.code === 'ABORTED');
  await first;
  assert.equal(llm.concurrency()['mock-chat'].queued, 0);
});

test('Anthropic drops dangling, duplicate and orphan tool pairings', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[1].compat = { toolPairing: 'drop' };
  const llm = createLLM(config);
  await llm.chat({
    model: 'claude-1',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'calling', toolCalls: [
        { id: 'c1', name: 'a', input: {} },
        { id: 'c1', name: 'a', input: {} },
        { id: 'c2', name: 'b', input: {} },
      ] },
      { role: 'tool', toolCallId: 'c1', content: 'one' },
      { role: 'tool', toolCallId: 'c1', content: 'duplicate' },
      { role: 'tool', toolCallId: 'c3', content: 'orphan' },
      { role: 'user', content: 'next' },
    ],
  });
  const body = mock.captured[0].body;
  const assistant = body.messages.find((message) => message.role === 'assistant');
  assert.deepEqual(assistant.content.filter((part) => part.type === 'tool_use').map((part) => part.id), ['c1']);
  const results = body.messages.flatMap((message) => message.content ?? []).filter((part) => part.type === 'tool_result');
  assert.deepEqual(results.map((part) => part.tool_use_id), ['c1']);
});

test('Anthropic rejects unanswered tool calls by default', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  await assert.rejects(
    () => llm.chat({
      model: 'claude-1',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c-missing', name: 'a', input: {} }] },
        { role: 'user', content: 'next' },
      ],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /c-missing\(a\)/.test(error.message),
  );
  assert.equal(mock.captured.length, 0);
});

test('request-level toolPairing overrides the configured strict policy', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(chatConfig(mock.url));
  const result = await llm.chat({
    model: 'claude-1',
    toolPairing: 'drop',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c-missing', name: 'a', input: {} }] },
      { role: 'user', content: 'next' },
    ],
  });
  assert.equal(result.text, 'ok');
  const body = mock.captured[0].body;
  assert.equal(body.messages.some((message) => (message.content ?? []).some((part) => part.type === 'tool_use')), false);
});

test('response body max is configurable globally and per provider', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'x'.repeat(100) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 100 },
  }));
  t.after(() => mock.close());

  const limited = chatConfig(mock.url);
  limited.defaults = { maxResponseBytes: 20 };
  await assert.rejects(
    () => createLLM(limited).chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /响应体超过 20 字节上限/.test(error.message),
  );

  const overridden = chatConfig(mock.url);
  overridden.defaults = { maxResponseBytes: 20 };
  overridden.providers[0].maxResponseBytes = 4096;
  const result = await createLLM(overridden).chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text.length, 100);
});

test('global maxBufferedEvents aborts slow consumers', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let index = 0; index < 10; index += 1) {
      res.write(`data: {"choices":[{"delta":{"content":"${index}"}}]}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.defaults = { maxBufferedEvents: 1 };
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
    if (event.type === 'text_delta') await new Promise((resolve) => setTimeout(resolve, 20));
    if (event.type === 'error') break;
  }
  assert.ok(events.some((event) => event.type === 'error' && /缓冲区超过/.test(event.error.message)));
});

test('maxBufferedEvents: 0 disables the event buffer cap', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let index = 0; index < 8; index += 1) {
      res.write(`data: {"choices":[{"delta":{"content":"${index}"}}]}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.providers[0].maxBufferedEvents = 0;
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
    if (event.type === 'text_delta') await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.equal(events.some((event) => event.type === 'error'), false);
  assert.equal(events.filter((event) => event.type === 'text_delta').length, 8);
});

test('global maxEventBytes is configurable and provider override wins', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: {"choices":[{"delta":{"content":"${'x'.repeat(100)}"}}]}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const limited = chatConfig(mock.url);
  limited.defaults = { maxEventBytes: 20 };
  const events = [];
  for await (const event of createLLM(limited).chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.ok(events.some((event) => event.type === 'error' && /SSE 事件超过 20 字节/.test(event.error.message)));

  const overridden = chatConfig(mock.url);
  overridden.defaults = { maxEventBytes: 20 };
  overridden.providers[0].maxEventBytes = 4096;
  const ok = [];
  for await (const event of createLLM(overridden).chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    ok.push(event);
  }
  assert.equal(ok.some((event) => event.type === 'error'), false);
  assert.ok(ok.some((event) => event.type === 'text_delta'));
});

test('global defaults provide maxOutput and maxConcurrent fallbacks', async (t) => {
  const mock = await startMock(async ({ res }) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    sendJson(res, {
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
  t.after(() => mock.close());
  const config = chatConfig(mock.url);
  config.defaults = { maxOutput: 1234, maxConcurrent: 1 };
  const llm = createLLM(config);
  await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[0].body.max_tokens, 1234);
  assert.equal(llm.concurrency()['mock-anthropic'].peak, 1);
});
