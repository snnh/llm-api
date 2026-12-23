import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startMock } from './helpers/mock.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');

function startServer(configPath, extraArgs = []) {
  const child = spawn(
    process.execPath,
    ['examples/web/server.mjs', '--config', configPath, '--port', '0', ...extraArgs],
    { cwd: repoRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let output = '';
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`web server startup timed out: ${output}`)), 5_000);
    const onData = (chunk) => {
      output += chunk.toString();
      const match = /llm-api web reference: (http:\/\/127\.0\.0\.1:\d+)/.exec(output);
      if (!match) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve(match[1]);
    };
    child.stdout.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      if (code === null) return;
      clearTimeout(timer);
      reject(new Error(`web server exited ${code}: ${output}`));
    });
  });
  return { child, ready };
}

/** Raw HTTP is required to spoof the Host header the way a rebinding attack does. */
function rawRequest(base, pathname, headers = {}, method = 'GET', body) {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: url.hostname,
      port: Number(url.port),
      path: pathname,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test('web API exposes state without schema and rejects cross-origin requests', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://user:pass@127.0.0.1:1/v1?access_token=sk-web-secret' }],
    families: [{ id: 'default', match: ['m-'], provider: 'mock' }],
  }));

  const { child, ready } = startServer(configPath);
  t.after(() => {
    child.kill();
  });

  const base = await ready;
  const stateResponse = await fetch(`${base}/api/state`);
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  assert.equal(state.configPath, configPath);
  assert.equal('schema' in state, false);
  assert.ok(Array.isArray(state.models));
  assert.ok(Array.isArray(state.providers));
  assert.equal(JSON.stringify(state).includes('sk-web-secret'), false);
  assert.equal(JSON.stringify(state).includes('user:pass'), false);
  assert.equal(state.providers[0].baseUrl.includes('sk-web-secret'), false);
  const modelUtils = await fetch(`${base}/model-utils.js`);
  assert.equal(modelUtils.status, 200);
  assert.match(await modelUtils.text(), /modelIdFor/);
  assert.equal(modelUtils.headers.get('x-frame-options'), 'DENY');
  assert.match(modelUtils.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal((await fetch(`${base}/__proto__`)).status, 404);

  const cross = await fetch(`${base}/api/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: '{}',
  });
  assert.equal(cross.status, 403);

  const crossSite = await fetch(`${base}/api/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: '{}',
  });
  assert.equal(crossSite.status, 403);

  const same = await fetch(`${base}/api/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: { version: 1, providers: [] } }),
  });
  assert.equal(same.status, 200);
  const result = await same.json();
  assert.ok(Array.isArray(result.diagnostics));

  const emptyPrompt = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ model: 'mock', prompt: '   ' }),
  });
  assert.equal(emptyPrompt.status, 400);

  const next = {
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:2' }],
    families: [{ id: 'default', match: ['m-'], provider: 'mock' }],
  };
  const apply = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: next }),
  });
  assert.equal(apply.status, 200);
  assert.equal((await apply.json()).ok, true);

  const save = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: next }),
  });
  assert.equal(save.status, 200);
  assert.equal((await save.json()).ok, true);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).providers[0].baseUrl, 'http://127.0.0.1:2');
});

test('web API rejects DNS-rebinding Host headers even when Origin matches', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-rebind-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
  }));
  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;
  const port = new URL(base).port;
  const rebindingHeaders = {
    host: `evil.example:${port}`,
    origin: `http://evil.example:${port}`,
    'sec-fetch-site': 'same-origin',
  };
  const rebound = await rawRequest(base, '/api/state', rebindingHeaders);
  assert.equal(rebound.status, 403);
  const reboundWithoutOrigin = await rawRequest(base, '/api/state', {
    host: `evil.example:${port}`,
  });
  assert.equal(reboundWithoutOrigin.status, 403);
  const loopback = await rawRequest(base, '/api/state', {
    host: `127.0.0.1:${port}`,
    origin: base,
  });
  assert.equal(loopback.status, 200);
  const localhost = await rawRequest(base, '/api/state', {
    host: `localhost:${port}`,
    origin: `http://localhost:${port}`,
  });
  assert.equal(localhost.status, 200);
});

test('web API rejects malformed, missing and oversized config payloads', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-errors-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [
      { id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' },
      { id: 'other', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:2' },
    ],
  }));

  const { child, ready } = startServer(configPath, ['--max-body-bytes', '128']);
  t.after(() => child.kill());
  const base = await ready;

  const plain = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin: base },
    body: '{}',
  });
  assert.equal(plain.status, 415);

  const malformed = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: '{',
  });
  assert.equal(malformed.status, 400);

  const missing = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: '{}',
  });
  assert.equal(missing.status, 400);

  const badShape = await fetch(`${base}/api/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: { version: 1, providers: {} } }),
  });
  assert.equal(badShape.status, 400);

  const oversized = await fetch(`${base}/api/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: { padding: 'x'.repeat(512) } }),
  });
  assert.equal(oversized.status, 413);

  const badChat = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ prompt: 'missing model' }),
  });
  assert.equal(badChat.status, 400);

  const badChatMax = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ model: 'chat-1', prompt: 'x', maxTokens: 0 }),
  });
  assert.equal(badChatMax.status, 400);

  const badChatMaxType = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ model: 'chat-1', prompt: 'x', maxTokens: '5' }),
  });
  assert.equal(badChatMaxType.status, 400);

  const unknownChat = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ model: 'missing-model', prompt: 'x' }),
  });
  assert.equal(unknownChat.status, 400);

  const missingDiscover = await fetch(`${base}/api/discover`, { headers: { origin: base } });
  assert.equal(missingDiscover.status, 400);
  const unknownDiscover = await fetch(`${base}/api/discover?provider=missing`, { headers: { origin: base } });
  assert.equal(unknownDiscover.status, 400);
});

test('web save restores masked API, query, URL and nested secrets', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-secrets-'));
  const configPath = path.join(dir, 'config.json');
  const original = {
    version: 1,
    rootToken: 'sk-root-secret-value',
    providers: [{
      id: 'mock',
      interfaceType: 'openai-chat-completions',
      baseUrl: 'http://user:pass@127.0.0.1:1/v1?access_token=sk-url-secret',
      apiKey: 'sk-real-secret-value-1234',
      futureSecret: 'sk-provider-custom-secret',
      headers: { authorization: 'Bearer real-header-secret', 'x-keep': 'plain' },
      query: { key: 'real-query-secret' },
      extraBody: { nested: { access_token: 'sk-extra-secret' } },
    }],
    families: [{
      id: 'fam',
      match: ['x-'],
      provider: 'mock',
      baseUrl: 'http://user:pass@127.0.0.1:1/v1?token=sk-family-url-secret',
      extraBody: { nested: { access_token: 'sk-family-secret' } },
    }],
    models: [{
      id: 'x-1',
      provider: 'mock',
      family: 'fam',
      extraBody: { nested: { access_token: 'sk-model-secret' } },
    }],
  };
  writeFileSync(configPath, JSON.stringify(original));

  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  const stateResponse = await fetch(`${base}/api/state`);
  assert.equal(stateResponse.status, 200);
  const state = await stateResponse.json();
  const masked = state.config.providers[0];
  assert.notEqual(masked.apiKey, original.providers[0].apiKey);
  assert.notEqual(masked.headers.authorization, original.providers[0].headers.authorization);
  assert.notEqual(masked.query.key, original.providers[0].query.key);
  assert.notEqual(masked.futureSecret, original.providers[0].futureSecret);
  assert.notEqual(state.config.rootToken, original.rootToken);
  assert.match(masked.apiKey, /•/);

  masked.displayName = 'Masked Save';
  const save = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: state.config }),
  });
  assert.equal(save.status, 200);
  assert.equal((await save.json()).ok, true);

  const written = JSON.parse(readFileSync(configPath, 'utf8')).providers[0];
  assert.equal(written.displayName, 'Masked Save');
  assert.equal(written.apiKey, original.providers[0].apiKey);
  assert.equal(written.futureSecret, original.providers[0].futureSecret);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).rootToken, original.rootToken);
  assert.equal(written.headers.authorization, original.providers[0].headers.authorization);
  assert.equal(written.headers['x-keep'], 'plain');
  assert.equal(written.query.key, original.providers[0].query.key);
  assert.equal(written.baseUrl, original.providers[0].baseUrl);
  assert.equal(written.extraBody.nested.access_token, 'sk-extra-secret');
  const writtenConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(writtenConfig.families[0].baseUrl, original.families[0].baseUrl);
  assert.equal(writtenConfig.families[0].extraBody.nested.access_token, 'sk-family-secret');
  assert.equal(writtenConfig.models[0].extraBody.nested.access_token, 'sk-model-secret');

  // Renaming a provider must not persist the masked placeholder as a real key.
  const renamedState = await (await fetch(`${base}/api/state`)).json();
  renamedState.config.providers[0].id = 'renamed';
  renamedState.config.families[0].provider = 'renamed';
  renamedState.config.models[0].provider = 'renamed';
  const renameSave = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: renamedState.config }),
  });
  assert.equal(renameSave.status, 200);
  assert.equal((await renameSave.json()).ok, true);
  const renamed = JSON.parse(readFileSync(configPath, 'utf8')).providers[0];
  assert.equal(renamed.id, 'renamed');
  assert.equal(renamed.apiKey, original.providers[0].apiKey);
  assert.equal(renamed.futureSecret, original.providers[0].futureSecret);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).rootToken, original.rootToken);
  assert.equal(renamed.headers.authorization, original.providers[0].headers.authorization);
  assert.equal(renamed.query.key, original.providers[0].query.key);
  assert.equal(renamed.baseUrl, original.providers[0].baseUrl);
  assert.equal(renamed.extraBody.nested.access_token, 'sk-extra-secret');
  const renamedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(renamedConfig.families[0].baseUrl, original.families[0].baseUrl);
  assert.equal(renamedConfig.families[0].extraBody.nested.access_token, 'sk-family-secret');
  assert.equal(renamedConfig.models[0].extraBody.nested.access_token, 'sk-model-secret');

  // A new provider with a pasted mask has no predecessor: reject instead of writing it.
  const currentState = await (await fetch(`${base}/api/state`)).json();
  const unresolved = structuredClone(currentState.config);
  unresolved.providers.push({
    id: 'new-provider',
    interfaceType: 'openai-chat-completions',
    baseUrl: 'http://127.0.0.1:9',
    apiKey: currentState.config.providers[0].apiKey,
  });
  const unresolvedSave = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: unresolved }),
  });
  assert.equal(unresolvedSave.status, 400);
  assert.match((await unresolvedSave.json()).error, /脱敏/);

  // Removing apiKey is an explicit clear.
  const cleared = structuredClone(currentState.config);
  delete cleared.providers[0].apiKey;
  const clearSave = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: cleared }),
  });
  assert.equal(clearSave.status, 200);
  assert.equal((await clearSave.json()).ok, true);
  const clearedProvider = JSON.parse(readFileSync(configPath, 'utf8')).providers[0];
  assert.equal(clearedProvider.apiKey, undefined);
});

test('web chat aborts the upstream stream when the browser disconnects', async (t) => {
  let markClosed;
  const upstreamClosed = new Promise((resolve) => { markClosed = resolve; });
  const mock = await startMock(({ res }) => {
    res.once('close', markClosed);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
  });
  t.after(() => mock.close());

  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-chat-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: `${mock.url}/v1` }],
    families: [{ id: 'chat', match: ['chat-'], provider: 'mock' }],
  }));

  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  const controller = new AbortController();
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ model: 'chat-1', prompt: 'hello' }),
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  controller.abort();

  let timeout;
  try {
    await Promise.race([
      upstreamClosed,
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('upstream stream was not aborted')), 2_000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
});

test('web server rejects malformed request targets without exiting', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-target-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
  }));
  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  const malformed = await rawRequest(base, 'http://[');
  assert.equal(malformed.status, 400);
  assert.equal(child.exitCode, null);
  assert.equal((await rawRequest(base, '/api/state')).status, 200);
});

test('web save never transfers a masked secret to a replacement provider', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-replace-'));
  const configPath = path.join(dir, 'config.json');
  const original = {
    version: 1,
    providers: [{
      id: 'old',
      interfaceType: 'openai-chat-completions',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'sk-old-secret-value',
    }],
    families: [{ id: 'default', match: ['m-'], provider: 'old' }],
  };
  writeFileSync(configPath, JSON.stringify(original));
  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  const state = await (await fetch(`${base}/api/state`)).json();
  const next = structuredClone(state.config);
  next.providers[0] = {
    id: 'new',
    interfaceType: 'openai-chat-completions',
    baseUrl: 'http://127.0.0.1:9',
    apiKey: state.config.providers[0].apiKey,
  };
  next.families[0].provider = 'new';
  const save = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: next }),
  });
  assert.equal(save.status, 400);
  assert.match((await save.json()).error, /脱敏/);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).providers[0], original.providers[0]);
});

test('web save rolls the in-memory config back when disk write fails', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-rollback-'));
  const configPath = path.join(dir, 'config.json');
  const previous = {
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
    families: [{ id: 'default', match: ['m-'], provider: 'mock' }],
  };
  writeFileSync(configPath, JSON.stringify(previous));
  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  unlinkSync(configPath);
  mkdirSync(configPath);
  const next = {
    ...previous,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:2' }],
  };
  const save = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: next }),
  });
  assert.equal(save.status, 500);

  const state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.config.providers[0].baseUrl, 'http://127.0.0.1:1');
});

test('web save rejects masked credentials when the provider endpoint changes', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-endpoint-'));
  const configPath = path.join(dir, 'config.json');
  const original = {
    version: 1,
    providers: [{
      id: 'mock',
      interfaceType: 'openai-chat-completions',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: 'sk-old-secret-value',
    }],
    families: [{ id: 'default', match: ['m-'], provider: 'mock' }],
  };
  writeFileSync(configPath, JSON.stringify(original));
  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  const state = await (await fetch(`${base}/api/state`)).json();
  const next = structuredClone(state.config);
  next.providers[0].baseUrl = 'http://127.0.0.1:9/v1';
  const save = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: next }),
  });
  assert.equal(save.status, 400);
  assert.match((await save.json()).error, /脱敏/);
  assert.deepEqual(JSON.parse(readFileSync(configPath, 'utf8')).providers[0], original.providers[0]);
});

test('web save restores masked baseUrl secrets while preserving non-secret URL edits and ellipsis text', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-url-edit-'));
  const configPath = path.join(dir, 'config.json');
  const original = {
    version: 1,
    providers: [{
      id: 'mock',
      interfaceType: 'openai-chat-completions',
      baseUrl: 'http://user:pass@127.0.0.1:1/v1?access_token=sk-url-secret',
      displayName: 'Original',
      apiKey: 'sk-real-secret',
    }],
  };
  writeFileSync(configPath, JSON.stringify(original));
  const { child, ready } = startServer(configPath);
  t.after(() => child.kill());
  const base = await ready;

  const state = await (await fetch(`${base}/api/state`)).json();
  const next = structuredClone(state.config);
  const maskedUrl = new URL(next.providers[0].baseUrl);
  maskedUrl.searchParams.set('access_token', '••••••');
  maskedUrl.searchParams.set('mode', 'fast');
  next.providers[0].baseUrl = maskedUrl.toString();
  next.providers[0].displayName = 'Loading…';
  const save = await fetch(`${base}/api/save`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: next }),
  });
  assert.equal(save.status, 200);
  assert.equal((await save.json()).ok, true);
  const written = JSON.parse(readFileSync(configPath, 'utf8')).providers[0];
  const writtenUrl = new URL(written.baseUrl);
  assert.equal(writtenUrl.searchParams.get('access_token'), 'sk-url-secret');
  assert.equal(writtenUrl.searchParams.get('mode'), 'fast');
  assert.equal(writtenUrl.username, 'user');
  assert.equal(writtenUrl.password, 'pass');
  assert.equal(written.displayName, 'Loading…');
});
