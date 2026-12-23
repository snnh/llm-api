import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { sendJson, startMock } from './helpers/mock.mjs';

function decisionConfig(url) {
  return {
    version: 1,
    providers: [
      { id: 'typesafe', interfaceType: 'systemone', baseUrl: `${url}/v1`, path: '/systemone', apiKey: 'typesafe-key' },
      { id: 'qwen-decision', interfaceType: 'systemone', baseUrl: `${url}/compatible-mode/v1`, path: '/systemone', apiKey: 'qwen-key' },
      { id: 'cloudflare', interfaceType: 'systemone', baseUrl: `${url}/accounts/acc/ai/run`, path: '/@cf/cloudflare/{model}', apiKey: 'cf-key' },
      { id: 'perplexity', interfaceType: 'systemone', baseUrl: `${url}/v1`, path: '/decisions', apiKey: 'pplx-key' },
      { id: 'openai-decisions', interfaceType: 'openai-decisions', baseUrl: `${url}/v1`, apiKey: 'oai-key' },
      { id: 'chat', interfaceType: 'openai-chat-completions', baseUrl: `${url}/v1`, apiKey: 'chat-key' },
    ],
    families: [
      { id: 'jev', match: ['jev-'], provider: 'typesafe', contextWindow: 64000 },
      { id: 'qwen-decision', match: ['decision-model'], provider: 'qwen-decision', contextWindow: 268288 },
      { id: 'clef', match: ['clef'], provider: 'cloudflare', contextWindow: 65536 },
      { id: 'perplexity-decider', match: ['pplx-decider'], provider: 'perplexity', contextWindow: 256000 },
      { id: 'openai-decisions', match: ['^gpt-6-luna-decisions$'], provider: 'openai-decisions', contextWindow: 1050000 },
      { id: 'chat', match: ['chat-'], provider: 'chat', contextWindow: 128000 },
    ],
    models: [
      {
        id: 'gpt-6-luna-decisions',
        provider: 'openai-decisions',
        family: 'openai-decisions',
        upstream: 'gpt-6-luna',
      },
    ],
  };
}

test('decide maps System One requests and normalizes every answer type', async (t) => {
  const mock = await startMock(({ res }) => {
    sendJson(res, {
      model: 'jev-1.16.0',
      request_id: 'req-1',
      answers: {
        urgent: { type: 'noul', noul: 0.91 },
        team: {
          type: 'choice',
          choice: 'technical',
          confidence: 0.82,
          probabilities: { billing: 0.18, technical: 0.82 },
        },
        severity: {
          type: 'score',
          score: 2.25,
          confidence: 0.9,
          legend: { 0: 'low', 1: 'mid', 2: 'high' },
          probabilities: { 0: 0, 1: 0.75, 2: 0.25 },
        },
        mug: {
          type: 'box',
          box: { top: 0.1, bottom: 0.8, left: 0.2, right: 0.7 },
          confidence: 0.88,
        },
      },
      usage: { input_tokens: 120, output_tokens: 12 },
      latency_ms: 42.5,
    });
  });
  t.after(() => mock.close());

  const llm = createLLM(decisionConfig(mock.url));
  const result = await llm.decide({
    model: 'jev-1.16.0',
    state: { ticket: 'Checkout returns 500', count: 3 },
    questions: {
      urgent: {
        type: 'noul',
        instructions: 'Does this need immediate attention?',
        criteria: { true: 'Outage', false: 'Normal queue' },
      },
      team: {
        type: 'choice',
        instructions: 'Which team should handle this?',
        criteria: { billing: 'Payments', technical: 'Outages' },
      },
      severity: {
        type: 'score',
        instructions: 'How severe is this incident?',
        criteria: ['low', 'mid', 'high'],
      },
      mug: {
        type: 'box',
        instructions: 'the coffee mug in the photo',
      },
    },
    assets: { photo: { type: 'image', format: 'png', data_base64: 'AAAA' } },
    headers: { 'TypeSafe-Danger-Zone-Images': 'true' },
    extra: { model: 'evil', state: 'evil', questions: {}, tag: 'preserved' },
  });

  const capture = mock.captured.at(-1);
  assert.equal(capture.path, '/v1/systemone');
  assert.equal(capture.headers.authorization, 'Bearer typesafe-key');
  assert.equal(capture.headers['typesafe-danger-zone-images'], 'true');
  assert.deepEqual(capture.body, {
    model: 'jev-1.16.0',
    state: { ticket: 'Checkout returns 500', count: 3 },
    questions: {
      urgent: {
        type: 'noul',
        instructions: 'Does this need immediate attention?',
        criteria: { true: 'Outage', false: 'Normal queue' },
      },
      team: {
        type: 'choice',
        instructions: 'Which team should handle this?',
        criteria: { billing: 'Payments', technical: 'Outages' },
      },
      severity: {
        type: 'score',
        instructions: 'How severe is this incident?',
        criteria: ['low', 'mid', 'high'],
      },
      mug: {
        type: 'box',
        instructions: 'the coffee mug in the photo',
      },
    },
    assets: { photo: { type: 'image', format: 'png', data_base64: 'AAAA' } },
    tag: 'preserved',
  });

  assert.equal(result.model, 'jev-1.16.0');
  assert.equal(result.provider, 'typesafe');
  assert.equal(result.requestId, 'req-1');
  assert.equal(result.latencyMs, 42.5);
  assert.deepEqual(result.usage, { inputTokens: 120, outputTokens: 12, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(result.answers, {
    urgent: { type: 'noul', probability: 0.91 },
    team: {
      type: 'choice',
      choice: 'technical',
      confidence: 0.82,
      probabilities: { billing: 0.18, technical: 0.82 },
    },
    severity: {
      type: 'score',
      score: 2.25,
      confidence: 0.9,
      probabilities: { 0: 0, 1: 0.75, 2: 0.25 },
      legend: { 0: 'low', 1: 'mid', 2: 'high' },
    },
    mug: {
      type: 'box',
      box: { top: 0.1, bottom: 0.8, left: 0.2, right: 0.7 },
      confidence: 0.88,
    },
  });
});

test('System One supports Alibaba decision-model images and Cloudflare {model} paths', async (t) => {
  const mock = await startMock(({ res, body }) => {
    if (body.model === 'decision-model') {
      sendJson(res, {
        model: 'decision-model',
        answers: { refund: { type: 'noul', noul: 0.77 } },
        usage: { input_tokens: 55 },
        latency_ms: 48.7,
      });
      return;
    }
    sendJson(res, {
      model: 'clef-2',
      answers: { urgent: { type: 'noul', noul: 0.63 } },
      usage: { input_tokens: 20 },
    });
  });
  t.after(() => mock.close());

  const llm = createLLM(decisionConfig(mock.url));
  const qwen = await llm.decide({
    model: 'decision-model',
    state: 'Customer asks for a refund.',
    images: [{ url: 'https://example.test/ticket.png' }],
    questions: { refund: { type: 'noul', instructions: 'Is this about a refund?' } },
  });
  let capture = mock.captured.at(-1);
  assert.equal(capture.path, '/compatible-mode/v1/systemone');
  assert.equal(capture.headers.authorization, 'Bearer qwen-key');
  assert.deepEqual(capture.body, {
    model: 'decision-model',
    state: 'Customer asks for a refund.',
    questions: { refund: { type: 'noul', instructions: 'Is this about a refund?' } },
    images: [{ url: 'https://example.test/ticket.png' }],
  });
  assert.deepEqual(qwen.answers.refund, { type: 'noul', probability: 0.77 });
  assert.equal(qwen.usage.inputTokens, 55);
  assert.equal(qwen.latencyMs, 48.7);

  const clef = await llm.decide({
    model: 'clef-2',
    state: { message: 'Checkout is down' },
    questions: { urgent: { type: 'noul', instructions: 'Is this urgent?' } },
  });
  capture = mock.captured.at(-1);
  assert.equal(capture.path, '/accounts/acc/ai/run/@cf/cloudflare/clef-2');
  assert.equal(capture.headers.authorization, 'Bearer cf-key');
  assert.equal(capture.body.model, 'clef-2');
  assert.deepEqual(clef.answers.urgent, { type: 'noul', probability: 0.63 });
});

test('Perplexity Decisions maps mode, locate questions, and grounding results', async (t) => {
  const mock = await startMock(({ res }) => {
    sendJson(res, {
      model: 'pplx-decider-latest',
      answers: {
        supported: { type: 'noul', noul: 0.998 },
        email: {
          type: 'locate',
          spans: [{ start: 4, end: 24, text: 'help@example.com', score: 0.99, search_result: 0 }],
        },
      },
      usage: { input_tokens: 1663, output_tokens: 1, tool_calls_details: { search_web: { invocation: 1 } } },
      search_results: [{ title: 'NASA', url: 'https://example.test/nasa', snippet: 'JWST launched in 2021' }],
      fetched_results: [{ url: 'https://example.test/page', text: 'page text' }],
    });
  });
  t.after(() => mock.close());

  const llm = createLLM(decisionConfig(mock.url));
  const result = await llm.decide({
    model: 'pplx-decider-latest',
    state: 'Email help@example.com about the launch.',
    mode: 'web_grounding',
    maxStaleness: 3600,
    questions: {
      supported: { type: 'noul', instructions: 'Is the claim supported?' },
      email: { type: 'locate', instructions: 'email address' },
    },
  });
  const capture = mock.captured.at(-1);
  assert.equal(capture.path, '/v1/decisions');
  assert.equal(capture.headers.authorization, 'Bearer pplx-key');
  assert.deepEqual(capture.body, {
    model: 'pplx-decider-latest',
    mode: 'web_grounding',
    max_staleness: 3600,
    state: 'Email help@example.com about the launch.',
    questions: {
      supported: { type: 'noul', instructions: 'Is the claim supported?' },
      email: { type: 'locate', instructions: 'email address' },
    },
  });
  assert.deepEqual(result.answers.email, {
    type: 'locate',
    spans: [{ text: 'help@example.com', start: 4, end: 24, score: 0.99, searchResult: 0 }],
  });
  assert.deepEqual(result.searchResults, [{ title: 'NASA', url: 'https://example.test/nasa', snippet: 'JWST launched in 2021' }]);
  assert.deepEqual(result.fetchedResults, [{ url: 'https://example.test/page', text: 'page text' }]);
  assert.equal(result.usage.inputTokens, 1663);
});

test('OpenAI Decisions maps state/questions, caching fields, and answer arrays', async (t) => {
  const mock = await startMock(({ res }) => {
    sendJson(res, {
      model: 'gpt-6-luna',
      answers: [
        { type: 'predicate', name: 'damaged', probability: 0.95 },
        {
          type: 'choice',
          name: 'team',
          choice: 'billing',
          confidence: 0.8,
          probabilities: [
            { value: 'billing', probability: 0.8 },
            { value: 'technical', probability: 0.2 },
          ],
        },
        {
          type: 'score',
          name: 'severity',
          score: 1.5,
          confidence: 0.7,
          probabilities: [
            { value: 0, label: 'Low', probability: 0.5 },
            { value: 1, label: 'High', probability: 0.5 },
          ],
        },
        { type: 'refusal', name: 'secret' },
      ],
      usage: {
        input_tokens: 42,
        input_tokens_details: { cached_tokens: 10, cache_write_tokens: 5 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 42,
      },
    });
  });
  t.after(() => mock.close());

  const llm = createLLM(decisionConfig(mock.url));
  const result = await llm.decide({
    model: 'gpt-6-luna-decisions',
    state: { ticket: { body: 'Broken screen on delivery' } },
    questions: {
      damaged: { type: 'noul', instructions: 'Does the ticket report damage?' },
      team: {
        type: 'choice',
        instructions: 'Which team should handle this?',
        criteria: { billing: 'Payments and refunds', technical: null },
      },
      severity: {
        type: 'score',
        instructions: 'How severe is the issue?',
        criteria: ['Low', 'High'],
      },
      secret: { type: 'noul', instructions: 'Does this contain secrets?' },
    },
    promptCacheKey: 'tenant:42',
    promptCacheOptions: { mode: 'explicit', ttl: '30m' },
    safetyIdentifier: 'user-123',
  });

  const capture = mock.captured.at(-1);
  assert.equal(capture.path, '/v1/decisions');
  assert.equal(capture.headers.authorization, 'Bearer oai-key');
  assert.deepEqual(capture.body, {
    model: 'gpt-6-luna',
    input: [{
      role: 'user',
      content: [{ type: 'input_json', data: { ticket: { body: 'Broken screen on delivery' } } }],
    }],
    questions: [
      { type: 'predicate', name: 'damaged', instructions: 'Does the ticket report damage?' },
      {
        type: 'choice',
        name: 'team',
        instructions: 'Which team should handle this?',
        choices: [
          { value: 'billing', description: 'Payments and refunds' },
          { value: 'technical' },
        ],
      },
      {
        type: 'score',
        name: 'severity',
        instructions: 'How severe is the issue?',
        levels: [{ label: 'Low' }, { label: 'High' }],
      },
      { type: 'predicate', name: 'secret', instructions: 'Does this contain secrets?' },
    ],
    prompt_cache_key: 'tenant:42',
    prompt_cache_options: { mode: 'explicit', ttl: '30m' },
    safety_identifier: 'user-123',
  });

  assert.equal(result.model, 'gpt-6-luna');
  assert.equal(result.provider, 'openai-decisions');
  assert.deepEqual(result.usage, { inputTokens: 42, outputTokens: 0, cacheRead: 10, cacheWrite: 5 });
  assert.deepEqual(result.answers.damaged, { type: 'noul', probability: 0.95 });
  assert.deepEqual(result.answers.team, {
    type: 'choice',
    choice: 'billing',
    confidence: 0.8,
    probabilities: { billing: 0.8, technical: 0.2 },
  });
  assert.deepEqual(result.answers.severity, {
    type: 'score',
    score: 1.5,
    confidence: 0.7,
    probabilities: { 0: 0.5, 1: 0.5 },
    legend: { 0: 'Low', 1: 'High' },
  });
  assert.deepEqual(result.answers.secret, { type: 'refusal', name: 'secret' });
});

test('OpenAI Decisions maps string and conversation state, and preserves question names', async (t) => {
  const mock = await startMock(({ res }) => {
    sendJson(res, {
      model: 'gpt-6-luna',
      answers: [{ type: 'predicate', probability: 0.4 }],
      usage: { input_tokens: 1, output_tokens: 0 },
    });
  });
  t.after(() => mock.close());

  const llm = createLLM(decisionConfig(mock.url));
  await llm.decide({
    model: 'gpt-6-luna-decisions',
    state: 'plain text state',
    questions: { ok: { type: 'noul', instructions: 'Is it ok?' } },
  });
  assert.equal(mock.captured.at(-1).body.input, 'plain text state');

  const messages = [
    { role: 'system', content: 'be terse' },
    { role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
  ];
  const result = await llm.decide({
    model: 'gpt-6-luna-decisions',
    state: messages,
    questions: { ok: { type: 'noul', instructions: 'Is it ok?' } },
  });
  assert.deepEqual(mock.captured.at(-1).body.input, messages);
  assert.deepEqual(result.answers.ok, { type: 'noul', probability: 0.4 });
});

test('decide validates request shape and wire-specific capabilities', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    model: 'x',
    answers: { ok: { type: 'noul', noul: 0.5 } },
    usage: { input_tokens: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(decisionConfig(mock.url));
  const base = {
    model: 'jev-1.16.0',
    state: 'x',
    questions: { ok: { type: 'noul', instructions: 'ok?' } },
  };

  await assert.rejects(
    llm.decide({ ...base, questions: {} }),
    (error) => error.code === 'INVALID_REQUEST' && /questions 不能为空/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ model: 'jev-1.16.0', questions: base.questions }),
    (error) => error.code === 'INVALID_REQUEST' && /state/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ ...base, image: { url: 'https://a' }, images: [{ url: 'https://b' }] }),
    (error) => error.code === 'INVALID_REQUEST' && /最多只能出现一个/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ ...base, promptCacheOptions: { ttl: '5m' } }),
    (error) => error.code === 'INVALID_REQUEST' && /ttl/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ ...base, promptCacheOptions: { mode: 'implicit' } }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /System One/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ ...base, model: 'gpt-6-luna-decisions', mode: 'web_grounding' }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /OpenAI Decisions/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ ...base, model: 'gpt-6-luna-decisions', image: { url: 'https://a' } }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /image/.test(error.message),
  );
  await assert.rejects(
    llm.decide({
      ...base,
      model: 'gpt-6-luna-decisions',
      questions: { where: { type: 'locate', instructions: 'email' } },
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /locate/.test(error.message),
  );
  await assert.rejects(
    llm.decide({
      ...base,
      model: 'gpt-6-luna-decisions',
      questions: { ok: { type: 'noul', instructions: 'ok?', criteria: { true: 'yes' } } },
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /criteria/.test(error.message),
  );
  await assert.rejects(
    llm.decide({
      ...base,
      model: 'gpt-6-luna-decisions',
      questions: { team: { type: 'choice', instructions: 'team?', criteria: { only: 'one' } } },
    }),
    (error) => error.code === 'INVALID_REQUEST' && /至少需要 2 个选项/.test(error.message),
  );
  await assert.rejects(
    llm.chat({ model: 'jev-1.16.0', messages: [{ role: 'user', content: 'hi' }] }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /llm\.decide\(\)/.test(error.message),
  );
  await assert.rejects(
    llm.decide({ ...base, model: 'chat-1' }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /llm\.chat\(\)/.test(error.message),
  );
});

test('decide surfaces missing answers and HTTP errors', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, { error: { message: 'invalid model' } }, 400));
  t.after(() => mock.close());
  const llm = createLLM({
    version: 1,
    providers: [{ id: 'p', interfaceType: 'systemone', baseUrl: `${mock.url}/v1`, path: '/systemone', apiKey: 'k' }],
    families: [{ id: 'f', match: ['m-'], provider: 'p', contextWindow: 1000 }],
  });
  const request = {
    model: 'm-1',
    state: 'x',
    questions: { ok: { type: 'noul', instructions: 'ok?' } },
  };
  await assert.rejects(
    llm.decide(request),
    (error) => error.code === 'INVALID_REQUEST' && /invalid model/.test(error.message),
  );
  // A malformed 200 body without `answers` is a transport error.
  const badMock = await startMock(({ res }) => sendJson(res, { model: 'm-1', usage: { input_tokens: 1 } }));
  t.after(() => badMock.close());
  const badLlm = createLLM({
    version: 1,
    providers: [{ id: 'p', interfaceType: 'systemone', baseUrl: `${badMock.url}/v1`, path: '/systemone', apiKey: 'k' }],
    families: [{ id: 'f', match: ['m-'], provider: 'p', contextWindow: 1000 }],
  });
  await assert.rejects(
    badLlm.decide(request),
    (error) => error.code === 'TRANSPORT' && /answers/.test(error.message),
  );
});
