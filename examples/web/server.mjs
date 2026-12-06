#!/usr/bin/env node
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createLLM, loadConfig } from '../../dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : fallback;
};
const configPath = flag('--config', path.join(here, '../llm-api.config.yaml'));
const port = Number(flag('--port', '8788'));
const maxBodyBytes = Number(flag('--max-body-bytes', String(2 * 1024 * 1024)));
if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
  console.error('--max-body-bytes 必须是正整数');
  process.exit(1);
}

let raw;
try {
  raw = loadConfig(configPath);
} catch (error) {
  console.error(`无法读取 ${configPath}：${error.message}`);
  process.exit(1);
}
const llm = createLLM(raw, { source: configPath });

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MASK = /…|^•+$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isMasked(value) {
  return typeof value === 'string' && MASK.test(value);
}

function hostnameOf(hostHeader) {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return undefined;
  }
}

/** Merge masked secrets from the live config back into a candidate edited in the browser. */
function restoreSecrets(current, candidate) {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new HttpError(400, 'config 必须是对象');
  }
  const next = structuredClone(candidate);
  const previousProviders = (current.providers ?? []).map((item, index) => ({ item, index }));
  const used = new Set();

  /**
   * Provider ids can be renamed in the editor. Prefer id, then the endpoint
   * (interface + baseUrl), then the original position; never invent a secret
   * for a provider that has no predecessor.
   */
  function previousFor(provider, index) {
    const byId = previousProviders.find(({ item, index: itemIndex }) =>
      !used.has(itemIndex) && item.id === provider.id,
    );
    if (byId) return byId;
    const byAddress = previousProviders.filter(({ item, index: itemIndex }) =>
      !used.has(itemIndex) &&
      item.interfaceType === provider.interfaceType &&
      item.baseUrl === provider.baseUrl,
    );
    if (byAddress.length === 1) return byAddress[0];
    const byIndex = previousProviders[index];
    return byIndex && !used.has(index) ? byIndex : undefined;
  }

  for (const [index, provider] of (next.providers ?? []).entries()) {
    const previous = previousFor(provider, index);
    if (previous) used.add(previous.index);
    const old = previous?.item;

    // Absence/null/empty is an explicit clear; masked values restore the live secret.
    if (provider.apiKey === undefined || provider.apiKey === null || provider.apiKey === '') {
      delete provider.apiKey;
    } else if (isMasked(provider.apiKey)) {
      if (typeof old?.apiKey === 'string' && old.apiKey.length > 0 && !isMasked(old.apiKey)) {
        provider.apiKey = old.apiKey;
      } else {
        throw new HttpError(400, `providers[${index}].apiKey 仍是脱敏占位符，请重新填写`);
      }
    }

    if (provider.headers) {
      for (const key of Object.keys(provider.headers)) {
        const value = provider.headers[key];
        if (value === null || value === undefined) {
          delete provider.headers[key];
          continue;
        }
        if (!isMasked(value)) continue;
        const stored = old?.headers?.[key];
        if (typeof stored === 'string' && !isMasked(stored)) {
          provider.headers[key] = stored;
        } else {
          throw new HttpError(400, `providers[${index}].headers.${key} 仍是脱敏占位符，请重新填写`);
        }
      }
    }

    if (provider.query) {
      for (const key of Object.keys(provider.query)) {
        const value = provider.query[key];
        if (value === null || value === undefined) {
          delete provider.query[key];
          continue;
        }
        if (!isMasked(value)) continue;
        const stored = old?.query?.[key];
        if (typeof stored === 'string' && !isMasked(stored)) {
          provider.query[key] = stored;
        } else {
          throw new HttpError(400, `providers[${index}].query.${key} 仍是脱敏占位符，请重新填写`);
        }
      }
    }
  }

  const unresolved = [];
  for (const [index, provider] of (next.providers ?? []).entries()) {
    if (isMasked(provider.apiKey)) unresolved.push(`providers[${index}].apiKey`);
    for (const [key, value] of Object.entries(provider.headers ?? {})) {
      if (isMasked(value)) unresolved.push(`providers[${index}].headers.${key}`);
    }
    for (const [key, value] of Object.entries(provider.query ?? {})) {
      if (isMasked(value)) unresolved.push(`providers[${index}].query.${key}`);
    }
  }
  if (unresolved.length > 0) {
    throw new HttpError(400, `配置仍包含脱敏占位符：${unresolved.join(', ')}`);
  }
  return next;
}

const json = (res, value, status = 200) => {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
};

async function readBody(req) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  const mediaType = contentType.split(';', 1)[0].trim();
  if (mediaType !== 'application/json') {
    throw new HttpError(415, 'content-type 必须是 application/json');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBodyBytes) throw new HttpError(413, `请求体超过 ${maxBodyBytes} 字节上限`);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON');
  }
}

/** Every mutating API accepts `{ config }`; missing or non-object config is a client error. */
function candidateFrom(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是对象');
  }
  if (!Object.hasOwn(body, 'config')) throw new HttpError(400, '缺少 config');
  return restoreSecrets(raw, body.config);
}

const staticFiles = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function defaultPort(url) {
  if (url.protocol === 'http:') return '80';
  if (url.protocol === 'https:') return '443';
  return '';
}

function sameOrigin(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const host = req.headers.host;
  if (!host) return false;
  const hostname = hostnameOf(host);
  // DNS rebinding can make Origin and Host agree on an attacker-controlled
  // name. Only the loopback names this reference server is meant to serve
  // are accepted, regardless of what Origin says.
  if (!hostname || !LOOPBACK_HOSTS.has(hostname)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
    if (originUrl.username || originUrl.password) return false;
    const originHost = hostnameOf(originUrl.host);
    if (!originHost || !LOOPBACK_HOSTS.has(originHost) || originHost !== hostname) return false;
    const hostUrl = new URL(`${originUrl.protocol}//${host}`);
    return (originUrl.port || defaultPort(originUrl)) === (hostUrl.port || defaultPort(hostUrl));
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  try {
    if (url.pathname.startsWith('/api/') && !sameOrigin(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('cross-origin request rejected');
      return;
    }
    if (req.method === 'GET' && staticFiles[url.pathname]) {
      const [file, type] = staticFiles[url.pathname];
      const body = await readFile(path.join(here, 'public', file));
      res.writeHead(200, { 'content-type': type });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      json(res, {
        configPath,
        config: llm.describe(),
        models: llm.models(),
        providers: llm.providers(),
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/validate') {
      const merged = candidateFrom(await readBody(req));
      json(res, { diagnostics: llm.validate(merged) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/apply') {
      const merged = candidateFrom(await readBody(req));
      const result = llm.apply(merged);
      if (result.ok) raw = merged;
      json(res, result);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/save') {
      const merged = candidateFrom(await readBody(req));
      const result = llm.apply(merged);
      if (!result.ok) {
        json(res, { ...result, configPath });
        return;
      }
      raw = merged;
      await llm.save();
      json(res, { ok: true, configPath });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/discover') {
      const provider = url.searchParams.get('provider');
      json(res, { candidates: await llm.discover(provider) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readBody(req);
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const request = {
        model: body.model,
        ...(body.system ? { system: body.system } : {}),
        messages: [{ role: 'user', content: body.prompt ?? '' }],
        ...(body.maxTokens ? { maxTokens: Number(body.maxTokens) } : {}),
        ...(body.thinking ? { thinking: body.thinking } : {}),
        signal: controller.signal,
      };
      try {
        for await (const event of llm.chatStream(request)) {
          res.write(`data: ${JSON.stringify(event)}\n\n`);
        }
      } catch (error) {
        res.write(`data: ${JSON.stringify({ type: 'error', error: { code: error.code, message: error.message } })}\n\n`);
      }
      res.end();
      return;
    }
    res.writeHead(404).end('not found');
  } catch (error) {
    if (!res.headersSent) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status === 413) res.setHeader('connection', 'close');
      json(res, { error: error.message }, status);
    } else {
      res.end();
    }
  }
});

server.listen(port, '127.0.0.1', () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`llm-api web reference: http://127.0.0.1:${actualPort}`);
  console.log(`config: ${configPath}`);
});
