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
if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
  console.error('--port 必须是 0-65535 的整数（0 表示临时端口）');
  process.exit(1);
}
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
let llm;
try {
  llm = createLLM(raw, { source: configPath });
} catch (error) {
  console.error(`无法初始化 ${configPath}：${error.message}`);
  process.exit(1);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MASK = /…|•{3,}/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function isMasked(value) {
  return typeof value === 'string' &&
    (MASK.test(value) || value.includes('%E2%80%A2') || value.includes('%E2%80%A6'));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function baseUrlIdentity(value) {
  if (typeof value !== 'string') return value;
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/authorization|cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|token|secret|password|passwd|private[-_]?key|^key$/i.test(key) ||
          isMasked(url.searchParams.get(key))) {
        url.searchParams.delete(key);
      }
    }
    return url.toString();
  } catch {
    return value;
  }
}

function restoreMaskedTree(incoming, previous, path) {
  if (typeof incoming === 'string') {
    if (!isMasked(incoming)) return incoming;
    if (typeof previous === 'string' && !isMasked(previous)) return previous;
    throw new HttpError(400, `${path} 仍是脱敏占位符，请重新填写`);
  }
  if (Array.isArray(incoming)) {
    const old = Array.isArray(previous) ? previous : [];
    return incoming.map((item, index) => restoreMaskedTree(item, old[index], `${path}[${index}]`));
  }
  if (isRecord(incoming)) {
    const old = isRecord(previous) ? previous : undefined;
    return Object.fromEntries(Object.entries(incoming).map(([key, value]) => [
      key,
      restoreMaskedTree(value, old?.[key], `${path}.${key}`),
    ]));
  }
  return incoming;
}

function hasMaskedTree(value) {
  if (isMasked(value)) return true;
  if (Array.isArray(value)) return value.some(hasMaskedTree);
  if (isRecord(value)) return Object.values(value).some(hasMaskedTree);
  return false;
}

function restoreUnknownFields(target, previous, known, path) {
  for (const [key, value] of Object.entries(target)) {
    if (known.has(key)) continue;
    target[key] = restoreMaskedTree(value, previous?.[key], `${path}.${key}`);
  }
}

const ROOT_KEYS = new Set(['version', 'force', 'defaults', 'providers', 'families', 'models']);
const PROVIDER_KEYS = new Set([
  'id', 'enabled', 'force', 'interfaceType', 'displayName', 'baseUrl', 'path', 'query', 'headers', 'auth',
  'apiKey', 'apiKeyEnv', 'caching', 'includeUsage', 'extraBody', 'toolFields', 'messageFields', 'fieldMap',
  'family', 'maxConcurrent', 'maxBufferedEvents', 'maxBufferedBytes', 'streamIdleTimeoutMs', 'bodyIdleTimeoutMs',
  'connectTimeoutMs', 'maxEventBytes', 'maxResponseBytes', 'retry', 'discover', 'embed', 'rerank', 'image',
  'errors', 'compat',
]);
const ENTRY_KEYS = new Set([
  'id', 'force', 'aliases', 'enabled', 'provider', 'family', 'upstream', 'interfaceType', 'baseUrl',
  'contextWindow', 'maxOutput', 'defaults', 'capabilities', 'caching', 'extraBody', 'toolFields',
  'messageFields', 'fieldMap', 'compat', 'match',
]);

function hostnameOf(hostHeader) {
  try {
    const url = new URL(`http://${hostHeader}`);
    if (url.username || url.password) return undefined;
    return url.hostname.toLowerCase().replace(/\.$/, '');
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
  if (!Array.isArray(next.providers)) throw new HttpError(400, 'providers 必须是数组');
  for (const [index, provider] of next.providers.entries()) {
    if (!isRecord(provider)) throw new HttpError(400, `providers[${index}] 必须是对象`);
  }
  for (const section of ['families', 'models']) {
    if (next[section] === undefined) continue;
    if (!Array.isArray(next[section])) throw new HttpError(400, `${section} 必须是数组`);
    for (const [index, entry] of next[section].entries()) {
      if (!isRecord(entry)) throw new HttpError(400, `${section}[${index}] 必须是对象`);
    }
  }
  const previousProviders = (current.providers ?? []).map((item, index) => ({ item, index }));
  const used = new Set();

  /**
   * Provider ids can be renamed in the editor. Match by id first, then by the
   * endpoint (interface + baseUrl). Never transfer a secret from a provider
   * that merely occupied the same array position.
   */
  function previousFor(provider) {
    const byId = previousProviders.find(({ item, index: itemIndex }) =>
      !used.has(itemIndex) && item.id === provider.id,
    );
    if (byId) return byId;
    const byAddress = previousProviders.filter(({ item, index: itemIndex }) =>
      !used.has(itemIndex) &&
      item.interfaceType === provider.interfaceType &&
      baseUrlIdentity(item.baseUrl) === baseUrlIdentity(provider.baseUrl),
    );
    if (byAddress.length === 1) return byAddress[0];
    // Do not fall back to the old array position: replacing a provider at the
    // same index must not transfer the previous provider's credentials.
    return undefined;
  }

  function restoreEntrySecrets(section) {
    const currentEntries = Array.isArray(current[section]) ? current[section] : [];
    for (const [index, entry] of (next[section] ?? []).entries()) {
      const old = currentEntries.find((item) => item.id === entry.id);
      if (isMasked(entry.baseUrl)) {
        if (typeof old?.baseUrl === 'string' && !isMasked(old.baseUrl)) entry.baseUrl = old.baseUrl;
        else throw new HttpError(400, `${section}[${index}].baseUrl 仍是脱敏占位符，请重新填写`);
      }
      for (const key of ['extraBody', 'toolFields', 'messageFields']) {
        if (entry[key] !== undefined) {
          entry[key] = restoreMaskedTree(entry[key], old?.[key], `${section}[${index}].${key}`);
        }
      }
      restoreUnknownFields(entry, old, ENTRY_KEYS, `${section}[${index}]`);
    }
  }

  for (const [index, provider] of (next.providers ?? []).entries()) {
    const previous = previousFor(provider);
    if (previous) used.add(previous.index);
    const old = previous?.item;

    if (isMasked(provider.baseUrl)) {
      if (typeof old?.baseUrl === 'string' && !isMasked(old.baseUrl)) {
        provider.baseUrl = old.baseUrl;
      } else {
        throw new HttpError(400, `providers[${index}].baseUrl 仍是脱敏占位符，请重新填写`);
      }
    }
    for (const key of ['extraBody', 'toolFields', 'messageFields']) {
      if (provider[key] !== undefined) {
        provider[key] = restoreMaskedTree(provider[key], old?.[key], `providers[${index}].${key}`);
      }
    }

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
    restoreUnknownFields(provider, old, PROVIDER_KEYS, `providers[${index}]`);
  }

  restoreEntrySecrets('families');
  restoreEntrySecrets('models');
  for (const [key, value] of Object.entries(next)) {
    if (ROOT_KEYS.has(key)) continue;
    next[key] = restoreMaskedTree(value, current[key], key);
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
    if (isMasked(provider.baseUrl)) unresolved.push(`providers[${index}].baseUrl`);
    for (const key of ['extraBody', 'toolFields', 'messageFields']) {
      if (hasMaskedTree(provider[key])) unresolved.push(`providers[${index}].${key}`);
    }
  }
  for (const section of ['families', 'models']) {
    for (const [index, entry] of (next[section] ?? []).entries()) {
      if (isMasked(entry.baseUrl)) unresolved.push(`${section}[${index}].baseUrl`);
      for (const key of ['extraBody', 'toolFields', 'messageFields']) {
        if (hasMaskedTree(entry[key])) unresolved.push(`${section}[${index}].${key}`);
      }
    }
  }
  if (unresolved.length > 0) {
    throw new HttpError(400, `配置仍包含脱敏占位符：${unresolved.join(', ')}`);
  }
  return next;
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
};

const json = (res, value, status = 200) => {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
};

function validateChatBody(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, '请求体必须是对象');
  }
  if (typeof body.model !== 'string' || body.model.trim().length === 0) {
    throw new HttpError(400, 'model 必须是非空字符串');
  }
  if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0) {
    throw new HttpError(400, 'prompt 必须是非空字符串');
  }
  if (body.system !== undefined && typeof body.system !== 'string') {
    throw new HttpError(400, 'system 必须是字符串');
  }
  if (body.maxTokens !== undefined &&
      (typeof body.maxTokens !== 'number' || !Number.isSafeInteger(body.maxTokens) || body.maxTokens <= 0)) {
    throw new HttpError(400, 'maxTokens 必须是正整数');
  }
  if (body.thinking !== undefined && !['enabled', 'disabled', 'adaptive'].includes(body.thinking)) {
    throw new HttpError(400, 'thinking 不支持该值');
  }
}

async function writeSse(res, value) {
  if (res.destroyed || res.writableEnded) throw new Error('client closed');
  if (res.write(`data: ${JSON.stringify(value)}\n\n`)) return;
  await new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('client closed'));
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
  });
}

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
  '/model-utils.js': ['model-utils.js', 'text/javascript; charset=utf-8'],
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
  let url;
  try {
    if (typeof req.url !== 'string') throw new TypeError('missing request target');
    url = new URL(req.url, `http://127.0.0.1:${port}`);
  } catch {
    // Node's HTTP parser accepts some targets that WHATWG URL rejects (for
    // example `http://[`). Reject them without letting the async handler
    // reject and take down the process.
    json(res, { error: '非法的请求目标' }, 400);
    return;
  }
  try {
    if (url.pathname.startsWith('/api/') && !sameOrigin(req)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('cross-origin request rejected');
      return;
    }
    if (req.method === 'GET' && Object.hasOwn(staticFiles, url.pathname)) {
      const [file, type] = staticFiles[url.pathname];
      const body = await readFile(path.join(here, 'public', file));
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': type });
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
      const previous = raw;
      const result = llm.apply(merged);
      if (!result.ok) {
        json(res, { ...result, configPath });
        return;
      }
      raw = merged;
      try {
        await llm.save();
      } catch (error) {
        const rollback = llm.apply(previous);
        raw = previous;
        if (!rollback.ok) {
          throw new Error(`写盘失败，且旧配置回滚失败：${error.message}; ${rollback.diagnostics.map((item) => item.message).join('; ')}`);
        }
        throw error;
      }
      json(res, { ok: true, configPath });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/discover') {
      const provider = url.searchParams.get('provider');
      if (!provider) throw new HttpError(400, 'provider 必填');
      json(res, { candidates: await llm.discover(provider) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const body = await readBody(req);
      validateChatBody(body);
      const model = llm.model(body.model);
      if (!model) throw new HttpError(400, `模型不存在或无法解析：${body.model}`);
      if (model.state !== 'ok') {
        const detail = model.diagnostics.map((item) => item.message).join('; ');
        throw new HttpError(400, `模型配置不可用：${body.model}${detail ? `（${detail}）` : ''}`);
      }
      const controller = new AbortController();
      res.on('close', () => controller.abort());
      const request = {
        model: body.model,
        ...(body.system ? { system: body.system } : {}),
        messages: [{ role: 'user', content: body.prompt ?? '' }],
        ...(body.maxTokens ? { maxTokens: Number(body.maxTokens) } : {}),
        ...(body.thinking ? { thinking: body.thinking } : {}),
        signal: controller.signal,
      };
      const events = llm.chatStream(request);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      try {
        for await (const event of events) await writeSse(res, event);
      } catch (error) {
        if (!res.destroyed && !res.writableEnded) {
          await writeSse(res, { type: 'error', error: { code: error.code, message: error.message } }).catch(() => {});
        }
      } finally {
        if (!res.writableEnded) res.end();
      }
      return;
    }
    res.writeHead(404).end('not found');
  } catch (error) {
    if (!res.headersSent) {
      const configError = error && typeof error === 'object' &&
        ['INVALID_CONFIG', 'INVALID_REQUEST', 'UNKNOWN_MODEL', 'UNSUPPORTED_FEATURE'].includes(error.code);
      const status = error instanceof HttpError ? error.status : configError ? 400 : 500;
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
