import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

test('web API exposes state without schema and rejects cross-origin requests', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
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

test('web API rejects malformed, missing and oversized config payloads', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-errors-'));
  const configPath = path.join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    version: 1,
    providers: [{ id: 'mock', interfaceType: 'openai-chat-completions', baseUrl: 'http://127.0.0.1:1' }],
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

  const oversized = await fetch(`${base}/api/validate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ config: { padding: 'x'.repeat(512) } }),
  });
  assert.equal(oversized.status, 413);
});

test('web save restores masked API keys, headers and query secrets', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'llm-api-web-secrets-'));
  const configPath = path.join(dir, 'config.json');
  const original = {
    version: 1,
    providers: [{
      id: 'mock',
      interfaceType: 'openai-chat-completions',
      baseUrl: 'http://127.0.0.1:1',
      apiKey: 'sk-real-secret-value-1234',
      headers: { authorization: 'Bearer real-header-secret', 'x-keep': 'plain' },
      query: { key: 'real-query-secret' },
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
  assert.match(masked.apiKey, /…/);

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
  assert.equal(written.headers.authorization, original.providers[0].headers.authorization);
  assert.equal(written.headers['x-keep'], 'plain');
  assert.equal(written.query.key, original.providers[0].query.key);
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
