import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');

function startServer(configPath) {
  const child = spawn(
    process.execPath,
    ['examples/web/server.mjs', '--config', configPath, '--port', '0'],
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
