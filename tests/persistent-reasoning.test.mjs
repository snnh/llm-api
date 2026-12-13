import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { sendJson, startMock } from './helpers/mock.mjs';

const config = (url, overrides = {}) => ({
  version: 1,
  providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${url}/v1`, apiKey: 'test-key' }],
  families: [{
    id: 'resp',
    match: ['r-'],
    provider: 'resp',
    capabilities: {
      tools: true,
      background: true,
      persistentReasoning: true,
      responsesEncryptedReplay: true,
      thinkingStyle: 'effort_only',
      ...overrides,
    },
  }],
});

const queued = { id: 'resp_1', status: 'queued', output: [] };
const completed = {
  id: 'resp_1',
  status: 'completed',
  service_tier: 'default',
  output: [
    { type: 'reasoning_deadline', id: 'rd_1', deadline: '2026-12-08T14:00:00Z', reason: 'activated' },
    { type: 'current_time_reminder', id: 'ctr_1', current_time: '2026-12-07T14:20:00Z' },
    { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
  ],
  usage: { input_tokens: 2, output_tokens: 3 },
};

test('create builds persistent reasoning request and wait parses timing items', async (t) => {
  let polls = 0;
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'GET') {
      polls += 1;
      sendJson(res, polls === 1 ? { id: 'resp_1', status: 'in_progress', output: [] } : completed);
      return;
    }
    sendJson(res, queued);
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const job = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'work' }],
    persistentReasoning: '24h',
    reasoningMode: 'standard',
    backgroundOptions: { completionWindow: 'soonest', continuationId: 'task-1' },
  });
  assert.equal(job.status, 'queued');
  assert.equal(mock.captured[0].path, '/v1/responses');
  assert.equal(mock.captured[0].body.background, true);
  assert.deepEqual(mock.captured[0].body.reasoning, { experimental: { persistent: { deadline: '24h' } } });
  assert.deepEqual(mock.captured[0].body.tools, [{ type: 'clock' }]);
  assert.deepEqual(mock.captured[0].body.background_options, { completion_window: 'soonest', continuation_id: 'task-1' });
  assert.equal(mock.captured[0].body.effort, undefined);

  const done = await llm.responses.wait(job.id, { intervalMs: 1, timeoutMs: 500 });
  assert.equal(done.status, 'completed');
  assert.equal(done.outputText, 'done');
  assert.equal(done.reasoningDeadline.deadline, '2026-12-08T14:00:00Z');
  assert.equal(done.currentTime, '2026-12-07T14:20:00Z');
  assert.equal(done.output.length, 3);
  assert.equal(polls, 2);
});

test('stored and stateless continuations use the right replay shape', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'GET') {
      sendJson(res, completed);
      return;
    }
    if (req.url.includes('/resp_')) {
      sendJson(res, { ...completed, id: 'resp_2', output: [{ type: 'message', content: [{ type: 'output_text', text: 'next' }] }] });
      return;
    }
    sendJson(res, queued);
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const stored = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'first' }],
    persistentReasoning: '24h',
  });
  const storedDone = await llm.responses.wait(stored.id, { intervalMs: 1, timeoutMs: 500 });
  await llm.responses.continue(storedDone, {
    messages: [{ role: 'tool', toolCallId: 'call_1', content: '{"ok":true}' }],
  });
  const storedBody = mock.captured.at(-1).body;
  assert.equal(storedBody.previous_response_id, 'resp_1');
  assert.equal(storedBody.input.length, 1);
  assert.equal(storedBody.input[0].type, 'function_call_output');
  assert.deepEqual(storedBody.tools, [{ type: 'clock' }]);
  assert.deepEqual(storedBody.reasoning, { experimental: { persistent: { deadline: '24h' } } });

  const stateless = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'first' }],
    persistentReasoning: '24h',
    store: false,
  });
  const statelessDone = await llm.responses.wait(stateless.id, { intervalMs: 1, timeoutMs: 500 });
  await llm.responses.continue(statelessDone, {
    messages: [{ role: 'user', content: 'more' }],
  });
  const statelessBody = mock.captured.at(-1).body;
  assert.equal(statelessBody.previous_response_id, undefined);
  assert.equal(statelessBody.store, false);
  assert.deepEqual(statelessBody.include, ['reasoning.encrypted_content']);
  assert.equal(statelessBody.input[0].role, 'user');
  assert.equal(statelessBody.input[1].type, 'reasoning_deadline');
  assert.equal(statelessBody.input[2].type, 'current_time_reminder');
  assert.equal(statelessBody.input[3].type, 'message');
  assert.equal(statelessBody.input[4].content[0].text, 'more');
});

test('persistent capability and wire conflicts are rejected before transport', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, queued));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url, { persistentReasoning: false, background: true }));

  await assert.rejects(
    llm.responses.create({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
      persistentReasoning: '24h',
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /persistentReasoning/.test(error.message),
  );
  await assert.rejects(
    llm.responses.create({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
      persistentReasoning: '24h',
      effort: 'high',
    }),
    (error) => error.code === 'INVALID_REQUEST',
  );
  await assert.rejects(
    llm.responses.create({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
      persistentReasoning: '24h',
      configurationUpdates: [{ reasoning: { effort: 'high' } }],
    }),
    (error) => error.code === 'INVALID_REQUEST',
  );
  assert.equal(mock.captured.length, 0);
});

test('cancel calls the cancel endpoint and exposes cancelled status', async (t) => {
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'POST' && req.url.endsWith('/cancel')) {
      sendJson(res, { id: 'resp_1', status: 'cancelled', output: [] });
      return;
    }
    sendJson(res, queued);
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  const job = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
  });
  const cancelled = await llm.responses.cancel(job.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(mock.captured.at(-1).path.endsWith('/resp_1/cancel'));
});


test('chat rejects background requests and exposes Responses output items', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, completed));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const result = await llm.chat({ model: 'r-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(result.responseId, 'resp_1');
  assert.equal(result.outputItems.length, 3);
  assert.equal(result.reasoningDeadline.deadline, '2026-12-08T14:00:00Z');
  assert.equal(result.currentTime, '2026-12-07T14:20:00Z');

  await assert.rejects(
    llm.chat({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
      persistentReasoning: '24h',
    }),
    (error) => error.code === 'INVALID_REQUEST' && /llm\.responses/.test(error.message),
  );
});

test('renewDeadline appends a configuration_update after the new input', async (t) => {
  let posts = 0;
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'GET') {
      sendJson(res, completed);
      return;
    }
    posts += 1;
    if (posts === 1) {
      sendJson(res, queued);
      return;
    }
    sendJson(res, { id: 'resp_2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'next' }] }] });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  const job = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'work' }],
    persistentReasoning: '24h',
  });
  const done = await llm.responses.wait(job.id, { intervalMs: 1, timeoutMs: 500 });
  await llm.responses.continue(done, { renewDeadline: true });
  const body = mock.captured.at(-1).body;
  assert.equal(body.previous_response_id, 'resp_1');
  assert.equal(body.input.length, 1);
  assert.deepEqual(body.input[0], {
    type: 'configuration_update',
    reasoning: { experimental: { persistent: { deadline: '24h' } } },
  });
  assert.deepEqual(body.reasoning, { experimental: { persistent: { deadline: '24h' } } });
});

test('slow background windows force the standard service tier', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, queued));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    backgroundOptions: { completionWindow: '2h' },
  });
  assert.equal(mock.captured[0].body.background_options.completion_window, '2h');
  assert.equal(mock.captured[0].body.service_tier, 'default');

  await assert.rejects(
    llm.responses.create({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
      backgroundOptions: { completionWindow: '8h' },
      serviceTier: 'fast',
    }),
    (error) => error.code === 'INVALID_REQUEST',
  );
});

test('background capability is required for responses.create', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, queued));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url, { background: false }));
  await assert.rejects(
    llm.responses.create({
      model: 'r-1',
      messages: [{ role: 'user', content: 'x' }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /background/.test(error.message),
  );
  assert.equal(mock.captured.length, 0);
});

test('failed response snapshots return failed status instead of throwing', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    id: 'resp_fail',
    status: 'failed',
    error: { code: 'server_error', message: 'boom' },
    output: [],
  }));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  const response = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.equal(response.status, 'failed');
  assert.equal(response.error.message, 'boom');
  assert.equal(response.error.code, 'server_error');
});

test('incomplete snapshots with truncated tool arguments return status', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    id: 'resp_partial',
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'slow', arguments: '{"x":' }],
  }));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  const response = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
  });
  assert.equal(response.status, 'incomplete');
  assert.equal(response.stopReason, 'max_tokens');
  assert.equal(response.toolCalls.length, 0);
  assert.equal(response.output[0].type, 'function_call');
});

test('continuation repeats non-persistent reasoning and response defaults', async (t) => {
  let posts = 0;
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'GET') {
      sendJson(res, completed);
      return;
    }
    posts += 1;
    sendJson(res, posts === 1
      ? { id: 'resp_n1', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'first' }] }] }
      : { id: 'resp_n2', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'second' }] }] });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  const first = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'x' }],
    effort: 'high',
    jsonMode: true,
    maxTokens: 100,
    temperature: 0.2,
  });
  await llm.responses.continue(first, {
    messages: [{ role: 'user', content: 'y' }],
  });
  const body = mock.captured.at(-1).body;
  assert.deepEqual(body.reasoning, { effort: 'high' });
  assert.deepEqual(body.text, { format: { type: 'json_object' } });
  assert.equal(body.max_output_tokens, 100);
  assert.equal(body.temperature, 0.2);
});

test('timing items carry forward when later snapshots omit them', async (t) => {
  let posts = 0;
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'GET') {
      sendJson(res, {
        id: 'resp_1',
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'snapshot' }] }],
      });
      return;
    }
    posts += 1;
    if (posts === 1) {
      sendJson(res, completed);
      return;
    }
    sendJson(res, {
      id: 'resp_2',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'next' }] }],
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const first = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'first' }],
    persistentReasoning: '24h',
  });
  assert.equal(first.reasoningDeadline.deadline, '2026-12-08T14:00:00Z');
  assert.equal(first.currentTime, '2026-12-07T14:20:00Z');
  await assert.rejects(
    llm.responses.continue(first, { signal: 'not-an-abort-signal' }),
    (error) => error.code === 'INVALID_REQUEST' && /signal/.test(error.message),
  );

  const snapshot = await llm.responses.retrieve(first.id);
  assert.equal(snapshot.reasoningDeadline.deadline, '2026-12-08T14:00:00Z');
  assert.equal(snapshot.currentTime, '2026-12-07T14:20:00Z');

  const next = await llm.responses.continue(snapshot, {
    messages: [{ role: 'user', content: 'next' }],
  });
  assert.equal(next.reasoningDeadline.deadline, '2026-12-08T14:00:00Z');
  assert.equal(next.currentTime, '2026-12-07T14:20:00Z');
});

test('switching from stateless to stored replays history once without previous_response_id', async (t) => {
  let posts = 0;
  const mock = await startMock(({ res }) => {
    posts += 1;
    sendJson(res, {
      id: `resp_${posts}`,
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: `turn-${posts}` }] }],
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const first = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'first' }],
    persistentReasoning: '24h',
    store: false,
  });
  const second = await llm.responses.continue(first, {
    messages: [{ role: 'user', content: 'second' }],
    store: true,
  });
  const switchBody = mock.captured.at(-1).body;
  assert.equal(switchBody.store, true);
  assert.equal(switchBody.previous_response_id, undefined);
  assert.equal(switchBody.input[0].role, 'user');
  assert.equal(switchBody.input[0].content[0].text, 'first');
  assert.equal(switchBody.input[1].type, 'message');
  assert.equal(switchBody.input[2].content[0].text, 'second');

  await llm.responses.continue(second, {
    messages: [{ role: 'user', content: 'third' }],
  });
  const storedBody = mock.captured.at(-1).body;
  assert.equal(storedBody.previous_response_id, 'resp_2');
  assert.equal(storedBody.input.length, 1);
});

test('stateless continuation merges include values instead of dropping encrypted reasoning', async (t) => {
  let posts = 0;
  const mock = await startMock(({ res }) => {
    posts += 1;
    sendJson(res, {
      id: `resp_${posts}`,
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const first = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'first' }],
    persistentReasoning: '24h',
    extra: { include: ['custom.include'] },
  });
  assert.deepEqual([...mock.captured[0].body.include].sort(), ['custom.include', 'reasoning.encrypted_content']);
  await llm.responses.continue(first, {
    messages: [{ role: 'user', content: 'second' }],
    store: false,
  });
  const body = mock.captured.at(-1).body;
  assert.deepEqual([...body.include].sort(), ['custom.include', 'reasoning.encrypted_content']);
});

test('an explicit empty tools array clears inherited tools', async (t) => {
  let posts = 0;
  const mock = await startMock(({ res }) => {
    posts += 1;
    sendJson(res, {
      id: `resp_${posts}`,
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const first = await llm.responses.create({
    model: 'r-1',
    messages: [{ role: 'user', content: 'first' }],
    persistentReasoning: '24h',
    tools: [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }],
  });
  await llm.responses.continue(first, {
    messages: [{ role: 'user', content: 'second' }],
    tools: [],
  });
  assert.deepEqual(mock.captured.at(-1).body.tools, [{ type: 'clock' }]);
});

test('responses.create rejects a streaming rawBody before transport', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, queued));
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));
  await assert.rejects(
    llm.responses.create({
      model: 'r-1',
      messages: [],
      rawBody: { stream: true, input: 'x' },
    }),
    (error) => error.code === 'INVALID_REQUEST' && /rawBody/.test(error.message),
  );
  assert.equal(mock.captured.length, 0);
});

test('retrieved responses reconstruct continuation defaults for another client', async (t) => {
  let posts = 0;
  const external = {
    id: 'resp_external',
    model: 'r-1',
    status: 'completed',
    store: true,
    instructions: 'system from the first process',
    service_tier: 'default',
    reasoning: { experimental: { persistent: { deadline: '24h' } } },
    tools: [
      { type: 'function', name: 'lookup', parameters: { type: 'object' } },
      { type: 'clock' },
    ],
    output: [{ type: 'message', content: [{ type: 'output_text', text: 'ready' }] }],
  };
  const mock = await startMock(({ res, req }) => {
    if (req.method === 'GET') {
      sendJson(res, external);
      return;
    }
    posts += 1;
    sendJson(res, {
      id: `resp_${posts}`,
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'continued' }] }],
    });
  });
  t.after(() => mock.close());
  const llm = createLLM(config(mock.url));

  const retrieved = await llm.responses.retrieve('resp_external');
  assert.equal(retrieved.continuation.store, true);
  assert.equal(retrieved.continuation.persistentReasoning, '24h');
  await llm.responses.continue(retrieved, {
    messages: [{ role: 'user', content: 'continue' }],
  });
  const body = mock.captured.at(-1).body;
  assert.equal(body.previous_response_id, 'resp_external');
  assert.equal(body.instructions, 'system from the first process');
  assert.deepEqual(body.reasoning, { experimental: { persistent: { deadline: '24h' } } });
  assert.deepEqual(body.tools, external.tools);
});
