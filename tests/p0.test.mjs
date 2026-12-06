import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createLLM, loadConfig, saveConfigFile } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

const PRESET = 'presets/mainstream-2026-12.config.yaml';
const jsonResponse = (res) => sendJson(res, {
  content: [{ type: 'text', text: 'ok' }],
  stop_reason: 'end_turn',
  usage: { input_tokens: 1, output_tokens: 1 },
});

test('zhipu preset sends the Anthropic-compatible /v1/messages path', async (t) => {
  const mock = await startMock(({ res }) => jsonResponse(res));
  t.after(() => mock.close());
  const config = loadConfig(PRESET);
  const zhipu = config.providers.find((provider) => provider.id === 'zhipu');
  assert.equal(zhipu.path, '/v1/messages');
  zhipu.baseUrl = `${mock.url}/api/anthropic`;
  zhipu.apiKey = 'test-key';
  delete zhipu.apiKeyEnv;

  await createLLM(config).chat({ model: 'glm-5.3', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured[0].path, '/api/anthropic/v1/messages');
});

test('describe and provider views redact credentials, signatures and plural secret keys', () => {
  const secret = 'sk-live-1234567890abcdef';
  const config = {
    version: 1,
    providers: [{
      id: 'mock',
      interfaceType: 'openai-chat-completions',
      baseUrl: `http://user:pass@127.0.0.1:1/v1?access_token=${secret}&X-Amz-Signature=sig-secret&api-version=1`,
      apiKey: secret,
      headers: {
        authorization: 'Bearer header-secret',
        'X-Amz-Signature': 'signature-secret',
        'x-keep': 'plain',
      },
      query: { token: 'query-secret', 'api-version': 'v1' },
      apiKeys: [secret],
      fieldMap: { maxTokens: 'max_completion_tokens', topP: 'custom_top_p' },
      compat: { maxTokensField: 'max_completion_tokens' },
      extraBody: {
        nested: { credentials: [secret] },
        plain: 'kept',
      },
    }],
    families: [{ id: 'default', match: ['chat-'], provider: 'mock' }],
  };
  const llm = createLLM(config);
  const described = llm.describe();
  const serialized = JSON.stringify(described);
  assert.equal(serialized.includes(secret), false);
  assert.equal(serialized.includes('header-secret'), false);
  assert.equal(serialized.includes('signature-secret'), false);
  assert.equal(serialized.includes('query-secret'), false);
  assert.equal(serialized.includes('pass@'), false);

  const provider = described.providers[0];
  assert.notEqual(provider.baseUrl, config.providers[0].baseUrl);
  assert.equal(provider.baseUrl.includes('access_token'), true);
  assert.equal(provider.baseUrl.includes(secret), false);
  assert.equal(provider.query['api-version'], 'v1');
  assert.notEqual(provider.query.token, 'query-secret');
  assert.notEqual(provider.headers.authorization, 'Bearer header-secret');
  assert.notEqual(provider.headers['X-Amz-Signature'], 'signature-secret');
  assert.notEqual(provider.apiKeys[0], secret);
  assert.notEqual(provider.extraBody.nested.credentials[0], secret);
  assert.equal(provider.extraBody.plain, 'kept');
  assert.equal(provider.fieldMap.maxTokens, 'max_completion_tokens');
  assert.equal(provider.fieldMap.topP, 'custom_top_p');
  assert.equal(provider.compat.maxTokensField, 'max_completion_tokens');

  const view = llm.providers()[0];
  assert.ok(view.baseUrl);
  assert.equal(view.baseUrl.includes(secret), false);
  assert.equal(view.baseUrl.includes('user:pass'), false);
});

test('fieldMap and maxTokensField cannot replace wire-owned fields', async (t) => {
  const mock = await startMock(({ res }) => jsonResponse(res));
  t.after(() => mock.close());

  const mapped = baseConfig(mock.url);
  mapped.providers[0].fieldMap = { topP: 'messages' };
  const mappedLlm = createLLM(mapped);
  assert.ok(mappedLlm.validate().some((diagnostic) =>
    diagnostic.severity === 'error' && diagnostic.path.endsWith('fieldMap.topP'),
  ));
  await assert.rejects(
    () => mappedLlm.chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], topP: 0.5 }),
    (error) => error.code === 'INVALID_CONFIG' && /fieldMap\.topP/.test(error.message),
  );

  const collided = baseConfig(mock.url);
  collided.providers[0].fieldMap = { topP: 'temperature' };
  await assert.rejects(
    () => createLLM(collided).chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }], topP: 0.5 }),
    (error) => error.code === 'INVALID_CONFIG' && /fieldMap\.topP/.test(error.message),
  );

  const badMax = baseConfig(mock.url);
  badMax.providers[0].compat = { maxTokensField: 'messages' };
  await assert.rejects(
    () => createLLM(badMax).chat({ model: 'chat-1', messages: [{ role: 'user', content: 'x' }] }),
    (error) => error.code === 'INVALID_CONFIG' && /maxTokensField/.test(error.message),
  );

  const anthropic = baseConfig(mock.url);
  anthropic.providers[1].compat = { maxTokensField: 'max_tokens' };
  await createLLM(anthropic).chat({ model: 'claude-1', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(mock.captured.at(-1).body.max_tokens, 65536);
});

test('toolFields cannot replace tool name, schema, description or deferLoading', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.families[0].capabilities = { tools: true, deferLoading: true };
  config.providers[0].toolFields = {
    name: 'bad',
    description: 'bad',
    parameters: { type: 'string' },
    function: { name: 'bad' },
    defer_loading: false,
    cache_control: { type: 'ephemeral' },
    custom: 'kept',
  };
  const llm = createLLM(config);
  const diagnostics = llm.validate();
  for (const key of ['name', 'description', 'parameters', 'function', 'defer_loading', 'cache_control']) {
    assert.ok(diagnostics.some((diagnostic) =>
      diagnostic.severity === 'error' && diagnostic.path.endsWith(`toolFields.${key}`),
    ), `missing toolFields.${key} diagnostic`);
  }
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: 'x' }],
      tools: [{ name: 'real-tool', description: 'real', parameters: { type: 'object' } }],
      deferredTools: ['real-tool'],
    }),
    (error) => error.code === 'INVALID_CONFIG' && /toolFields/.test(error.message),
  );
});

test('save follows a symlink instead of replacing it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-symlink-'));
  const target = path.join(dir, 'target.json');
  const link = path.join(dir, 'config.json');
  writeFileSync(target, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
  }));
  symlinkSync(target, link);

  const config = loadConfig(link);
  config.providers[0].displayName = 'saved-through-link';
  await createLLM(config, { source: link }).save();

  assert.equal(lstatSync(link).isSymbolicLink(), true);
  assert.equal(readlinkSync(link), target);
  const saved = JSON.parse(readFileSync(target, 'utf8'));
  assert.equal(saved.providers[0].displayName, 'saved-through-link');
});

test('save removes its temporary file when the atomic rename fails', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-save-fail-'));
  const targetDir = path.join(dir, 'target');
  mkdirSync(targetDir);
  assert.throws(() => saveConfigFile(targetDir, {
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions' }],
  }));
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp')), []);
});
