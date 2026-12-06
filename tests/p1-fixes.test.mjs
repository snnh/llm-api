import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM, LLMError } from '../dist/index.js';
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

const chatJson = (res) => sendJson(res, {
  choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 1, completion_tokens: 1 },
});

const anthropicJson = (res) => sendJson(res, {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

test('Responses accepts object function arguments in non-stream and stream responses', async (t) => {
  const tool = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: { city: 'Paris' } };
  const mock = await startMock(({ res, body }) => {
    if (body.stream) {
      sendSse(res, [
        { data: { type: 'response.output_item.added', output_index: 0, item: tool } },
        { data: { type: 'response.completed', response: { status: 'completed', output: [tool] } } },
      ]);
      return;
    }
    sendJson(res, { status: 'completed', output: [tool], usage: { input_tokens: 1, output_tokens: 1 } });
  });
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  const plain = await llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.deepEqual(plain.toolCalls[0].input, { city: 'Paris' });

  const events = [];
  for await (const event of llm.chatStream({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  const call = events.find((event) => event.type === 'tool_call');
  assert.deepEqual(call.input, { city: 'Paris' });
  assert.equal(events.at(-1).stopReason, 'tool_use');
});

test('Responses maps content_filter and truncation to the right stop reasons', async (t) => {
  const mock = await startMock(({ res, body }) => {
    if (body.stream) {
      sendSse(res, [
        { data: { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', id: 'fc_1', call_id: 'c1', name: 'lookup', arguments: { q: 1 } } } },
      ]);
      return;
    }
    sendJson(res, {
      status: 'incomplete',
      incomplete_details: { reason: 'content_filter' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  const filtered = await llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(filtered.stopReason, 'refusal');

  const events = [];
  for await (const event of llm.chatStream({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.ok(events.some((event) => event.type === 'tool_call'));
  assert.equal(events.at(-1).stopReason, 'error');
});

test('Responses delta-only streams preserve text and reasoning item metadata', async (t) => {
  const mock = await startMock(({ res }) => sendSse(res, [
    { data: { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'hello' } },
    { data: { type: 'response.output_item.added', output_index: 1, item: { type: 'reasoning', id: 'rs_1' } } },
    { data: { type: 'response.reasoning_summary_text.delta', output_index: 1, delta: 'think' } },
    'data: [DONE]\n\n',
  ]));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));
  const events = [];
  for await (const event of llm.chatStream({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  const textEnd = events.find((event) => event.type === 'text_end');
  assert.equal(textEnd.itemId, 'msg_1');
  const thinkingEnd = events.find((event) => event.type === 'thinking_end');
  assert.equal(thinkingEnd.text, 'think');
  assert.equal(thinkingEnd.signature, 'rs_1');
  assert.equal(thinkingEnd.item.id, 'rs_1');
});

test('deferLoading capability is required for both deferredTools and per-tool flags', async () => {
  const llm = createLLM(baseConfig('http://127.0.0.1:1'));
  for (const model of ['chat-1', 'claude-1']) {
    await assert.rejects(
      () => llm.chat({
        model,
        messages: [{ role: 'user', content: 'x' }],
        tools: [{ name: 'slow', parameters: { type: 'object' }, deferLoading: true }],
      }),
      (error) => error.code === 'INVALID_REQUEST' && /deferLoading/.test(error.message),
    );
  }
});

test('provider hints disambiguate duplicate aliases and provider/model addresses resolve', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/messages')) anthropicJson(res);
    else chatJson(res);
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.models = [
    { id: 'a-model', aliases: ['fast'], provider: 'mock-chat', family: 'chat' },
    { id: 'b-model', aliases: ['fast'], provider: 'mock-anthropic', family: 'claude' },
  ];
  const llm = createLLM(config);

  await llm.chat({ model: 'fast', provider: 'mock-anthropic', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.model, 'b-model');
  assert.ok(mock.captured.at(-1).path.endsWith('/messages'));
  assert.equal(llm.model('fast', 'mock-anthropic').id, 'b-model');
  assert.equal(llm.model('fast').id, 'a-model');

  await llm.chat({ model: 'mock-anthropic/fast', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.model, 'b-model');
  assert.equal(llm.model('mock-anthropic/fast').id, 'b-model');
});

test('discovered models support provider/model addressing and ignore invalid metadata', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url === '/v1/models') {
      sendJson(res, { data: [
        { id: 'live-1', context_window: 1234, max_output_tokens: 100 },
        { id: 'bad-meta', context_window: -1, max_output_tokens: 1.5 },
        { id: 'huge-meta', context_window: 1.5, max_output_tokens: Number.MAX_SAFE_INTEGER + 1 },
      ] });
      return;
    }
    chatJson(res);
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families.push({ id: 'live', match: ['live-'], provider: 'mock-chat' });
  const llm = createLLM(config);

  const candidates = await llm.refresh('mock-chat');
  assert.equal(candidates.find((item) => item.id === 'bad-meta').contextWindow, undefined);
  assert.equal(candidates.find((item) => item.id === 'bad-meta').maxOutput, undefined);
  assert.equal(candidates.find((item) => item.id === 'huge-meta').contextWindow, undefined);
  assert.equal(candidates.find((item) => item.id === 'live-1').contextWindow, 1234);

  await llm.chat({ model: 'mock-chat/live-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.model, 'live-1');
  assert.equal(llm.model('mock-chat/live-1').contextWindow, 1234);
  assert.equal(llm.model('bad-meta', 'mock-chat').contextWindow, 256000);
});

test('embed sorts by index and rejects count mismatches', async (t) => {
  const mock = await startMock(({ res, body }) => {
    if (body.input[0] === 'a') {
      sendJson(res, { data: [{ embedding: [2], index: 1 }, { embedding: [1], index: 0 }] });
      return;
    }
    sendJson(res, { data: [{ embedding: [3], index: 0 }] });
  });
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));

  const outOfOrder = await llm.embed({ model: 'chat-1', input: ['a', 'b'] });
  assert.deepEqual(outOfOrder.vectors, [[1], [2]]);
  await assert.rejects(
    () => llm.embed({ model: 'chat-1', input: ['c', 'd'] }),
    (error) => error.code === 'TRANSPORT' && /数量/.test(error.message),
  );
});

test('image data URLs are normalized instead of double-prefixed', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/messages')) anthropicJson(res);
    else chatJson(res);
  });
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  const content = [{ type: 'image', data: 'data:image/png;base64,AAAA', mediaType: 'image/jpeg' }];

  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content }] });
  assert.equal(mock.captured.at(-1).body.messages[0].content[0].image_url.url, 'data:image/png;base64,AAAA');

  await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content }] });
  assert.deepEqual(mock.captured.at(-1).body.messages[0].content[0].source, {
    type: 'base64', media_type: 'image/png', data: 'AAAA',
  });
});

test('abort during an error-body read remains ABORTED, not a status error', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(500, { 'content-type': 'application/json' });
    res.write('{"error":');
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].bodyIdleTimeoutMs = 1_000;
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'x' }],
      signal: AbortSignal.timeout(50),
    }),
    (error) => error.code === 'ABORTED',
  );
});

test('createLLM validateOnCreate opt-in rejects initial config errors', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].baseUrl = 'not-a-url';
  assert.doesNotThrow(() => createLLM(config));
  assert.throws(
    () => createLLM(config, { validateOnCreate: true }),
    (error) => error.code === 'INVALID_CONFIG' && /baseUrl/.test(error.message),
  );
});

test('Anthropic folds top-level system into the first user and keeps plain system messages without beta', async (t) => {
  const mock = await startMock(({ res }) => anthropicJson(res));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[1].compat = { systemPrompt: 'message' };
  const llm = createLLM(config);

  await llm.chat({
    model: 'claude-1',
    system: 'policy',
    messages: [
      { role: 'assistant', content: 'prior' },
      { role: 'user', content: 'question' },
    ],
  });
  const body = mock.captured.at(-1).body;
  assert.equal(body.system, undefined);
  assert.equal(body.messages[1].content[0].text, 'policy');

  const plain = createLLM(baseConfig(mock.url));
  await plain.chat({
    model: 'claude-1',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'system', content: 'from now on be terse' },
    ],
  });
  const plainBody = mock.captured.at(-1).body;
  assert.equal(plainBody.messages[1].role, 'system');
  assert.equal(plainBody.messages[1].content[0].text, 'from now on be terse');
  assert.equal(mock.captured.at(-1).headers['anthropic-beta'], undefined);
});

test('LLMError JSON serialization includes message and context', () => {
  const error = new LLMError('TRANSPORT', 'boom', { status: 502, provider: 'p', model: 'm' });
  assert.deepEqual(JSON.parse(JSON.stringify(error)), {
    name: 'LLMError',
    code: 'TRANSPORT',
    message: 'boom',
    status: 502,
    provider: 'p',
    model: 'm',
  });
});
