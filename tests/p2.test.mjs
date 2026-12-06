import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

test('null deletes inherited map keys instead of reaching the wire', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
  }));
  t.after(() => mock.close());

  const config = baseConfig(mock.url);
  config.providers[0].fieldMap = { topP: 'custom_top_p' };
  config.families[0].capabilities = { modalities: ['text', 'image'], tools: true };
  config.families[0].defaults = { temperature: 0.5, topP: 0.9 };
  config.models = [{
    id: 'chat-1',
    provider: 'mock-chat',
    family: 'chat',
    capabilities: { modalities: null, tools: null },
    defaults: { temperature: null },
    fieldMap: { topP: null },
  }];
  const llm = createLLM(config);
  const view = llm.model('chat-1');
  assert.deepEqual(view.capabilities, {});
  assert.equal(view.defaults.temperature, undefined);
  assert.equal(view.defaults.topP, 0.9);

  await llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], topP: 0.9 });
  const body = mock.captured[0].body;
  assert.equal(body.temperature, undefined);
  assert.equal(body.custom_top_p, undefined);
  assert.equal(body.top_p, 0.9);
});

test('strict mode reports unknown endpoint mapping and defaults.retry fields', () => {
  const llm = createLLM(baseConfig('http://127.0.0.1:1'), { strict: true });
  const next = baseConfig('http://127.0.0.1:1');
  next.providers[0].embed = { path: '/embeddings', typo: true };
  next.defaults = { retry: { maxAttempts: 2, typo: true } };
  const diagnostics = llm.validate(next);
  assert.ok(diagnostics.some((item) =>
    item.severity === 'error' && item.path === 'providers[0].embed.typo' && item.code === 'UNKNOWN_FIELD'));
  assert.ok(diagnostics.some((item) =>
    item.severity === 'error' && item.path === 'defaults.retry.typo' && item.code === 'UNKNOWN_FIELD'));
});

test('describe redacts nested and URL-embedded secrets but keeps env references', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].baseUrl = 'http://user:pass@127.0.0.1:1/v1?access_token=sk-url-secret&x=1';
  config.providers[0].apiKey = 'sk-real-api-key-123456';
  config.providers[0].apiKeyEnv = 'OPENAI_API_KEY';
  config.providers[0].headers = { 'x-api-key': 'sk-header-secret-12345', 'x-auth-token': 'sk-auth-token-secret' };
  config.providers[0].query = { access_token: 'sk-query-secret', key: 'sk-key-secret' };
  config.providers[0].extraBody = {
    nested: { access_token: 'sk-extra-secret', apiKey: 'sk-api-secret' },
  };
  const described = createLLM(config).describe();
  const provider = described.providers[0];
  const serialized = JSON.stringify(described);
  for (const secret of ['pass', 'sk-url-secret', 'sk-query-secret', 'sk-key-secret', 'sk-extra-secret', 'sk-api-secret', 'sk-header-secret-12345', 'sk-auth-token-secret', 'sk-real-api-key-123456']) {
    assert.equal(serialized.includes(secret), false, `describe leaked ${secret}`);
  }
  assert.equal(provider.apiKeyEnv, 'OPENAI_API_KEY');
  assert.match(provider.baseUrl, /127\.0\.0\.1/);
  assert.match(provider.extraBody.nested.access_token, /…/);
});

test('connect timeout is classified even when fetch rejects with a non-AbortError', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].connectTimeoutMs = 10;
  const fetchStub = (_url, init) => new Promise((_, reject) => {
    if (init.signal.aborted) {
      reject(new Error('fetch aborted'));
      return;
    }
    init.signal.addEventListener('abort', () => reject(new Error('fetch aborted')), { once: true });
  });
  const llm = createLLM(config, { fetch: fetchStub });
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'TRANSPORT' && /连接超时（10ms）/.test(error.message),
  );
});

test('maxAttempts counts the initial request', async (t) => {
  let calls = 0;
  const mock = await startMock(({ res }) => {
    calls += 1;
    res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' });
    res.end(JSON.stringify({ error: { message: 'slow down' } }));
  });
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.providers[0].retry = { maxAttempts: 2, statuses: [429] };
  const llm = createLLM(config);
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'RATE_LIMITED' && error.reason === 'rate-limited',
  );
  assert.equal(calls, 2);
});

test('429 quota exhaustion is distinct from rate limiting', async (t) => {
  const mock = await startMock(({ res }) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'insufficient quota: credit balance is too low' } }));
  });
  t.after(() => mock.close());
  const llm = createLLM(baseConfig(mock.url));
  await assert.rejects(
    () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'QUOTA_EXHAUSTED' && error.reason === 'quota-exhausted',
  );
});

test('raising maxConcurrent through apply wakes queued requests immediately', async (t) => {
  let releaseFirst;
  let markFirstStarted;
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const gate = new Promise((resolve) => { releaseFirst = resolve; });
  const mock = await startMock(async ({ res, index }) => {
    if (index === 0) {
      markFirstStarted();
      await gate;
    }
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
  });
  t.after(() => {
    releaseFirst?.();
    return mock.close();
  });

  const config = baseConfig(mock.url);
  config.providers[0].maxConcurrent = 1;
  const llm = createLLM(config);
  const first = llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'first' }] });
  await firstStarted;
  const second = llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'second' }] });
  await new Promise((resolve) => setTimeout(resolve, 20));

  const next = structuredClone(config);
  next.providers[0].maxConcurrent = 2;
  assert.equal(llm.apply(next).ok, true);
  try {
    const result = await Promise.race([
      second,
      new Promise((_, reject) => setTimeout(() => reject(new Error('queued request was not woken')), 500)),
    ]);
    assert.equal(result.text, 'ok');
  } finally {
    releaseFirst();
    await first;
  }
});

test('provider.family references are reported by validate and provider views', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].family = 'missing-family';
  const llm = createLLM(config);
  assert.ok(llm.validate().some((item) =>
    item.code === 'UNRESOLVED_REF' && item.path === 'providers[0].family'));
  const provider = llm.providers().find((item) => item.id === 'mock-chat');
  assert.equal(provider.state, 'error');
});

test('provider displayName is exposed in ProviderView', () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.providers[0].displayName = 'Mock Chat';
  assert.equal(createLLM(config).providers()[0].displayName, 'Mock Chat');
});
