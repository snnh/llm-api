import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, sendSse, startMock } from './helpers/mock.mjs';

const responsesConfig = (url) => ({
  version: 1,
  providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${url}/v1`, apiKey: 'k' }],
  families: [{
    id: 'resp',
    match: ['r-'],
    provider: 'resp',
    capabilities: { tools: true, thinkingStyle: 'effort_only' },
  }],
});

test('aliases send the declared model id upstream, not the alias', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.models = [{ id: 'real-model', aliases: ['alias-model'], provider: 'mock-chat', family: 'chat' }];
  const llm = createLLM(config);

  await llm.chat({ model: 'alias-model', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[0].body.model, 'real-model');
});

test('embed/rerank/image use endpoint defaults, protect core fields, and surface 200 error envelopes', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url === '/v1/embeddings') {
      sendJson(res, { data: [{ embedding: [0.1, 0.2] }] });
      return;
    }
    if (req.url === '/v1/rerank') {
      sendJson(res, { results: [{ index: 0, relevance_score: 0.9 }] });
      return;
    }
    if (req.url === '/v1/images/generations') {
      sendJson(res, { data: [{ url: 'https://img/1.png' }] });
      return;
    }
    if (req.url === '/bad/embeddings') {
      sendJson(res, { error: { message: 'quota exhausted' } });
      return;
    }
    if (req.url === '/bad/rerank') {
      sendJson(res, { results: [{ index: 0 }] });
      return;
    }
    sendJson(res, {}, 404);
  });
  t.after(() => mock.close());

  const config = {
    version: 1,
    providers: [
      {
        id: 'p',
        interfaceType: 'openai-chat-completions',
        baseUrl: `${mock.url}/v1`,
        apiKey: 'k',
        path: '/v1/custom/chat/completions',
      },
      {
        id: 'bad',
        interfaceType: 'openai-chat-completions',
        baseUrl: mock.url,
        apiKey: 'k',
        embed: { path: '/bad/embeddings' },
        rerank: { path: '/bad/rerank' },
      },
    ],
    families: [
      { id: 'f', match: ['m-'], provider: 'p' },
      { id: 'bad', match: ['b-'], provider: 'bad' },
    ],
  };
  const llm = createLLM(config);

  const embedded = await llm.embed({
    model: 'm-1',
    input: ['a'],
    dimensions: 2,
    extra: { model: 'evil', input: ['b'], dimensions: 9, foo: 'bar' },
  });
  assert.deepEqual(embedded.vectors, [[0.1, 0.2]]);
  assert.equal(mock.captured[0].path, '/v1/embeddings');
  assert.deepEqual(mock.captured[0].body, {
    model: 'm-1',
    input: ['a'],
    dimensions: 2,
    foo: 'bar',
  });

  const reranked = await llm.rerank({
    model: 'm-1',
    query: 'q',
    documents: ['a', 'b'],
    topN: 1,
    extra: { model: 'evil', documents: ['evil'], top_n: 99, foo: 'bar' },
  });
  assert.deepEqual(reranked.results, [{ index: 0, score: 0.9 }]);
  assert.equal(mock.captured[1].path, '/v1/rerank');
  assert.deepEqual(mock.captured[1].body, {
    model: 'm-1',
    query: 'q',
    documents: ['a', 'b'],
    top_n: 1,
    foo: 'bar',
  });

  await llm.image({
    model: 'm-1',
    prompt: 'a cat',
    size: '1x1',
    n: 1,
    extra: { model: 'evil', prompt: 'evil', size: '9x9', n: 9, foo: 'bar' },
  });
  assert.equal(mock.captured[2].path, '/v1/images/generations');
  assert.deepEqual(mock.captured[2].body, {
    model: 'm-1',
    prompt: 'a cat',
    size: '1x1',
    n: 1,
    foo: 'bar',
  });

  await assert.rejects(
    () => llm.embed({ model: 'b-1', input: ['a'] }),
    (error) => error.code === 'TRANSPORT' && /quota exhausted/.test(error.message),
  );
  await assert.rejects(
    () => llm.rerank({ model: 'b-1', query: 'q', documents: ['a'] }),
    (error) => error.code === 'TRANSPORT' && /index 或 score/.test(error.message),
  );
});

test('malformed request objects fail as INVALID_REQUEST before adapters run', async () => {
  const llm = createLLM(baseConfig('http://127.0.0.1:1'));
  const cases = [
    {
      name: 'content part',
      request: { model: 'chat-1', messages: [{ role: 'user', content: [null] }] },
      pattern: /content\[0\]/,
    },
    {
      name: 'tool call input',
      request: {
        model: 'chat-1',
        messages: [{
          role: 'assistant',
          toolCalls: [{ id: 'c1', name: 'clock', input: null }],
        }],
      },
      pattern: /toolCalls\[0\]\.input/,
    },
    {
      name: 'tool changes',
      request: {
        model: 'chat-1',
        messages: [{ role: 'system', toolChanges: { add: 'clock' } }],
      },
      pattern: /toolChanges\.add/,
    },
    {
      name: 'configuration updates',
      request: {
        model: 'chat-1',
        messages: [{ role: 'user', content: 'x' }],
        configurationUpdates: [null],
      },
      pattern: /configurationUpdates\[0\]/,
    },
    {
      name: 'signal',
      request: {
        model: 'chat-1',
        messages: [{ role: 'user', content: 'x' }],
        signal: {},
      },
      pattern: /signal/,
    },
  ];
  for (const item of cases) {
    await assert.rejects(
      () => llm.chat(item.request),
      (error) => error.code === 'INVALID_REQUEST' && item.pattern.test(error.message),
      item.name,
    );
  }
});

test('SSE parser bounds unterminated events before maxEventBytes can run', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${'x'.repeat(256)}`);
    res.end();
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].maxEventBytes = 64;
  const llm = createLLM(config);

  let failure;
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    if (event.type === 'error') failure = event.error;
  }
  assert.equal(failure?.code, 'TRANSPORT');
  assert.match(failure.message, /超过 64 字节/);
});

test('Gemini streams without finishReason are truncated, not end_turn', async (t) => {
  const mock = await startMock(({ res }) => sendSse(res, [
    { data: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } },
  ]));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'gem', interfaceType: 'gemini-generate-content', baseUrl: `${mock.url}/v1beta`, apiKey: 'g' }],
    families: [{ id: 'gem', match: ['gem-'], provider: 'gem' }],
  };
  const llm = createLLM(config);

  const events = [];
  for await (const event of llm.chatStream({ model: 'gem-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).stopReason, 'error');
});

test('Gemini terminalEvent: optional reports missing finishReason as truncated success', async (t) => {
  const mock = await startMock(({ res }) => sendSse(res, [
    { data: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } },
  ]));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'gem', interfaceType: 'gemini-generate-content', baseUrl: `${mock.url}/v1beta`, apiKey: 'g', compat: { terminalEvent: 'optional' } }],
    families: [{ id: 'gem', match: ['gem-'], provider: 'gem' }],
  };
  const events = [];
  for await (const event of createLLM(config).chatStream({ model: 'gem-1', messages: [{ role: 'user', content: 'x' }] })) events.push(event);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).stopReason, 'end_turn');
  assert.equal(events.at(-1).truncated, true);
});

test('Responses rejects unsupported stop/seed/topK/thinking and does not rewrite maxTokens', async () => {
  const llm = createLLM(responsesConfig('http://127.0.0.1:1'));
  const message = [{ role: 'user', content: 'x' }];
  for (const request of [
    { model: 'r-1', messages: message, stop: ['END'] },
    { model: 'r-1', messages: message, seed: 1 },
    { model: 'r-1', messages: message, topK: 5 },
    { model: 'r-1', messages: message, thinking: 'enabled' },
  ]) {
    await assert.rejects(
      () => llm.chat(request),
      (error) => error.code === 'UNSUPPORTED_FEATURE',
      JSON.stringify(request),
    );
  }
  await assert.rejects(
    () => llm.chat({ model: 'r-1', messages: message, maxTokens: 8 }),
    (error) => error.code === 'INVALID_REQUEST' && /至少为 16/.test(error.message),
  );
});

test('Responses preserves multiple reasoning items in output order for replay', async (t) => {
  const first = {
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'one' }] },
      { type: 'reasoning', id: 'rs_2', summary: [{ type: 'summary_text', text: 'two' }] },
      { type: 'message', id: 'msg_1', content: [{ type: 'output_text', text: 'answer' }] },
    ],
    usage: { input_tokens: 1, output_tokens: 2 },
  };
  const mock = await startMock(({ res, index }) => sendJson(res, index === 0 ? first : {
    status: 'completed',
    output: [{ type: 'message', id: 'msg_2', content: [{ type: 'output_text', text: 'ok' }] }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  const result = await llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.thinking.text, 'one\n\ntwo');
  assert.deepEqual(result.thinking.items.map((item) => item.id), ['rs_1', 'rs_2']);
  assert.equal(result.thinking.item.id, 'rs_2');

  await llm.chat({
    model: 'r-1',
    messages: [
      { role: 'user', content: 'x' },
      { role: 'assistant', content: 'answer', reasoning: result.thinking },
    ],
  });
  const replay = mock.captured[1].body.input;
  assert.equal(replay.length, 4);
  assert.equal(replay[0].role, 'user');
  assert.deepEqual(replay.slice(1, 3).map((item) => item.id), ['rs_1', 'rs_2']);
  assert.equal(replay[3].role, 'assistant');
});

test('Anthropic honors adaptive disabled, rejects orphan/duplicate tool results, and caps cache breakpoints', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());

  const adaptive = baseConfig(mock.url);
  adaptive.families[1].capabilities = { thinkingStyle: 'adaptive', thinking: ['adaptive', 'disabled'] };
  await createLLM(adaptive).chat({
    model: 'claude-1',
    messages: [{ role: 'user', content: 'x' }],
    thinking: 'disabled',
  });
  assert.deepEqual(mock.captured.at(-1).body.thinking, { type: 'disabled' });

  const strict = createLLM(baseConfig('http://127.0.0.1:1'));
  await assert.rejects(
    () => strict.chat({
      model: 'claude-1',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c1', name: 'a', input: {} }] },
        { role: 'tool', toolCallId: 'c1', content: 'one' },
        { role: 'tool', toolCallId: 'c1', content: 'two' },
      ],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /tool_result 重复/.test(error.message),
  );
  await assert.rejects(
    () => strict.chat({
      model: 'claude-1',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'tool', toolCallId: 'c-missing', content: 'orphan' },
      ],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /没有匹配/.test(error.message),
  );

  const cached = baseConfig('http://127.0.0.1:1');
  cached.providers[1].caching = 'explicit';
  const cachedLlm = createLLM(cached);
  await assert.rejects(
    () => cachedLlm.chat({
      model: 'claude-1',
      messages: [
        { role: 'user', id: 'u1', content: '1' },
        { role: 'assistant', id: 'a1', content: '2' },
        { role: 'user', id: 'u2', content: '3' },
        { role: 'assistant', id: 'a2', content: '4' },
      ],
      tools: [{ name: 'clock', parameters: { type: 'object' } }],
      cacheBreakpoints: ['u1', 'a1', 'u2', 'a2'],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /最多支持 4 个缓存断点/.test(error.message),
  );
});

test('discover uses provider-level config and the chat path directory', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url === '/v1/custom/models') {
      sendJson(res, { data: [{ id: 'live-1', context_window: 1234 }] });
      return;
    }
    if (req.url === '/bad/models') {
      sendJson(res, { error: { message: 'discovery denied' } });
      return;
    }
    sendJson(res, {}, 404);
  });
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{
      id: 'p',
      interfaceType: 'openai-chat-completions',
      baseUrl: mock.url,
      path: '/v1/custom/chat/completions',
      apiKey: 'k',
      force: true,
    }, {
      id: 'bad',
      interfaceType: 'openai-chat-completions',
      baseUrl: mock.url,
      apiKey: 'k',
      discover: { path: '/bad/models' },
    }],
    families: [{ id: 'f', match: ['x-', 'live-'], provider: 'p' }],
    // A model-level baseUrl must not hijack provider discovery.
    models: [{ id: 'first', provider: 'p', family: 'f', baseUrl: 'http://127.0.0.1:1' }],
  };
  const llm = createLLM(config);

  const candidates = await llm.refresh('p');
  assert.equal(candidates[0].id, 'live-1');
  assert.equal(mock.captured[0].path, '/v1/custom/models');
  const view = llm.model('live-1', 'p');
  assert.equal(view.source, 'discovered');
  assert.equal(view.force, true);
  assert.equal(view.state, 'ok');
  assert.equal(view.contextWindow, 1234);

  await assert.rejects(
    () => llm.discover('bad'),
    (error) => error.code === 'TRANSPORT' && /discovery denied/.test(error.message),
  );
});

test('createLLM rejects duplicate provider ids', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[1].id = 'mock-chat';
  assert.throws(
    () => createLLM(config),
    (error) => error.code === 'INVALID_CONFIG' && /重复/.test(error.message),
  );
});
