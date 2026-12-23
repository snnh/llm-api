#!/usr/bin/env node
// Reference-only local sample, not a production console. It has no user
// authentication and binds to loopback; do not expose it to untrusted networks.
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
  if (index < 0) return fallback;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} 缺少参数值`);
    process.exit(1);
  }
  return value;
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

const MASK_TOKEN = /^(?:•{4,}|.{3}…[^…]{2})$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isMaskedValue(value) {
  if (typeof value !== 'string') return false;
  return MASK_TOKEN.test(value) || MASK_TOKEN.test(safeDecode(value));
}

function hasMaskMarker(value) {
  return typeof value === 'string' && /…|•{3,}|%E2%80%A2|%E2%80%A6/i.test(value);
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
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return value;
  }
}

/** Rebuild a masked baseUrl, preserving non-secret edits and rejecting endpoint changes. */
function restoreBaseUrl(incoming, old, path) {
  if (!hasMaskMarker(incoming)) return incoming;
  if (typeof old !== 'string' || hasMaskMarker(old)) {
    throw new HttpError(400, `${path} 仍是脱敏占位符，请重新填写`);
  }
  if (baseUrlIdentity(incoming) !== baseUrlIdentity(old)) {
    throw new HttpError(400, `${path} 的主机或路径已变更，不能沿用旧密钥，请重新填写`);
  }
  try {
    const next = new URL(incoming);
    const prev = new URL(old);
    let changed = false;
    if (hasMaskMarker(next.username) || isMaskedValue(safeDecode(next.username))) {
      next.username = prev.username;
      changed = true;
    }
    if (hasMaskMarker(next.password) || isMaskedValue(safeDecode(next.password))) {
      next.password = prev.password;
      changed = true;
    }
    for (const [key, value] of [...next.searchParams.entries()]) {
      if (!hasMaskMarker(value)) continue;
      const stored = prev.searchParams.get(key);
      if (stored === null || hasMaskMarker(stored)) {
        throw new HttpError(400, `${path} 的查询参数 ${key} 无法还原，请重新填写`);
      }
      next.searchParams.set(key, stored);
      changed = true;
    }
    if (!changed) throw new HttpError(400, `${path} 仍是脱敏占位符，请重新填写`);
    return next.toString();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, `${path} 不是合法的 URL，无法还原脱敏占位符`);
  }
}

function restoreMaskedTree(incoming, previous, path) {
  if (typeof incoming === 'string') {
    if (!isMaskedValue(incoming)) return incoming;
    if (typeof previous === 'string' && !isMaskedValue(previous)) return previous;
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
  if (isMaskedValue(value)) return true;
  if (Array.isArray(value)) return value.some(hasMaskedTree);
  if (isRecord(value)) return Object.values(value).some(hasMaskedTree);
  return false;
}

const ROOT_KEYS = new Set(['version', 'force', 'defaults', 'providers', 'families', 'models']);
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
      !used.has(itemIndex) && item.id === provider.id &&
      baseUrlIdentity(item.baseUrl) === baseUrlIdentity(provider.baseUrl),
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
      const entryPath = `${section}[${index}]`;
      const incomingBaseUrl = entry.baseUrl;
      const restored = restoreMaskedTree(entry, old, entryPath);
      if (hasMaskMarker(incomingBaseUrl)) {
        restored.baseUrl = restoreBaseUrl(incomingBaseUrl, old?.baseUrl, `${entryPath}.baseUrl`);
      }
      next[section][index] = restored;
    }
  }

  for (const [index, provider] of (next.providers ?? []).entries()) {
    const previous = previousFor(provider);
    if (previous) used.add(previous.index);
    const old = previous?.item;
    const providerPath = `providers[${index}]`;

    // Absence/null/empty is an explicit clear; masked values restore the live secret.
    if (provider.apiKey === undefined || provider.apiKey === null || provider.apiKey === '') {
      delete provider.apiKey;
    }
    for (const key of ['headers', 'query']) {
      if (!isRecord(provider[key])) continue;
      for (const name of Object.keys(provider[key])) {
        if (provider[key][name] === null || provider[key][name] === undefined) {
          delete provider[key][name];
        }
      }
    }

    const incomingBaseUrl = provider.baseUrl;
    const restored = restoreMaskedTree(provider, old, providerPath);
    if (hasMaskMarker(incomingBaseUrl)) {
      restored.baseUrl = restoreBaseUrl(incomingBaseUrl, old?.baseUrl, `${providerPath}.baseUrl`);
    }
    next.providers[index] = restored;
  }

  restoreEntrySecrets('families');
  restoreEntrySecrets('models');
  for (const [key, value] of Object.entries(next)) {
    if (ROOT_KEYS.has(key)) continue;
    next[key] = restoreMaskedTree(value, current[key], key);
  }

  const unresolved = [];
  for (const [index, provider] of (next.providers ?? []).entries()) {
    if (hasMaskMarker(provider.baseUrl) || hasMaskedTree(provider)) unresolved.push(`providers[${index}]`);
  }
  for (const section of ['families', 'models']) {
    for (const [index, entry] of (next[section] ?? []).entries()) {
      if (hasMaskMarker(entry.baseUrl) || hasMaskedTree(entry)) unresolved.push(`${section}[${index}]`);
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

let mutationChain = Promise.resolve();
function serializeMutation(task) {
  const run = mutationChain.then(task, task);
  mutationChain = run.then(() => {}, () => {});
  return run;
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
      await serializeMutation(async () => {
        const merged = candidateFrom(await readBody(req));
        const result = llm.apply(merged);
        if (result.ok) raw = merged;
        json(res, result);
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/save') {
      await serializeMutation(async () => {
        const merged = candidateFrom(await readBody(req));
        const previous = raw;
        const result = llm.apply(merged);
        if (!result.ok) {
          json(res, { ...result, configPath });
          return;
        }
        try {
          await llm.save();
          raw = merged;
        } catch (error) {
          const rollback = llm.apply(previous);
          raw = previous;
          if (!rollback.ok) {
            throw new HttpError(500, `写盘失败，且旧配置回滚失败：${error.message}; ${rollback.diagnostics.map((item) => item.message).join('; ')}`);
          }
          throw new HttpError(500, `保存配置失败：${error.message}`);
        }
        json(res, { ok: true, configPath });
      });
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
