import { familyForCandidate, modelIdFor } from './model-utils.js';

const $ = (id) => document.getElementById(id);
let editorDirty = false;

const tabs = document.querySelectorAll('.tabs button');
tabs.forEach((button) => button.addEventListener('click', () => {
  tabs.forEach((item) => item.classList.toggle('active', item === button));
  document.querySelectorAll('.panel').forEach((panel) => panel.classList.toggle('active', panel.dataset.panel === button.dataset.tab));
}));

function setStatus(text, kind = 'muted') {
  $('status').textContent = text;
  $('status').style.color = kind === 'error' ? 'var(--danger)' : kind === 'ok' ? 'var(--ok)' : 'var(--muted)';
}

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));

async function readResponse(response) {
  let body;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const raw = body?.error;
    const message = typeof raw === 'string'
      ? raw
      : raw?.message ?? body?.message ?? `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body ?? {};
}

function renderDiagnostics(diagnostics) {
  const list = $('diagnostics');
  const items = Array.isArray(diagnostics) ? diagnostics : [];
  list.innerHTML = '';
  if (!items.length) {
    const item = document.createElement('li');
    item.textContent = '没有问题';
    item.className = 'state-ok';
    list.append(item);
    return;
  }
  for (const diagnostic of items) {
    const item = document.createElement('li');
    item.className = diagnostic.severity;
    item.textContent = `${diagnostic.severity === 'error' ? '✕' : '!'} ${diagnostic.path || '(root)'} ${diagnostic.message}`;
    list.append(item);
  }
}

function renderModels(state) {
  const body = document.querySelector('#models-table tbody');
  body.innerHTML = '';
  const options = $('model-options');
  options.innerHTML = '';
  const rows = Array.isArray(state.models) ? state.models : [];
  const providers = Array.isArray(state.providers) ? state.providers : [];
  const config = state.config && typeof state.config === 'object' ? state.config : {};
  for (const model of rows) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${escapeHtml(model.id)}</td><td>${escapeHtml(model.provider)}</td><td>${escapeHtml(model.interfaceType)}</td><td>${escapeHtml(model.contextWindow)}</td><td>${escapeHtml(model.source)}</td><td class="${model.state === 'ok' ? 'state-ok' : 'state-error'}">${escapeHtml(model.state)}</td>`;
    body.append(tr);
    const option = document.createElement('option');
    option.value = model.id;
    options.append(option);
  }
  const select = $('discover-provider');
  select.innerHTML = '';
  for (const provider of providers) {
    const option = document.createElement('option');
    option.value = provider.id;
    option.textContent = `${provider.displayName ? `${provider.displayName} · ` : ''}${provider.id} · ${provider.interfaceType}`;
    select.append(option);
  }
  if (!rows.length) {
    body.innerHTML = '<tr><td colspan="6" class="hint">没有声明 models；可以直接用 provider/model 或家族命名的模型名。</td></tr>';
  }
  const families = $('families');
  families.innerHTML = '';
  const familiesList = Array.isArray(config.families) ? config.families : [];
  for (const family of familiesList) {
    const item = document.createElement('li');
    item.textContent = `${family.id} · ${(family.match ?? []).join(', ') || '无 match'} · ${family.provider ?? '未指定端点'}`;
    families.append(item);
  }
  if (!familiesList.length) families.innerHTML = '<li>没有家族</li>';
}

async function loadState() {
  const state = await readResponse(await fetch('/api/state'));
  $('config-path').textContent = state.configPath ?? '';
  if (!editorDirty) $('editor').value = JSON.stringify(state.config ?? {}, null, 2);
  renderModels(state);
  return state;
}

$('editor').addEventListener('input', () => { editorDirty = true; });

const readEditor = () => {
  try {
    return JSON.parse($('editor').value);
  } catch (error) {
    setStatus(`JSON 解析失败：${error.message}`, 'error');
    throw error;
  }
};

$('validate').addEventListener('click', async () => {
  try {
    const config = readEditor();
    const response = await fetch('/api/validate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config }) });
    const result = await readResponse(response);
    const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];
    renderDiagnostics(diagnostics);
    const errors = diagnostics.filter((d) => d.severity === 'error').length;
    setStatus(errors ? `${errors} 个错误` : '校验通过', errors ? 'error' : 'ok');
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

$('apply').addEventListener('click', async () => {
  try {
    const config = readEditor();
    const response = await fetch('/api/apply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config }) });
    const result = await readResponse(response);
    const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];
    renderDiagnostics(diagnostics);
    if (result.ok) {
      setStatus(`已应用：${(result.changed ?? []).join(', ') || '无变化'}`, 'ok');
      editorDirty = false;
      await loadState();
    } else {
      const detail = diagnostics.find((item) => item.severity === 'error')?.message;
      setStatus(detail ? `应用失败：${detail}` : '应用失败，旧配置保持不变', 'error');
    }
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

$('save').addEventListener('click', async () => {
  try {
    const config = readEditor();
    const response = await fetch('/api/save', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config }),
    });
    const result = await readResponse(response);
    if (result.diagnostics) renderDiagnostics(result.diagnostics);
    const detail = Array.isArray(result.diagnostics)
      ? result.diagnostics.find((item) => item.severity === 'error')?.message
      : undefined;
    setStatus(result.ok ? `已写回 ${result.configPath}` : `写回失败${detail ? `：${detail}` : ''}`, result.ok ? 'ok' : 'error');
    if (result.ok) {
      editorDirty = false;
      await loadState();
    }
  } catch (error) {
    setStatus(error.message, 'error');
  }
});

$('discover').addEventListener('click', async () => {
  const provider = $('discover-provider').value;
  const list = $('candidates');
  list.innerHTML = '<li>查询中…</li>';
  try {
    const response = await fetch(`/api/discover?provider=${encodeURIComponent(provider)}`);
    const result = await readResponse(response);
    const candidates = Array.isArray(result.candidates) ? result.candidates : [];
    list.innerHTML = '';
    if (!candidates.length) list.innerHTML = '<li>没有候选</li>';
    for (const candidate of candidates) {
      const item = document.createElement('li');
      item.textContent = candidate.contextWindow ? `${candidate.id} · ${candidate.contextWindow}` : candidate.id;
      const adopt = document.createElement('button');
      adopt.textContent = '加入 models';
      adopt.style.marginLeft = '8px';
      adopt.addEventListener('click', () => {
        try {
          const config = JSON.parse($('editor').value);
          if (!Array.isArray(config.models)) config.models = [];
          if (!Array.isArray(config.families)) config.families = [];
          if (config.models.some((model) => model?.id === candidate.id || model?.upstream === candidate.id)) {
            setStatus(`已在 models 中：${candidate.id}`, 'ok');
            return;
          }
          const id = modelIdFor(candidate.id, config.models);
          const family = familyForCandidate(config.families, candidate.id, provider);
          const model = {
            id,
            upstream: candidate.id,
            provider,
            ...(family ? { family: family.id } : {}),
            ...(Number.isSafeInteger(candidate.contextWindow) && candidate.contextWindow > 0
              ? { contextWindow: candidate.contextWindow }
              : {}),
            ...(Number.isSafeInteger(candidate.maxOutput) && candidate.maxOutput > 0
              ? { maxOutput: candidate.maxOutput }
              : {}),
          };
          config.models.push(model);
          $('editor').value = JSON.stringify(config, null, 2);
          editorDirty = true;
          setStatus(`已加入草稿：${id}${id !== candidate.id ? `（upstream: ${candidate.id}）` : ''}（记得校验并应用）`, 'ok');
        } catch (error) {
          setStatus(`草稿不是合法 JSON：${error.message}`, 'error');
        }
      });
      item.append(adopt);
      list.append(item);
    }
  } catch (error) {
    const item = document.createElement('li');
    item.className = 'error';
    item.textContent = error.message;
    list.replaceChildren(item);
  }
});

function appendLog(text, className = '') {
  const log = $('chat-log');
  if (!className) log.append(document.createTextNode(text));
  else {
    const span = document.createElement('span');
    span.className = className;
    span.textContent = text;
    log.append(span);
  }
  log.scrollTop = log.scrollHeight;
}

$('clear').addEventListener('click', () => { $('chat-log').textContent = ''; });

$('send').addEventListener('click', async () => {
  try {
    const model = $('chat-model').value.trim();
    const prompt = $('chat-prompt').value;
    if (!model || !prompt.trim()) { setStatus('模型和 prompt 都要填', 'error'); return; }
    $('chat-log').textContent = '';
    const payload = {
      model,
      prompt,
      ...($('chat-system').value ? { system: $('chat-system').value } : {}),
      ...($('chat-max').value ? { maxTokens: Number($('chat-max').value) } : {}),
    };
    const response = await fetch('/api/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const body = await response.json();
        message = typeof body.error === 'string' ? body.error : body.error?.message ?? message;
      } catch { /* non-JSON error */ }
      appendLog(`[error] ${message}\n`, 'state-error');
      return;
    }
    if (!response.body) {
      appendLog('[error] 响应没有可读流\n', 'state-error');
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const line = frame.replace(/^data: /, '').trim();
        if (!line) continue;
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event.type === 'text_delta') appendLog(event.text);
        else if (event.type === 'thinking_delta') appendLog(event.text, 'hint');
        else if (event.type === 'tool_call') appendLog(`\n[tool] ${event.name} ${JSON.stringify(event.input)}\n`, 'hint');
        else if (event.type === 'usage') appendLog(`\n[usage] in=${event.inputTokens} out=${event.outputTokens} cacheRead=${event.cacheRead} cacheWrite=${event.cacheWrite}\n`, 'hint');
        else if (event.type === 'error') {
          const message = event.error?.message ?? event.error?.code ?? '未知错误';
          appendLog(`\n[error] ${message}\n`, 'state-error');
        }
        else if (event.type === 'done') appendLog(`\n[done] ${event.stopReason}\n`, 'hint');
      }
    }
  } catch (error) {
    appendLog(`\n[error] ${error.message}\n`, 'state-error');
  }
});

try {
  await loadState();
} catch (error) {
  setStatus(`加载配置失败：${error.message}`, 'error');
}
