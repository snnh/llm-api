import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM } from '../dist/index.js';
import { baseConfig, sendJson, startMock } from './helpers/mock.mjs';

const responsesConfig = (url) => ({
  version: 1,
  providers: [{ id: 'resp', interfaceType: 'openai-responses', baseUrl: `${url}/v1`, apiKey: 'test-key' }],
  families: [
    {
      id: 'resp',
      match: ['r-'],
      provider: 'resp',
      capabilities: { tools: true, modalities: ['text', 'image', 'video'], videoQuality: { medium: 'default', default: 'default', high: 'high' } },
    },
  ],
});

const geminiConfig = (url) => ({
  version: 1,
  providers: [{ id: 'gemini', interfaceType: 'gemini-generate-content', baseUrl: `${url}/v1beta`, apiKey: 'gemini-key' }],
  families: [
    {
      id: 'gemini',
      match: ['gemini-'],
      provider: 'gemini',
      capabilities: {
        tools: true,
        modalities: ['text', 'image', 'video'],
        videoQuality: {
          medium: 'MEDIA_RESOLUTION_MEDIUM',
          default: 'MEDIA_RESOLUTION_MEDIUM',
          high: 'MEDIA_RESOLUTION_HIGH',
        },
      },
    },
  ],
});

const sendOk = (res, wire) => {
  if (wire === 'chat') {
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  } else if (wire === 'responses') {
    sendJson(res, {
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  } else if (wire === 'anthropic') {
    sendJson(res, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
  } else {
    sendJson(res, { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] });
  }
};

test('chat maps video url, fps and quality to video_url', async (t) => {
  const mock = await startMock(({ res }) => sendOk(res, 'chat'));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[0].capabilities = { tools: true, modalities: ['text', 'image', 'video'], videoQuality: { medium: 'default', default: 'default', high: 'high' } };
  const llm = createLLM(config);

  await llm.chat({
    model: 'chat-1',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'watch' },
        { type: 'video', url: 'https://cdn.example/clip.mp4', fps: 2, quality: 'medium' },
        { type: 'video', data: 'AAAA', mediaType: 'video/mp4', quality: 'high' },
        { type: 'video', url: 'https://cdn.example/clip-2.mp4', quality: 'custom' },
      ],
    }],
  });

  const content = mock.captured[0].body.messages[0].content;
  assert.deepEqual(content[1], {
    type: 'video_url',
    video_url: { url: 'https://cdn.example/clip.mp4', fps: 2, detail: 'default' },
  });
  assert.deepEqual(content[2], {
    type: 'video_url',
    video_url: { url: 'data:video/mp4;base64,AAAA', detail: 'high' },
  });
  assert.deepEqual(content[3], {
    type: 'video_url',
    video_url: { url: 'https://cdn.example/clip-2.mp4', detail: 'custom' },
  });
});

test('responses maps video url, fps and quality to input_video', async (t) => {
  const mock = await startMock(({ res }) => sendOk(res, 'responses'));
  t.after(() => mock.close());
  const llm = createLLM(responsesConfig(mock.url));

  await llm.chat({
    model: 'r-1',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'watch' },
        { type: 'video', url: 'https://cdn.example/clip.mp4', fps: 3, quality: 'medium' },
        { type: 'video', data: 'BBBB', mediaType: 'video/mp4' },
      ],
    }],
  });

  const content = mock.captured[0].body.input[0].content;
  assert.deepEqual(content[1], {
    type: 'input_video',
    video_url: { url: 'https://cdn.example/clip.mp4', fps: 3, detail: 'default' },
  });
  assert.deepEqual(content[2], { type: 'input_video', video_url: 'data:video/mp4;base64,BBBB' });
});

test('anthropic maps video url, raw base64, data URL, fps and quality to source blocks', async (t) => {
  const mock = await startMock(({ res }) => sendOk(res, 'anthropic'));
  t.after(() => mock.close());
  const config = baseConfig(mock.url);
  config.families[1].capabilities = { tools: true, modalities: ['text', 'image', 'video'], videoQuality: { medium: 'default', default: 'default', high: 'high' } };
  const llm = createLLM(config);

  await llm.chat({
    model: 'claude-1',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'watch' },
        { type: 'video', url: 'https://cdn.example/clip.mp4', mediaType: 'video/mp4', fps: 4, quality: 'medium' },
        { type: 'video', data: 'CCCC', mediaType: 'video/mp4' },
        { type: 'video', url: 'data:video/webm;base64,DDDD', quality: 'high' },
      ],
    }],
  });

  const content = mock.captured[0].body.messages[0].content;
  assert.deepEqual(content[1], {
    type: 'video',
    source: { type: 'url', url: 'https://cdn.example/clip.mp4', media_type: 'video/mp4', fps: 4, detail: 'default' },
  });
  assert.deepEqual(content[2], { type: 'video', source: { type: 'base64', media_type: 'video/mp4', data: 'CCCC' } });
  assert.deepEqual(content[3], {
    type: 'video',
    source: { type: 'base64', media_type: 'video/webm', data: 'DDDD', detail: 'high' },
  });
});

test('Gemini maps video URL, fps and quality to fileData/inlineData + metadata', async (t) => {
  const mock = await startMock(({ res }) => sendOk(res, 'gemini'));
  t.after(() => mock.close());
  const llm = createLLM(geminiConfig(mock.url));

  await llm.chat({
    model: 'gemini-4-argon',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'watch' },
        { type: 'video', url: 'https://generativelanguage.googleapis.com/v1beta/files/abc', mediaType: 'video/mp4', fps: 3, quality: 'default' },
        { type: 'video', data: 'EEEE', mediaType: 'video/webm', quality: 'high' },
        { type: 'video', url: 'data:video/quicktime;base64,FFFF' },
      ],
    }],
  });

  const parts = mock.captured[0].body.contents[0].parts;
  assert.deepEqual(parts[1], {
    fileData: { fileUri: 'https://generativelanguage.googleapis.com/v1beta/files/abc', mimeType: 'video/mp4' },
    videoMetadata: { fps: 3 },
    mediaResolution: { level: 'MEDIA_RESOLUTION_MEDIUM' },
  });
  assert.deepEqual(parts[2], {
    inlineData: { mimeType: 'video/webm', data: 'EEEE' },
    mediaResolution: { level: 'MEDIA_RESOLUTION_HIGH' },
  });
  assert.deepEqual(parts[3], { inlineData: { mimeType: 'video/quicktime', data: 'FFFF' } });
});

test('video capabilities, position and shape are validated before transport', async () => {
  const noVideo = baseConfig('http://127.0.0.1:1');
  noVideo.families[0].capabilities = { modalities: ['text', 'image'] };
  await assert.rejects(
    () => createLLM(noVideo).chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', url: 'https://cdn.example/clip.mp4' }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /未声明视频输入/.test(error.message),
  );

  const allowed = baseConfig('http://127.0.0.1:1');
  allowed.families[0].capabilities = { modalities: ['text', 'video'] };
  const llm = createLLM(allowed);
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'assistant', content: [{ type: 'video', url: 'https://cdn.example/clip.mp4' }] }],
    }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /只支持 user 消息/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /二选一/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', url: '', data: 'AAAA', mediaType: 'video/mp4' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /二选一/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', data: 'AAAA' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /mediaType/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', url: 'data:video/mp4,not-base64' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /base64/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', data: 'data:video/mp4;base64,AAAA', mediaType: 'video/mp4' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /raw base64/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', url: 'https://cdn.example/clip.mp4', fps: 0 }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /fps/.test(error.message),
  );
  await assert.rejects(
    () => llm.chat({
      model: 'chat-1',
      messages: [{ role: 'user', content: [{ type: 'video', url: 'https://cdn.example/clip.mp4', quality: '' }] }],
    }),
    (error) => error.code === 'INVALID_REQUEST' && /quality/.test(error.message),
  );
});
