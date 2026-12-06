import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

const responsesConfig = (url) => ({
  version: 1,
  providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${url}/v1`, apiKey: 'k' }],
  families: [{ id: 'resp', match: ['r-'], provider: 'resp' }],
});

test('discovered models resolve through family or provider-level draft', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/models')) {
      sendJson(res, { data: [{ id: 'disc-1', context_length: 4321 }, { id: 'other-1' }] });
      return;
    }
    sendJson(res, { choices: [{ message: { content: 'disc ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => mock.close());
  const config = {
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-chat-completions', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [{ id: 'disc', match: ['disc-'], provider: 'p', capabilities: { tools: true } }],
  };
  const llm = createLLM(config);
  await llm.refresh('p');

  const view = llm.model('disc-1', 'p');
  assert.equal(view.source, 'discovered');
  assert.equal(view.state, 'ok');
  assert.equal(view.contextWindow, 4321);
  assert.equal(view.capabilities.tools, true);

  const result = await llm.chat({ model: 'disc-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'disc ok');
  assert.equal(mock.captured.at(-1).body.model, 'disc-1');

  const unmatched = llm.model('other-1', 'p');
  assert.equal(unmatched.source, 'discovered');
  assert.equal(unmatched.state, 'ok');
  assert.deepEqual(unmatched.capabilities, {});
  const draft = await llm.chat({ model: 'other-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(draft.text, 'disc ok');
  assert.equal(mock.captured.at(-1).body.model, 'other-1');
});

test('regex-only family errors are visible to validate and block apply', () => {
  const base = baseConfig('http://127.0.0.1:1');
  const llm = createLLM(base);
  const next = baseConfig('http://127.0.0.1:1');
  next.models = [];
  next.families = [{
    id: 'rx',
    match: ['^chat-\\d+$'],
    provider: 'mock-chat',
    fieldMap: { topP: 'messages' },
  }];

  const diagnostics = llm.validate(next);
  assert.ok(diagnostics.some((item) =>
    item.severity === 'error' && item.path === 'families[rx].fieldMap.topP' && /核心字段/.test(item.message)));

  const applied = llm.apply(next);
  assert.equal(applied.ok, false);
  assert.ok(applied.diagnostics.some((item) => item.path === 'families[rx].fieldMap.topP'));
});

test('apply rejects newly inherited errors and reports root-level unknown changes', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.models = [{ id: 'chat-1', provider: 'mock-chat', family: 'chat' }];
  config.customRoot = 'before';
  const llm = createLLM(config);

  const broken = structuredClone(config);
  broken.providers = broken.providers.filter((provider) => provider.id !== 'mock-chat');
  const rejected = llm.apply(broken);
  assert.equal(rejected.ok, false);
  assert.ok(rejected.diagnostics.some((item) =>
    item.severity === 'error' && item.code === 'UNRESOLVED_REF' && /mock-chat/.test(item.message)));

  const changed = structuredClone(config);
  changed.customRoot = 'after';
  const events = [];
  llm.onConfigChange((event) => events.push(event));
  const accepted = llm.apply(changed);
  assert.equal(accepted.ok, true);
  assert.ok(accepted.changed.includes('config:root:update'));
  assert.deepEqual(events.at(-1).global, ['config:root:update']);
});

test('empty messages/content and misplaced images are rejected before transport', async () => {
  const llm = createLLM(baseConfig('http://127.0.0.1:1'));
  const cases = [
    { name: 'empty messages', request: { model: 'chat-1', messages: [] }, pattern: /至少需要一条/ },
    { name: 'empty user content', request: { model: 'chat-1', messages: [{ role: 'user', content: [] }] }, pattern: /content 不能为空/ },
    { name: 'empty assistant content', request: { model: 'chat-1', messages: [{ role: 'assistant', content: '' }] }, pattern: /content 不能为空/ },
  ];
  for (const item of cases) {
    await assert.rejects(
      () => llm.chat(item.request),
      (error) => error.code === 'INVALID_REQUEST' && item.pattern.test(error.message) &&
        error.provider === 'mock-chat' && error.model === 'chat-1',
      item.name,
    );
  }

  const image = { type: 'image', data: 'AAAA', mediaType: 'image/png' };
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'assistant', content: [image] }] }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /assistant/.test(error.message) &&
      error.provider === 'mock-chat' && error.model === 'chat-1',
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'calling', toolCalls: [{ id: 'c1', name: 'clock', input: {} }] },
        { role: 'tool', toolCallId: 'c1', content: [image] },
      ],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /tool/.test(error.message),
  );
});

test('Responses surfaces 200 error envelopes and failed statuses as TRANSPORT', async (t) => {
  const mock = await startMock(({ res, body }) => {
    if (body.model === 'r-envelope') {
      sendJson(res, { base_resp: { status_code: 1001, status_msg: 'quota exhausted' }, output: [] });
      return;
    }
    sendJson(res, { status: 'failed', incomplete_details: { reason: 'server_error' }, output: [] });
  });
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  await assert.rejects(
    () => llm.chat({ model: 'r-envelope', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /quota exhausted/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({ model: 'r-failed', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /server_error/.test(error.message),
  );
});

test('Anthropic rawBody still requests mid-conversation beta headers', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  await llm.chat({
    model: 'claude-1',
    rawBody: {
      model: 'claude-x',
      max_tokens: 16,
      messages: [
        {
          role: 'system',
          content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'clock' } }],
          output_config: { effort: 'high' },
        },
        { role: 'user', content: [{ type: 'text', text: 'x' }] },
      ],
    },
  });
  const beta = String(mock.captured[0].headers['anthropic-beta'] ?? '');
  assert.match(beta, /mid-conversation-tool-changes/);
  assert.match(beta, /mid-conversation-output-config/);
});

test('describe masks subscription keys and client secrets nested in extraBody', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].headers = {
    'x-subscription-key': 'secret-subscription-key',
    'x-client-secret': 'secret-client-value',
  };
  config.providers[0].extraBody = {
    nested: { subscriptionKey: 'secret-extra-subscription', credentials: { client_secret: 'secret-extra-client' } },
  };
  const serialized = JSON.stringify(createLLM(config).describe());
  for (const secret of ['secret-subscription-key', 'secret-client-value', 'secret-extra-subscription', 'secret-extra-client']) {
    assert.equal(serialized.includes(secret), false, `describe leaked ${secret}`);
  }
});

test('maxBufferedBytes aborts slow consumers with a byte-limit error', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (let index = 0; index < 10; index += 1) {
      res.write(`data: {"choices":[{"delta":{"content":"${index}"}}]}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.defaults = { maxBufferedBytes: 100 };
  const llm = createLLM(config);
  const events = [];
  for await (const event of llm.chatStream({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] })) {
    events.push(event);
    if (event.type === 'text_delta') await new Promise((resolve) => setTimeout(resolve, 20));
    if (event.type === 'error') break;
  }
  assert.ok(events.some((event) => event.type === 'text_delta'));
  assert.ok(events.some((event) => event.type === 'error' && /字节上限/.test(event.error.message)));
});

test('retry.networkErrors retries fetch failures only when enabled', async () => {
  const success = () => new Response(JSON.stringify({
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }), { status: 200, headers: { 'content-type': 'application/json' } });

  let enabledCalls = 0;
  const enabledFetch = async () => {
    enabledCalls += 1;
    if (enabledCalls === 1) throw new TypeError('dns failure');
    return success();
  };
  const enabledConfig = baseConfig('http://127.0.0.1:1');
  enabledConfig.providers[0].retry = { maxAttempts: 2, statuses: [], networkErrors: true };
  const result = await createLLM(enabledConfig, { fetch: enabledFetch })
    .chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'ok');
  assert.equal(enabledCalls, 2);

  let disabledCalls = 0;
  const disabledFetch = async () => {
    disabledCalls += 1;
    throw new TypeError('dns failure');
  };
  const disabledConfig = baseConfig('http://127.0.0.1:1');
  disabledConfig.providers[0].retry = { maxAttempts: 3, statuses: [] };
  await assert.rejects(
    () => createLLM(disabledConfig, { fetch: disabledFetch })
      .chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /dns failure/.test(error.message),
  );
  assert.equal(disabledCalls, 1);
});

test('Anthropic cache breakpoints must reference existing message ids', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[1].caching = 'explicit';
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({
      model: 'claude-1',
      messages: [
        { role: 'user', id: 'u1', content: '1' },
        { role: 'assistant', id: 'a1', content: '2' },
      ],
      cacheBreakpoints: ['missing-id'],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /不存在的消息 id/.test(error.message) &&
      error.provider === 'mock-anthropic' && error.model === 'claude-1',
  );
});

test('discovered models chat through a provider-level draft without any family', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.url.endsWith('/models')) {
      sendJson(res, { data: [{ id: 'plain-1', context_length: 2000 }] });
      return;
    }
    sendJson(res, { choices: [{ message: { content: 'draft ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => mock.close());
  const llm = createLLM({
    version: 1,
    providers: [{ id: 'p', interfaceType: 'openai-chat-completions', baseUrl: `${mock.url}/v1`, apiKey: 'k' }],
    families: [],
  });

  await llm.refresh('p');
  const view = llm.model('plain-1', 'p');
  assert.equal(view.source, 'discovered');
  assert.equal(view.state, 'ok');
  assert.equal(view.contextWindow, 2000);
  assert.deepEqual(view.capabilities, {});
  assert.ok(llm.models().some((item) => item.id === 'plain-1'));

  const result = await llm.chat({ model: 'plain-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.text, 'draft ok');
  assert.equal(mock.captured.at(-1).body.model, 'plain-1');
});
