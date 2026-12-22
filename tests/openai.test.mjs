import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, sendSse, startMock } from './helpers/mock.mjs';

test('chat() sends only model + messages when nothing else is configured', async () => {
  const mock = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  const llm = createLLM(baseConfig(mock.url));
  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(Object.keys(mock.captured[0].body).sort(), ['messages', 'model']);
  assert.equal(mock.captured[0].body.stream, undefined);
  await mock.close();
});

test('config defaults are not force-sent; only explicit request values reach the wire', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }] }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].defaults = { temperature: 0.5, topP: 0.7, topK: 5, maxTokens: 1024 };
  config.families[0].maxOutput = 4096;
  const llm = createLLM(config);

  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(Object.keys(mock.captured[0].body).sort(), ['messages', 'model']);

  await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    temperature: 0,
    topP: 0.2,
    maxTokens: 64,
  });
  assert.equal(mock.captured[1].body.temperature, 0);
  assert.equal(mock.captured[1].body.top_p, 0.2);
  assert.equal(mock.captured[1].body.max_tokens, 64);

  config.families[0].defaults.apply = true;
  const withDefaults = createLLM(config);
  await withDefaults.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[2].body.temperature, 0.5);
  assert.equal(mock.captured[2].body.top_p, 0.7);
  assert.equal(mock.captured[2].body.max_tokens, 1024);

  await withDefaults.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], temperature: 0, maxTokens: 8 });
  assert.equal(mock.captured[3].body.temperature, 0);
  assert.equal(mock.captured[3].body.max_tokens, 8);
});

test('terminalEvent: optional turns a missing [DONE] into a truncated success', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].compat = { terminalEvent: 'optional' };
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) events.push(event);
  assert.equal(events.filter((event) => event.type === 'text_delta').map((event) => event.text).join(''), 'partial');
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).stopReason, 'end_turn');
  assert.equal(events.at(-1).truncated, true);
});

test('invalid tool arguments use INVALID_TOOL_ARGUMENTS with a structured reason', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{
      message: {
        content: '',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'clock', arguments: '{"tz":' } }],
      },
      finish_reason: 'tool_calls',
    }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'INVALID_TOOL_ARGUMENTS' && error.reason === 'tool-arguments-invalid',
  );
});

test('chatStream assembles tool arguments across frames and reports usage', async () => {
  const mock = await startMock(({ res }) => sendSse(res, [
    { data: { choices: [{ delta: { content: 'Hel' } }] } },
    { data: { choices: [{ delta: { content: 'lo' } }] } },
    { data: { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'clock', arguments: '{"tz":' } }] } }] } },
    { data: { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"UTC"}' } }] } }] } },
    { data: { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5 } } },
    'data: [DONE]\n\n',
  ]));
  const llm = createLLM(baseConfig(mock.url));
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) events.push(event);
  assert.equal(events.filter((e) => e.type === 'text_delta').map((e) => e.text).join(''), 'Hello');
  const call = events.find((e) => e.type === 'tool_call');
  assert.deepEqual(call.input, { tz: 'UTC' });
  assert.equal(call.id, 'c1');
  const usage = events.find((e) => e.type === 'usage');
  assert.equal(usage.inputTokens, 10);
  assert.equal(usage.outputTokens, 5);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.at(-1).stopReason, 'tool_use');
  assert.equal(mock.captured[0].body.stream, true);
  await mock.close();
});

test('includeUsage adds stream_options only when enabled', async () => {
  const mock = await startMock(({ res }) => sendSse(res, ['data: [DONE]\n\n']));
  const config = baseConfig(mock.url);
  config.providers[0].includeUsage = true;
  const llm = createLLM(config);
  for await (const _ of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) { /* drain */ }
  assert.deepEqual(mock.captured[0].body.stream_options, { include_usage: true });
  await mock.close();
});

test('thinking style and effort are sent verbatim, never mapped', async () => {
  const mock = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { thinkingStyle: 'effort_only' };
  const llm = createLLM(config);
  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], effort: 'ultra' });
  assert.equal(mock.captured[0].body.reasoning_effort, 'ultra');

  const mock2 = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  const config2 = baseConfig(mock2.url);
  config2.families[0].capabilities = { thinkingStyle: 'thinking' };
  const llm2 = createLLM(config2);
  await llm2.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], thinking: 'enabled' });
  assert.deepEqual(mock2.captured[0].body.thinking, { type: 'enabled' });
  await mock.close();
  await mock2.close();
});

test('reasoning_content is parsed and replayed when reasoningContent is declared', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok', reasoning_content: 'why' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { tools: true, reasoningContent: true };
  const llm = createLLM(config);
  const result = await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'q' }] });
  assert.equal(result.thinking.text, 'why');

  await llm.chat({
    model: 'chat-1',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', reasoning: { text: 'why' }, content: 'ok' },
      { role: 'user', content: 'next' },
    ],
  });
  assert.equal(mock.captured.at(-1).body.messages[1].reasoning_content, 'why');
});

test('extraBody then passthrough then extra; undefined and empty values are dropped', async () => {
  const mock = await startMock(({ res }) => sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
  const config = baseConfig(mock.url);
  config.providers[0].extraBody = { top_k: 40, keep: true };
  const llm = createLLM(config);
  await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    topK: 42,
    extra: { x: 1 },
    temperature: undefined,
    stop: [],
  });
  const body = mock.captured[0].body;
  assert.equal(body.top_k, 42);
  assert.equal(body.keep, true);
  assert.equal(body.x, 1);
  assert.ok(!('temperature' in body));
  assert.ok(!('stop' in body));
  await mock.close();
});

test('401 maps to MISSING_CREDENTIAL with provider and model', async () => {
  const mock = await startMock(({ res }) => sendJson(res, { error: { message: 'bad key' } }, 401));
  const config = baseConfig(mock.url);
  config.providers[0].path = '/unauthorized';
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'MISSING_CREDENTIAL' && error.status === 401 && error.provider === 'mock-chat',
  );
  await mock.close();
});

test('429 is retried with Retry-After before failing the request', async () => {
  let calls = 0;
  const mock = await startMock(({ res }) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
      res.end(JSON.stringify({ error: { message: 'slow down' } }));
      return;
    }
    sendJson(res, { choices: [{ message: { content: 'after retry' }, finish_reason: 'stop' }] });
  });
  const llm = createLLM(baseConfig(mock.url));
  const result = await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'after retry');
  assert.equal(calls, 2);
  await mock.close();
});

test('tool message images pass inline by default in chat completions', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'seen' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { tools: true, modalities: ['text', 'image'] };
  const llm = createLLM(config);
  const result = await llm.chat({
    model: 'chat-1',
    messages: [
      { role: 'user', content: 'look' },
      { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c1', name: 'shot', input: {} }] },
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [
          { type: 'text', text: 'screenshot ready' },
          { type: 'image', data: 'AAAA', mediaType: 'image/png' },
        ],
      },
    ],
  });
  assert.equal(result.text, 'seen');
  const wire = mock.captured[0].body.messages;
  assert.equal(wire.length, 3);
  assert.equal(wire[2].role, 'tool');
  assert.deepEqual(wire[2].content, [
    { type: 'text', text: 'screenshot ready' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
  ]);
});

test('compat.toolImages=extract moves tool images to one trailing user message', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].compat = { toolImages: 'extract' };
  config.families[0].capabilities = { tools: true, modalities: ['text', 'image'] };
  const llm = createLLM(config);
  await llm.chat({
    model: 'chat-1',
    messages: [
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: 'calling',
        toolCalls: [
          { id: 'c1', name: 'shot', input: {} },
          { id: 'c2', name: 'shot', input: {} },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [
          { type: 'text', text: 'first' },
          { type: 'image', data: 'AAAA', mediaType: 'image/png' },
        ],
      },
      {
        role: 'tool',
        toolCallId: 'c2',
        content: [{ type: 'image', data: 'BBBB', mediaType: 'image/png' }],
      },
      { role: 'user', content: 'continue' },
    ],
  });
  const wire = mock.captured[0].body.messages;
  assert.deepEqual(wire.map((message) => message.role), ['user', 'assistant', 'tool', 'tool', 'user', 'user']);
  assert.equal(wire[2].content, 'first');
  assert.equal(wire[3].content, '[Image from tool result]');
  assert.equal(wire[4].role, 'user');
  assert.equal(wire[4].content[0].type, 'text');
  assert.deepEqual(wire[4].content.slice(1), [
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,BBBB' } },
  ]);
  assert.equal(wire[5].content, 'continue');
});

test('compat.toolImages=extract flushes images at the end of the conversation', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].compat = { toolImages: 'extract' };
  config.families[0].capabilities = { tools: true, modalities: ['text', 'image'] };
  await createLLM(config).chat({
    model: 'chat-1',
    messages: [
      { role: 'user', content: 'look' },
      { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c1', name: 'shot', input: {} }] },
      {
        role: 'tool',
        toolCallId: 'c1',
        content: [{ type: 'image', data: 'CCCC', mediaType: 'image/jpeg' }],
      },
    ],
  });
  const wire = mock.captured[0].body.messages;
  assert.deepEqual(wire.map((message) => message.role), ['user', 'assistant', 'tool', 'user']);
  assert.equal(wire[3].content[1].image_url.url, 'data:image/jpeg;base64,CCCC');
});

test('Kimi-style promptCacheOptions maps to chat prompt_cache_options and cache_write_tokens usage', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: 373,
      completion_tokens: 112,
      prompt_tokens_details: { cached_tokens: 20, cache_write_tokens: 256 },
    },
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  const result = await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    promptCacheOptions: { mode: 'implicit', ttl: '1h' },
  });
  assert.deepEqual(mock.captured[0].body.prompt_cache_options, { mode: 'implicit', ttl: '1h' });
  assert.equal(mock.captured[0].body.promptCacheOptions, undefined);
  assert.deepEqual(result.usage, { inputTokens: 373, outputTokens: 112, cacheRead: 20, cacheWrite: 256 });
});

test('streaming chat completions exposes cache_write_tokens usage', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 2,
        prompt_tokens_details: { cached_tokens: 1, cache_write_tokens: 7 },
      },
    })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].includeUsage = true;
  const events = [];
  for await (const event of createLLM(config).chatStream({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
  })) {
    events.push(event);
  }
  const usage = events.find((event) => event.type === 'usage');
  assert.equal(usage.cacheRead, 1);
  assert.equal(usage.cacheWrite, 7);
});
