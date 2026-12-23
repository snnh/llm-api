import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM, loadConfig } from '../dist/index.js';
import { selectArray, selectPath } from '../dist/paths.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

const anthropicJson = (res, overrides = {}) => sendJson(res, {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
  ...overrides,
});

test('path reader keeps wildcard nested arrays intact and rejects malformed expressions', () => {
  assert.deepEqual(selectArray({ data: [[1, 2]] }, '$.data[*]'), [[1, 2]]);
  assert.deepEqual(selectArray({ data: [[1, 2]] }, '$.data'), [[1, 2]]);
  assert.deepEqual(selectPath({ items: [10, 20] }, '$.items.length'), []);
  assert.throws(
    () => selectPath({ a: 1 }, 'not-a-path'),
    (error) => error.code === 'INVALID_CONFIG' && /readPath/.test(error.message),
  );
});

test('loadConfig and saveConfigFile wrap filesystem failures as INVALID_CONFIG', async () => {
  const missing = '/definitely/not/here/config.yaml';
  assert.throws(() => loadConfig(missing), (error) => error.code === 'INVALID_CONFIG');
  const dirConfig = baseConfig('http://127.0.0.1:1');
  const { saveConfigFile } = await import('../dist/index.js');
  assert.throws(
    () => saveConfigFile('/definitely/not/here/config.yaml', dirConfig),
    (error) => error.code === 'INVALID_CONFIG' && /保存配置失败/.test(error.message),
  );
});

test('provider.errors validates status keys and ErrorCode values and maps runtime statuses', async (t) => {
  const invalid = baseConfig('http://127.0.0.1:1');
  invalid.providers[0].errors = { '4xx': 'QUOTA_EXHAUSTED' };
  assert.throws(() => createLLM(invalid), (error) => error.code === 'INVALID_CONFIG');
  const invalidCode = baseConfig('http://127.0.0.1:1');
  invalidCode.providers[0].errors = { '418': 'NOT_A_CODE' };
  assert.throws(() => createLLM(invalidCode), (error) => error.code === 'INVALID_CONFIG');

  const mock = await startMock(({ res }) => sendJson(res, { error: { message: 'teapot' } }, 418));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].errors = { '418': 'QUOTA_EXHAUSTED' };
  config.providers[0].retry = { maxAttempts: 1 };
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'QUOTA_EXHAUSTED' && error.status === 418,
  );
});

test('request token aliases cannot override the computed output budget', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    maxTokens: 64,
    max_tokens: 999,
    max_completion_tokens: 999,
  });
  assert.equal(mock.captured.at(-1).body.max_tokens, 64);
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'x' }],
      extra: { max_tokens: 999 },
    }),
    (error) => error.code === 'INVALID_REQUEST' && /核心字段/.test(error.message),
  );
});

test('Anthropic cache breakpoints recognize every tool_result message id in a merged turn', async (t) => {
  const mock = await startMock(({ res }) => anthropicJson(res));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[1].caching = 'explicit';
  const llm = createLLM(config);
  await llm.chat({
    model: 'claude-1',
    messages: [
      { role: 'assistant', content: '', toolCalls: [
        { id: 't1', name: 'a', input: {} },
        { id: 't2', name: 'b', input: {} },
      ] },
      { role: 'tool', id: 't1', toolCallId: 't1', content: 'r1' },
      { role: 'tool', id: 't2', toolCallId: 't2', content: 'r2' },
    ],
    cacheBreakpoints: ['t1'],
  });
  const body = mock.captured.at(-1).body;
  const toolTurn = body.messages.find((message) => Array.isArray(message.content) &&
    message.content.some((block) => block.type === 'tool_result'));
  assert.ok(toolTurn);
  assert.equal(JSON.stringify(toolTurn).includes('cache_control'), true);
});

test('Anthropic per-message outputConfig.effort requires capability and is sent when allowed', async (t) => {
  const mock = await startMock(({ res }) => anthropicJson(res));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[1].capabilities = { tools: true, thinkingStyle: 'thinking' };
  const strict = createLLM(config);
  await assert.rejects(
    () => strict.chat({
      model: 'claude-1',
      messages: [
        { role: 'system', content: 'x', outputConfig: { effort: 'high' } },
        { role: 'user', content: 'x' },
      ],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /outputConfig/.test(error.message),
  );

  config.families[1].capabilities = { tools: true, thinkingStyle: 'thinking', outputConfigEffort: true };
  const allowed = createLLM(config);
  await allowed.chat({
    model: 'claude-1',
    messages: [
      { role: 'system', content: 'x', outputConfig: { effort: 'high' } },
      { role: 'user', content: 'x' },
    ],
  });
  assert.deepEqual(mock.captured.at(-1).body.messages[0].output_config, { effort: 'high' });
});

test('Anthropic non-SSE stream fallback rejects empty content and maps new stop reasons', async (t) => {
  const mock = await startMock(({ res, body }) => {
    if (body?.stream === true) {
      sendJson(res, { content: [], stop_reason: 'end_turn' });
      return;
    }
    const text = body?.messages?.[0]?.content?.[0]?.text;
    anthropicJson(res, {
      stop_reason: text === 'pause' ? 'pause_turn'
        : text === 'limit' ? 'model_context_window_exceeded' : 'end_turn',
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  const events = [];
  for await (const event of llm.chatStream({ model: 'claude-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
  }
  assert.equal(events.at(-1).type, 'error');
  assert.equal(events.at(-1).error.code, 'EMPTY_RESPONSE');

  const paused = await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content: 'pause' }] });
  assert.equal(paused.stopReason, 'pause_turn');
  const limited = await llm.chat({ model: 'claude-1', messages: [{ role: 'user', content: 'limit' }] });
  assert.equal(limited.stopReason, 'max_tokens');
});

test('OpenAI Chat tool errors downgrade to text unless compat.toolErrorField opts in', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());
  const messages = [{ role: 'tool', toolCallId: 'c1', content: 'boom', isError: true }];
  const defaultLlm = createLLM(baseConfig(mock.url));
  await defaultLlm.chat({ model: 'chat-1', messages });
  const defaultTool = mock.captured.at(-1).body.messages[0];
  assert.equal(defaultTool.content, '[tool error] boom');
  assert.equal(defaultTool.is_error, undefined);

  const config = baseConfig(mock.url);
  config.providers[0].compat = { toolErrorField: true };
  const strict = createLLM(config);
  await strict.chat({ model: 'chat-1', messages });
  const strictTool = mock.captured.at(-1).body.messages[0];
  assert.equal(strictTool.content, 'boom');
  assert.equal(strictTool.is_error, true);
});

test('System One rejects missing/prototype answers and forwards box criteria', async (t) => {
  let mode = 'box';
  const mock = await startMock(({ res }) => {
    if (mode === 'box') {
      sendJson(res, { answers: { boxQ: { type: 'box', box: { top: 1, bottom: 2, left: 3, right: 4 } } } });
    } else if (mode === 'missing') {
      sendJson(res, { answers: {} });
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"answers":{"__proto__":{"type":"noul","noul":0.5},"q":{"type":"noul","noul":0.5}}}');
    }
  });
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'typesafe', interfaceType: 'systemone', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'jev', match: ['jev-'], provider: 'typesafe' }],
  };
  const llm = createLLM(config);
  const result = await llm.decide({
    model: 'jev-1',
    state: 'x',
    questions: { boxQ: { type: 'box', instructions: 'find', criteria: { kind: 'mug' } } },
  });
  assert.equal(mock.captured.at(-1).body.questions.boxQ.criteria.kind, 'mug');
  assert.equal(result.answers.boxQ.type, 'box');

  mode = 'missing';
  await assert.rejects(
    () => llm.decide({ model: 'jev-1', state: 'x', questions: { q: { type: 'noul', instructions: 'yes?' } } }),
    (error) => error.code === 'TRANSPORT' && /缺少问题 q/.test(error.message),
  );

  mode = 'proto';
  await assert.rejects(
    () => llm.decide({ model: 'jev-1', state: 'x', questions: { q: { type: 'noul', instructions: 'yes?' } } }),
    (error) => error.code === 'TRANSPORT' && /保留键/.test(error.message),
  );
});

test('Responses rejects continuation when stored history was truncated', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    id: 'resp_1',
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'resp', match: ['r-'], provider: 'resp', capabilities: { background: true } }],
  };
  const llm = createLLM(config);
  const previous = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
  });
  previous.historyTruncated = true;
  await assert.rejects(
    () => llm.responses.continue(previous, { messages: [{ role: 'user', content: 'more' }] }),
    (error) => error.code === 'INVALID_REQUEST' && /历史/.test(error.message),
  );
  assert.equal(mock.captured.length, 1);
});

test('aggregate accepts a Responses turn containing only hosted web search items', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    id: 'resp_ws',
    status: 'completed',
    output: [{ type: 'web_search_call', id: 'ws_1', status: 'completed' }],
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'resp', match: ['r-'], provider: 'resp' }],
  };
  const result = await createLLM(config).chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.webSearchCalls.length, 1);
  assert.equal(result.webSearchCalls[0].id, 'ws_1');
});

test('image responses reject entries without url or b64_json', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { data: [{ revised_prompt: 'x' }] }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].image = { readPath: '$.data[*]' };
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.image({ model: 'chat-1', prompt: 'cat' }),
    (error) => error.code === 'TRANSPORT' && /url 或 b64_json/.test(error.message),
  );
});

test('apply ignores object key order and keeps unrelated discovery results', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/models')) {
      sendJson(res, { data: [{ id: 'd-1' }] });
      return;
    }
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers.push({ id: 'other', interfaceType: 'openai-chat-completions', baseUrl: `${mock.url}/other`, apiKey: 'k' });
  const llm = createLLM(config);
  await llm.refresh('mock-chat');
  assert.ok(llm.model('d-1'));

  const reorder = (value) => {
    if (Array.isArray(value)) return value.map(reorder);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reorder(child)]));
    }
    return value;
  };
  const reordered = reorder(config);
  const result = llm.apply(reordered);
  assert.equal(result.ok, true);
  assert.deepEqual(result.changed, []);
  assert.ok(llm.model('d-1'));

  const changed = structuredClone(reordered);
  changed.providers[1].displayName = 'Other';
  const applied = llm.apply(changed);
  assert.equal(applied.ok, true);
  assert.ok(llm.model('d-1'));
});
