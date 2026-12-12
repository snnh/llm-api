import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, sendSse, startMock } from './helpers/mock.mjs';

const responsesConfig = (url) => ({
  version: 1,
  providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${url}/v1`, apiKey: 'test-key' }],
  families: [{
    id: 'resp',
    match: ['r-'],
    provider: 'resp',
    capabilities: { tools: true, modalities: ['text', 'image', 'audio'] },
  }],
});

const geminiConfig = (url) => ({
  version: 1,
  providers: [{ id: 'gemini', interfaceType: 'gemini-generate-content', baseUrl: `${url}/v1beta`, apiKey: 'gemini-key' }],
  families: [{
    id: 'gemini',
    match: ['gemini-'],
    provider: 'gemini',
    capabilities: { tools: true, modalities: ['text', 'image', 'audio'] },
  }],
});

const responsesOk = (res) => sendJson(res, {
  status: 'completed',
  service_tier: 'default',
  output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
  usage: { input_tokens: 1, output_tokens: 1 },
});

test('Responses maps fileId, inline audio, URL, PCM format and cache breakpoint', async (t) => {
  const mock = await startMock(({ res }) => responsesOk(res));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  const result = await llm.chat({
    model: 'r-audio',
    messages: [{
      role: 'user',
      content: [
        { type: 'audio', fileId: 'file-1' },
        { type: 'audio', data: 'AAAA', mediaType: 'audio/mpeg', promptCacheBreakpoint: { mode: 'explicit', ttl: '12h' } },
        { type: 'audio', url: 'https://cdn.example/clip.mp3' },
        { type: 'audio', data: 'BBBB', mediaType: 'audio/pcm', sampleRate: 16000 },
      ],
    }],
  });

  const content = mock.captured[0].body.input[0].content;
  assert.deepEqual(content[0], { type: 'input_audio', file_id: 'file-1' });
  assert.deepEqual(content[1], {
    type: 'input_audio',
    audio_url: 'data:audio/mpeg;base64,AAAA',
    prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' },
  });
  assert.deepEqual(content[2], { type: 'input_audio', audio_url: 'https://cdn.example/clip.mp3' });
  assert.deepEqual(content[3], {
    type: 'input_audio',
    audio_url: 'data:audio/pcm;base64,BBBB',
    format: { type: 'audio/pcm', sample_rate: 16000 },
  });
  assert.equal(result.serviceTier, 'default');
});

test('Chat maps wav/mp3 inline audio and rejects fileId, URL and unsupported formats', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    service_tier: 'fast',
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  }));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { tools: true, modalities: ['text', 'audio'] };
  const llm = createLLM(config);

  const result = await llm.chat({
    model: 'chat-1',
    messages: [{
      role: 'user',
      content: [
        { type: 'audio', data: 'AAAA', mediaType: 'audio/wav' },
        { type: 'audio', data: 'BBBB', mediaType: 'audio/mpeg' },
        { type: 'audio', data: 'CCCC', mediaType: 'audio/mp3' },
      ],
    }],
  });
  assert.deepEqual(mock.captured[0].body.messages[0].content, [
    { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
    { type: 'input_audio', input_audio: { data: 'BBBB', format: 'mp3' } },
    { type: 'input_audio', input_audio: { data: 'CCCC', format: 'mp3' } },
  ]);
  assert.equal(result.serviceTier, 'fast');

  const cases = [
    { part: { type: 'audio', fileId: 'file-1' }, pattern: /fileId|内联/ },
    { part: { type: 'audio', url: 'https://cdn.example/clip.mp3' }, pattern: /内联/ },
    { part: { type: 'audio', data: 'CCCC', mediaType: 'audio/ogg' }, pattern: /wav|mp3/ },
  ];
  for (const item of cases) {
    await assert.rejects(
      () => llm.chat({ model: 'chat-1', messages: [{ role: 'user', content: [item.part] }] }),
      (error) => error.code === 'UNSUPPORTED_FEATURE' && item.pattern.test(error.message),
    );
  }
});

test('Gemini maps audio data, URL and data URL to inlineData/fileData', async (t) => {
  const mock = await startMock(({ res }) => sendJson(res, {
    candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
  }));
  t.after(() => mock.close());
  const llm = createLLM(geminiConfig(mock.url));

  await llm.chat({
    model: 'gemini-4-argon',
    messages: [{
      role: 'user',
      content: [
        { type: 'audio', data: 'AAAA', mediaType: 'audio/mp3' },
        { type: 'audio', url: 'https://generativelanguage.googleapis.com/v1beta/files/audio-1', mediaType: 'audio/wav' },
        { type: 'audio', url: 'data:audio/ogg;base64,BBBB' },
      ],
    }],
  });

  assert.deepEqual(mock.captured[0].body.contents[0].parts, [
    { inlineData: { mimeType: 'audio/mp3', data: 'AAAA' } },
    { fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/audio-1', mimeType: 'audio/wav' } },
    { inlineData: { mimeType: 'audio/ogg', data: 'BBBB' } },
  ]);

  await assert.rejects(
    () => llm.chat({
      model: 'gemini-4-argon',
      messages: [{ role: 'user', content: [{ type: 'audio', fileId: 'file-1' }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /fileId/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'gemini-4-argon',
      messages: [{ role: 'user', content: [{ type: 'audio', url: 'https://example.test/audio.mp3' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /mediaType/.test(error.message),
  );
});

test('Anthropic rejects audio declarations and requests', async () => {
  const config = baseConfig('http://127.0.0.1:1');
  config.families[1].capabilities = { tools: true, modalities: ['text', 'audio'] };
  const llm = createLLM(config);
  assert.ok(llm.validate().some((item) =>
    item.severity === 'error' && item.path === 'families[claude].capabilities.modalities' &&
    /不支持音频/.test(item.message)));
  assert.equal(llm.model('claude-1').state, 'error');

  const requestLLM = createLLM(baseConfig('http://127.0.0.1:1'));
  await assert.rejects(
    () => requestLLM.chat({
      model: 'claude-1',
      messages: [{ role: 'user', content: [{ type: 'audio', data: 'AAAA', mediaType: 'audio/wav' }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /Anthropic Messages 不支持音频输入/.test(error.message),
  );
});

test('audio validation enforces position, capability, source shape and protocol fields', async () => {
  const noAudio = baseConfig('http://127.0.0.1:1');
  noAudio.families[0].capabilities = { modalities: ['text'] };
  await assert.rejects(
    () => createLLM(noAudio).chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'audio', data: 'AAAA', mediaType: 'audio/wav' }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /未声明音频输入/.test(error.message),
  );

  const allowed = baseConfig('http://127.0.0.1:1');
  allowed.families[0].capabilities = { modalities: ['text', 'audio'] };
  const llm = createLLM(allowed);
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'assistant', content: [{ type: 'audio', data: 'AAAA', mediaType: 'audio/wav' }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /只支持 user/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'audio' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /三者之一/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'audio', data: 'data:audio/wav;base64,AAAA', mediaType: 'audio/wav' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /raw base64/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'audio', data: 'AAAA', mediaType: 'audio/pcm', sampleRate: 16000 }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /sampleRate/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'audio', data: 'AAAA', mediaType: 'audio/pcm', sampleRate: 100 }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /8000/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{
        role: 'user',
        content: [{ type: 'audio', url: 'https://cdn.example/clip.pcm', mediaType: 'audio/pcm', sampleRate: 16000 }],
      }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /sampleRate 只适用于 data/.test(error.message),
  );
});

test('audio cache breakpoints are Responses-only', async () => {
  const llm = createLLM(geminiConfig('http://127.0.0.1:1'));
  await assert.rejects(
    () => llm.chat({
      model: 'gemini-4-argon',
      messages: [{
        role: 'user',
        content: [{
          type: 'audio',
          data: 'AAAA',
          mediaType: 'audio/mp3',
          promptCacheBreakpoint: { mode: 'explicit' },
        }],
      }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /promptCacheBreakpoint/.test(error.message),
  );
});

test('Chat streaming surfaces the actual service tier in the done event', async (t) => {
  const mock = await startMock(({ res }) => sendSse(res, [
    { data: { service_tier: 'fast', choices: [{ delta: { content: 'ok' } }] } },
    { data: { choices: [{ delta: {}, finish_reason: 'stop' }] } },
    { data: '[DONE]' },
  ]));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { tools: true, serviceTiers: ['fast'] };
  const llm = createLLM(config);

  let done;
  for await (const event of llm.chatStream({
    model: 'chat-1',
    messages: [{ role: 'user', content: 'x' }],
    serviceTier: 'fast',
  })) {
    if (event.type === 'done') done = event;
  }
  assert.equal(done?.serviceTier, 'fast');
  assert.equal(mock.captured[0].body.service_tier, 'fast');
});

test('Responses requires sampleRate for raw audio/pcm', async () => {
  const llm = createLLM(responsesConfig('http://127.0.0.1:1'));
  await assert.rejects(
    () => llm.chat({
      model: 'r-audio',
      messages: [{ role: 'user', content: [{ type: 'audio', data: 'AAAA', mediaType: 'audio/pcm' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /sampleRate/.test(error.message),
  );
});
