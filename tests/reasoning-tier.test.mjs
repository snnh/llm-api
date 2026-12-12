import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, sendSse, startMock } from './helpers/mock.mjs';

const responsesConfig = (url, capabilities = {}) => ({
  version: 1,
  providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${url}/v1`, apiKey: 'test-key' }],
  families: [{
    id: 'resp',
    match: ['r-'],
    provider: 'resp',
    capabilities: {
      tools: true,
      thinkingStyle: 'effort_only',
      reasoningModes: ['standard', 'pro'],
      serviceTiers: ['fast', 'priority', 'custom-x'],
      ...capabilities,
    },
  }],
});

const responsesOk = (res) => sendJson(res, {
  status: 'completed',
  service_tier: 'default',
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
  usage: { input_tokens: 1, output_tokens: 1 },
});

test('Responses sends mode/effort/tier only when both request and declaration match', async (t) => {
  const mock = await startMock(({ res }) => responsesOk(res));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  const result = await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    reasoningMode: 'pro',
    effort: 'high',
    serviceTier: 'fast',
  });
  assert.deepEqual(mock.captured[0].body.reasoning, { mode: 'pro', effort: 'high' });
  assert.equal(mock.captured[0].body.service_tier, 'fast');
  assert.equal(result.serviceTier, 'default');

  await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    reasoningMode: 'standard',
  });
  assert.deepEqual(mock.captured[1].body.reasoning, { mode: 'standard' });

  await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    serviceTier: 'custom-x',
  });
  assert.equal(mock.captured[2].body.service_tier, 'custom-x');

  await llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[3].body.reasoning, undefined);
  assert.equal(mock.captured[3].body.service_tier, undefined);
});

test('undeclared mode/tier is omitted instead of inferred, including aliases', async (t) => {
  const mock = await startMock(({ res }) => responsesOk(res));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url, {
    reasoningModes: ['standard'],
    serviceTiers: ['fast'],
  }));

  await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    reasoningMode: 'pro',
    serviceTier: 'priority',
  });
  assert.equal(mock.captured[0].body.reasoning, undefined);
  assert.equal(mock.captured[0].body.service_tier, undefined);

  await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    reasoningMode: 'standard',
    serviceTier: 'fast',
  });
  assert.deepEqual(mock.captured[1].body.reasoning, { mode: 'standard' });
  assert.equal(mock.captured[1].body.service_tier, 'fast');
});

test('force bypasses only the declaration gate and still needs a request value', async (t) => {
  const mock = await startMock(({ res }) => responsesOk(res));
  t.after(() => mock.close());
  const config = responsesConfig(mock.url, { reasoningModes: [], serviceTiers: [] });
  config.force = true;
  const llm = createLLM(config);

  await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    reasoningMode: 'pro',
    serviceTier: 'ultra-custom',
  });
  assert.deepEqual(mock.captured[0].body.reasoning, { mode: 'pro' });
  assert.equal(mock.captured[0].body.service_tier, 'ultra-custom');

  await llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[1].body.reasoning, undefined);
  assert.equal(mock.captured[1].body.service_tier, undefined);
});

test('Chat Completions supports serviceTier and returns the actual tier', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    service_tier: 'fast',
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { tools: true, serviceTiers: ['fast'] };
  const llm = createLLM(config);

  const result = await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    serviceTier: 'fast',
  });
  assert.equal(mock.captured[0].body.service_tier, 'fast');
  assert.equal(result.serviceTier, 'fast');

  await llm.chat({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    serviceTier: 'priority',
  });
  assert.equal(mock.captured[1].body.service_tier, undefined);
});

test('mode/tier are rejected on unsupported protocols and invalid requests', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
  }));
  t.after(() => mock.close());
  const gemini = createLLM({
    version: 1,
    providers: [{ id: 'gemini', interfaceType: 'gemini-generate-content', baseUrl: `${mock.url}/v1beta`, apiKey: 'k' }],
    families: [{ id: 'g', match: ['gemini-'], provider: 'gemini', capabilities: { serviceTiers: ['fast'] } }],
  });
  await assert.rejects(
    () => gemini.chat({
      model: 'gemini-4-argon',
      messages: [{ role: 'user', content: 'x' }],
      serviceTier: 'fast',
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /serviceTier 只在 OpenAI/.test(error.message),
  );

  const chat = createLLM(baseConfig(mock.url));
  await assert.rejects(
    () => chat.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'x' }],
      reasoningMode: 'pro',
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /reasoningMode 只在 openai-responses/.test(error.message),
  );
  await assert.rejects(
    () => chat.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'x' }],
      reasoningMode: 'ultra',
    }),
    (error) => error.code === 'INVALID_REQUEST' && /reasoningMode/.test(error.message),
  );
  await assert.rejects(
    () => chat.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'x' }],
      serviceTier: '',
    }),
    (error) => error.code === 'INVALID_REQUEST' && /serviceTier/.test(error.message),
  );
});

test('extraBody, extra and passthrough cannot inject or override adapter-owned mode fields', async (t) => {
  const mock = await startMock(({ res }) => responsesOk(res));
  t.after(() => mock.close());

  const blockedConfig = responsesConfig(mock.url, { reasoningModes: ['standard'], serviceTiers: ['fast'] });
  blockedConfig.providers[0].extraBody = {
    service_tier: 'ultrafast',
    reasoning: { mode: 'pro' },
  };
  const blocked = createLLM(blockedConfig);
  assert.ok(blocked.validate().some((item) =>
    item.severity === 'error' && /extraBody 不允许覆盖核心字段/.test(item.message)));
  assert.equal(blocked.model('r-1').state, 'error');

  const llm = createLLM(responsesConfig(mock.url, { reasoningModes: ['standard'], serviceTiers: ['fast'] }));
  await llm.chat({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    service_tier: 'ultrafast',
    reasoning: { mode: 'pro' },
  });
  assert.equal(mock.captured[0].body.service_tier, undefined);
  assert.equal(mock.captured[0].body.reasoning, undefined);

  await assert.rejects(
    () => llm.chat({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
      serviceTier: 'fast',
      reasoningMode: 'standard',
      extra: { service_tier: 'ultrafast', reasoning: { mode: 'pro' } },
    }),
    (error) => error.code === 'INVALID_REQUEST' && /核心字段/.test(error.message),
  );
  assert.equal(mock.captured.length, 1);
});

test('Responses streaming returns the actual service tier', async (t) => {
  const mock = await startMock(({ res }) => sendSse(res, [
    {
      event: 'response.output_text.delta',
      data: { type: 'response.output_text.delta', delta: 'ok', output_index: 0 },
    },
    {
      event: 'response.completed',
      data: {
        type: 'response.completed',
        response: {
          status: 'completed',
          service_tier: 'fast',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
    },
  ]));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url, { serviceTiers: ['fast'] }));

  let done;
  for await (const event of llm.chatStream({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    serviceTier: 'fast',
  })) {
    if (event.type === 'done') done = event;
  }
  assert.equal(done?.serviceTier, 'fast');
  assert.equal(mock.captured[0].body.service_tier, 'fast');
});
