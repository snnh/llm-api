import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLM, loadConfig } from '../dist/index.js';
import { sendJson, sendSse, startMock } from './helpers/mock.mjs';

const PRESET = 'presets/mainstream-2026-12.config.yaml';

test('mainstream preset loads clean and resolves every flagship', () => {
  const config = loadConfig(PRESET);
  const llm = createLLM(config);
  const diagnostics = llm.validate();
  assert.deepEqual(diagnostics.filter((d) => d.severity === 'error'), []);
  assert.equal(config.providers.length, 27);
  assert.equal(config.families?.length, 48);
  assert.equal(config.models?.length, 51);

  const expectations = [
    ['deepseek-v4-pro', 'deepseek', 1000000, 384000],
    ['deepseek-v4.1-flash', 'deepseek', 1000000, 384000],
    ['deepseek-flash', 'deepseek-responses', 1000000, 384000],
    ['deepseek-v4-pro-responses', 'deepseek-responses', 1000000, 384000],
    ['deepseek-flash-anthropic', 'deepseek-anthropic', 1000000, 384000],
    ['deepseek-v4-pro-anthropic', 'deepseek-anthropic', 1000000, 384000],
    ['qwen4-max', 'qwen', 1000000, 262144],
    ['qwen4-35b-a3b', 'qwen', 1000000, 262144],
    ['qwen3.8-max', 'qwen', 1000000, 65536],
    ['qwen3.8-flash', 'qwen', 1000000, 65536],
    ['glm-5.4', 'zhipu', 1000000, 128000],
    ['glm-5.3', 'zhipu', 1000000, 128000],
    ['kimi-k3.2-flash', 'moonshot', 1000000, 1048576],
    ['kimi-k3.1-pro', 'moonshot', 1000000, 1048576],
    ['kimi-k3.1-pro-highspeed', 'moonshot', 1000000, 1048576],
    ['kimi-k3', 'moonshot', 1000000, 1048576],
    ['MiniMax-M3.1-Flash', 'minimax', 1000000, 128000],
    ['MiniMax-M4', 'minimax-anthropic', 1000000, 262144],
    ['MiniMax-M4-openai', 'minimax', 1000000, 262144],
    ['MiniMax-M4-responses', 'minimax-responses', 1000000, 262144],
    ['claude-opus-5-6', 'anthropic', 1000000, 128000],
    ['claude-sonnet-5-6', 'anthropic', 1000000, 128000],
    ['claude-opus-5-5', 'anthropic', 1000000, 128000],
    ['claude-sonnet-5-5', 'anthropic', 1000000, 128000],
    ['gpt-6-astra', 'openai', 1050000, 128000],
    ['gpt-6.3-astra', 'openai', 1050000, 128000],
    ['gpt-6.2-astra', 'openai', 1050000, 128000],
    ['gpt-6.2-sol', 'openai', 1050000, 128000],
    ['gemini-4-argon', 'google', 1048576, 65536],
    ['gemini-4-argon-native', 'google-native', 1048576, 65536],
    ['gemini-3.8-flash-native', 'google-native', 1000000, 65536],
    ['grok-4.7', 'xai', 500000, 65536],
    ['mistral-large-4', 'mistral', 1000000, 65536],
    ['ernie-5.5-flash-preview', 'baidu', 1000000, 1000000],
    ['ernie-light-dt-1.0', 'baidu', 1000000, 131072],
    ['hy3', 'tencent', 256000, 65536],
    ['step-3.7-flash', 'stepfun', 256000, 65536],
    ['doubao-seed-2-1-lite-260915', 'bytedance', 256000, 65536],
    ['decision-model', 'qwen-decision', 268288, 4096],
    ['jev-1.16.0', 'typesafe', 64000, 4096],
    ['jev-1.14.0', 'typesafe', 64000, 4096],
    ['jev-1.13.0', 'typesafe', 64000, 4096],
    ['pplx-decider-v1.3', 'perplexity', 256000, 4096],
    ['pplx-decider-flash-v1.3', 'perplexity', 256000, 4096],
    ['guardian-1-decider', 'perplexity', 256000, 4096],
    ['microsoft-decision-1.1', 'azure-decision', 32767, 4096],
    ['clef-2', 'cloudflare', 65536, 4096],
    ['clef', 'cloudflare', 65536, 4096],
    ['clef-flash', 'cloudflare', 24576, 4096],
    ['clef-omni', 'cloudflare', 64000, 4096],
    ['gpt-6-luna-decisions', 'openai-decisions', 1050000, 128000],
  ];
  for (const [id, provider, contextWindow, maxOutput] of expectations) {
    const view = llm.model(id);
    assert.ok(view, `未解析：${id}`);
    assert.equal(view.provider, provider, `${id} provider`);
    assert.equal(view.contextWindow, contextWindow, `${id} context`);
    assert.equal(view.maxOutput, maxOutput, `${id} output`);
    assert.equal(view.state, 'ok', `${id} state`);
  }
  assert.equal(llm.model('ernie-5.0'), undefined, 'ERNIE 5.0 should no longer resolve');
  assert.equal(llm.model('gpt-5'), undefined, 'retired GPT-5 alias should not resolve');
  assert.equal(llm.model('gpt-5.1'), undefined, 'deprecated GPT-5.1 should not resolve');
  assert.equal(llm.model('o3'), undefined, 'retired o3 alias should not resolve');
  assert.equal(llm.model('o4-mini'), undefined, 'retired o4-mini should not resolve');
  assert.equal(llm.model('claude-sonnet-4-5'), undefined, 'retired Claude Sonnet 4.5 should not resolve');
  assert.equal(llm.model('claude-opus-4-5'), undefined, 'deprecated Claude Opus 4.5 should not resolve');
  assert.equal(llm.model('doubao-seed-2-0-lite-260215'), undefined, 'retired Doubao 260215 should not resolve');
  assert.ok(llm.model('gpt-5.6'), 'active GPT-5.6 should resolve');
  assert.ok(llm.model('claude-opus-4-8'), 'active Claude Opus 4.8 should resolve');
  assert.ok(llm.model('doubao-seed-2-1-lite-260915'), 'active Doubao Seed 2.1 should resolve');
});

test('preset declares each vendor dialect exactly once', () => {
  const llm = createLLM(loadConfig(PRESET));
  assert.equal(llm.model('glm-5.4').capabilities.thinkingStyle, 'fixed');
  assert.deepEqual(llm.model('glm-5.4').capabilities.modalities, ['text', 'image', 'video']);
  assert.equal(llm.model('glm-5.3').capabilities.thinkingStyle, 'fixed');
  assert.equal(llm.model('glm-5.2').capabilities.thinkingStyle, 'thinking');
  assert.equal(llm.model('qwen3.8-max').capabilities.thinkingStyle, 'enable_thinking');
  assert.equal(llm.model('qwen4-max').capabilities.thinkingStyle, 'enable_thinking');
  assert.deepEqual(llm.model('qwen4-max').capabilities.thinking, ['enabled', 'disabled']);
  assert.deepEqual(llm.model('qwen4-max').capabilities.effort, ['low', 'high', 'xhigh']);
  assert.equal(llm.model('qwen4-max').capabilities.reasoningContent, true);
  assert.deepEqual(llm.model('qwen4-max').capabilities.modalities, ['text', 'image', 'video']);
  assert.equal(llm.model('qwen4-35b-a3b').provider, 'qwen');
  assert.equal(llm.model('qwen4-35b-a3b').capabilities.reasoningContent, true);
  assert.equal(llm.model('kimi-k3').capabilities.thinkingStyle, 'effort_only');
  assert.equal(llm.model('kimi-k3').capabilities.deferLoading, true);
  assert.deepEqual(llm.model('kimi-k3').capabilities.modalities, ['text', 'image', 'video']);
  assert.deepEqual(llm.model('kimi-k3.2-flash').capabilities.effort, ['low', 'high', 'max']);
  assert.equal(llm.model('kimi-k3.2-flash').capabilities.reasoningContent, true);
  assert.equal(llm.model('kimi-k3.1-pro').source, 'model');
  assert.equal(llm.model('kimi-k3.1-pro-highspeed').provider, 'moonshot');
  assert.equal(llm.model('deepseek-v4-pro').capabilities.deferLoading, true);
  assert.equal(llm.model('deepseek-flash').capabilities.thinkingStyle, 'effort_only');
  assert.equal(llm.model('deepseek-flash').capabilities.reasoningContent, true);
  assert.equal(llm.model('deepseek-flash-anthropic').capabilities.outputConfigEffort, true);
  assert.equal(llm.model('MiniMax-M3.1-Flash').capabilities.thinkingStyle, 'effort_only');
  assert.equal(llm.model('MiniMax-M4').interfaceType, 'anthropic-messages');
  assert.equal(llm.model('MiniMax-M4').capabilities.thinkingStyle, 'adaptive');
  assert.equal(llm.model('MiniMax-M4').defaults.maxTokens, 131072);
  assert.deepEqual(llm.model('MiniMax-M4').capabilities.modalities, ['text', 'image', 'video']);
  assert.deepEqual(llm.model('MiniMax-M4').capabilities.videoQuality, { low: 'low', medium: 'default', default: 'default', high: 'high' });
  assert.deepEqual(llm.model('MiniMax-M4').capabilities.thinking, ['enabled', 'adaptive']);
  assert.equal(llm.model('MiniMax-M4-openai').interfaceType, 'openai-chat-completions');
  assert.equal(llm.model('MiniMax-M4-openai').capabilities.thinkingStyle, 'effort_only');
  assert.equal(llm.model('MiniMax-M4-openai').capabilities.reasoningContent, true);
  assert.deepEqual(llm.model('MiniMax-M4-openai').capabilities.modalities, ['text', 'image', 'video']);
  assert.deepEqual(llm.model('MiniMax-M4-openai').capabilities.videoQuality, { low: 'low', medium: 'default', default: 'default', high: 'high' });
  assert.equal(llm.model('MiniMax-M4-responses').interfaceType, 'openai-responses');
  assert.equal(llm.model('MiniMax-M4-responses').capabilities.thinkingStyle, 'effort_only');
  assert.deepEqual(llm.model('MiniMax-M4-responses').capabilities.modalities, ['text', 'image', 'video']);
  assert.deepEqual(llm.model('MiniMax-M4-responses').capabilities.videoQuality, { low: 'low', medium: 'default', default: 'default', high: 'high' });
  assert.equal(llm.model('claude-opus-5-5').capabilities.thinkingStyle, 'adaptive');
  assert.equal(llm.model('claude-opus-5-6').capabilities.thinkingStyle, 'adaptive');
  assert.equal(llm.model('claude-sonnet-5-6').capabilities.thinkingStyle, 'adaptive');
  assert.ok(llm.model('claude-opus-5-6').capabilities.unsupportedParams.includes('temperature'));
  assert.equal(llm.model('decision-model').interfaceType, 'systemone');
  assert.equal(llm.model('decision-model').capabilities.modalities.includes('image'), true);
  assert.equal(llm.model('jev-latest').provider, 'typesafe');
  assert.equal(llm.model('pplx-decider-latest').provider, 'perplexity');
  assert.equal(llm.model('clef-2').interfaceType, 'systemone');
  assert.equal(llm.model('microsoft-decision-1.1').interfaceType, 'systemone');
  assert.equal(llm.model('gpt-6-luna-decisions').interfaceType, 'openai-decisions');
  assert.equal(llm.model('gpt-6-luna-decisions').upstream, 'gpt-6-luna');
  assert.equal(llm.model('gpt-6-astra').capabilities.responsesEncryptedReplay, true);
  assert.equal(llm.model('gemini-4-argon').interfaceType, 'openai-chat-completions');
  assert.equal(llm.model('gemini-4-argon-native').interfaceType, 'gemini-generate-content');
  assert.equal(llm.model('gemini-4-argon-native').capabilities.thinkingStyle, 'effort_only');
  assert.deepEqual(llm.model('gemini-4-argon-native').capabilities.modalities, ['text', 'image', 'video', 'audio']);
  assert.deepEqual(llm.model('gemini-3.8-flash-native').capabilities.modalities, ['text', 'image', 'video', 'audio']);
  assert.deepEqual(llm.model('gemini-4-argon-native').capabilities.videoQuality, {
    low: 'MEDIA_RESOLUTION_LOW',
    medium: 'MEDIA_RESOLUTION_MEDIUM',
    default: 'MEDIA_RESOLUTION_MEDIUM',
    high: 'MEDIA_RESOLUTION_HIGH',
  });
  assert.equal(llm.model('gpt-6.3-astra').capabilities.thinkingStyle, 'effort_only');
  assert.deepEqual(llm.model('gpt-6.3-astra').capabilities.effort, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(llm.model('gpt-6.3-astra').capabilities.modalities, ['text', 'image', 'audio']);
  assert.deepEqual(llm.model('gpt-6.3-astra').capabilities.reasoningModes, ['standard']);
  assert.deepEqual(llm.model('gpt-6.3-astra').capabilities.serviceTiers, ['fast', 'priority']);
  assert.equal(llm.model('gpt-6.3-astra').capabilities.responsesEncryptedReplay, true);
  assert.equal(llm.model('gpt-6.3-astra').capabilities.persistentReasoning, true);
  assert.equal(llm.model('gpt-6.3-astra').capabilities.background, true);
  assert.deepEqual(llm.model('gpt-6.3-astra').capabilities.unsupportedParams, [
    'temperature', 'topP', 'top_p', 'topLogprobs', 'top_logprobs', 'logprobs',
  ]);
  assert.equal(llm.model('gpt-6.2-astra').capabilities.thinkingStyle, 'effort_only');
  assert.deepEqual(llm.model('gpt-6.2-astra').capabilities.effort, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(llm.model('gpt-6.2-astra').capabilities.reasoningModes, ['standard', 'pro']);
  assert.deepEqual(llm.model('gpt-6.2-astra').capabilities.serviceTiers, ['fast', 'priority', 'ultrafast']);
  assert.deepEqual(llm.model('gpt-6-astra').capabilities.serviceTiers, ['fast', 'priority', 'ultrafast']);
  assert.deepEqual(llm.model('gpt-6.2-astra').capabilities.unsupportedParams, [
    'temperature', 'topP', 'top_p', 'topLogprobs', 'top_logprobs', 'logprobs',
  ]);
  assert.equal(llm.model('ernie-5.5').contextWindow, 1000000, '旧短名仍解析到 5.5');
  assert.equal(llm.model('ernie-5.5-flash-preview').capabilities.thinkingStyle, 'thinking');
  assert.deepEqual(llm.model('ernie-5.5-flash-preview').capabilities.effort, ['low', 'medium', 'high']);
  assert.equal(llm.model('ernie-5.5-flash-preview').capabilities.reasoningContent, true);
  assert.deepEqual(llm.model('ernie-5.5-flash-preview').capabilities.modalities, ['text']);
  assert.equal(llm.model('ernie-light-dt-1.0').capabilities.thinkingStyle, 'thinking');
  assert.deepEqual(llm.model('ernie-light-dt-1.0').capabilities.effort, ['low', 'high', 'max']);
  assert.equal(llm.model('ernie-light-dt-1.0').capabilities.reasoningContent, true);
  assert.deepEqual(llm.model('ernie-light-dt-1.0').capabilities.modalities, ['text']);
  assert.equal(llm.model('grok-4.7').capabilities.thinkingStyle, 'effort_only');
  // 同前缀家族按最长匹配取胜
  assert.equal(llm.model('glm-5.3').source, 'model');
  assert.equal(llm.model('glm-5.3-flash').provider, 'zhipu');
  // provider/model 寻址
  assert.equal(llm.model('zhipu/glm-5.3').provider, 'zhipu');
});

test('preset carries no pricing fields', () => {
  const llm = createLLM(loadConfig(PRESET));
  assert.equal(JSON.stringify(llm.describe()).includes('pricing'), false);
});

test('preset requests hit the right wire shapes', async (t) => {
  const mock = await startMock(({ res, req, body }) => {
    if (req.url.endsWith('/messages')) {
      sendJson(res, { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } });
      return;
    }
    if (req.url.endsWith('/responses')) {
      sendJson(res, {
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      return;
    }
    if (req.url.endsWith('/systemone') || req.url.endsWith('/decisions') || req.url.includes('/@cf/cloudflare/')) {
      if (body.model === 'gpt-6-luna') {
        sendJson(res, {
          model: 'gpt-6-luna',
          answers: [{ type: 'predicate', name: 'ok', probability: 0.9 }],
          usage: { input_tokens: 1, output_tokens: 0 },
        });
        return;
      }
      sendJson(res, {
        model: body.model,
        answers: { ok: { type: 'noul', noul: 0.9 } },
        usage: { input_tokens: 1, output_tokens: 0 },
      });
      return;
    }
    if (req.url.includes(':generateContent')) {
      sendJson(res, {
        candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
      });
      return;
    }
    void body;
    sendJson(res, { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  });
  t.after(() => mock.close());

  const config = loadConfig(PRESET);
  for (const provider of config.providers) {
    provider.baseUrl = `${mock.url}/v1/${provider.id}`;
    provider.apiKey = 'test-key';
    delete provider.apiKeyEnv;
  }
  const llm = createLLM(config);
  const ask = (model, extra = {}) => llm.chat({ model, messages: [{ role: 'user', content: 'x' }], ...extra });
  const decide = (model, extra = {}) => llm.decide({
    model,
    state: 'x',
    questions: { ok: { type: 'noul', instructions: 'ok?' } },
    ...extra,
  });
  const lastBody = () => mock.captured.at(-1).body;
  const lastPath = () => mock.captured.at(-1).path;

  // GLM-5.3：Anthropic 协议 + 恒开思考 + effort -> output_config.effort
  await ask('glm-5.3', { effort: 'max' });
  assert.deepEqual(lastBody().thinking, { type: 'enabled' });
  assert.deepEqual(lastBody().output_config, { effort: 'max' });

  // Qwen3.8：enable_thinking
  await ask('qwen3.8-max', { thinking: 'enabled' });
  assert.equal(lastBody().enable_thinking, true);

  // Qwen4：enable_thinking + reasoning_effort，回放 reasoning_content
  await ask('qwen4-max', { thinking: 'enabled', effort: 'xhigh' });
  assert.equal(lastBody().enable_thinking, true);
  assert.equal(lastBody().reasoning_effort, 'xhigh');
  await ask('qwen4-35b-a3b', { thinking: 'disabled' });
  assert.equal(lastBody().enable_thinking, false);
  await llm.chat({
    model: 'qwen4-max',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', reasoning: { text: 'plan' }, content: 'a' },
      { role: 'user', content: 'next' },
    ],
  });
  assert.equal(lastBody().messages[1].reasoning_content, 'plan');

  // ERNIE 5.5 / Light DT：thinking:{type} + reasoning_effort
  await ask('ernie-5.5-flash-preview', { thinking: 'enabled', effort: 'medium' });
  assert.deepEqual(lastBody().thinking, { type: 'enabled' });
  assert.equal(lastBody().reasoning_effort, 'medium');
  await ask('ernie-light-dt-1.0', { thinking: 'disabled', effort: 'max' });
  assert.deepEqual(lastBody().thinking, { type: 'disabled' });
  assert.equal(lastBody().reasoning_effort, 'max');

  // Kimi K3：reasoning_effort + 动态工具加载
  await ask('kimi-k3', { effort: 'high', tools: [{ name: 'slow', parameters: { type: 'object' } }], deferredTools: ['slow'] });
  assert.equal(lastBody().reasoning_effort, 'high');
  assert.equal(lastBody().tools[0].defer_loading, true);

  // DeepSeek V4：thinking:{type} + defer_loading
  await ask('deepseek-v4-pro', { thinking: 'enabled', tools: [{ name: 'slow', parameters: { type: 'object' } }], deferredTools: ['slow'] });
  assert.deepEqual(lastBody().thinking, { type: 'enabled' });
  assert.equal(lastBody().tools[0].defer_loading, true);

  // DeepSeek Responses：reasoning.effort + plain-text reasoning 回放，不发 include
  await ask('deepseek-flash', { effort: 'max' });
  assert.deepEqual(lastBody().reasoning, { effort: 'max' });
  assert.equal(lastBody().include, undefined);
  await llm.chat({
    model: 'deepseek-flash',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', reasoning: { text: 'plan' }, content: 'a' },
    ],
  });
  assert.deepEqual(lastBody().input.find((item) => item.type === 'reasoning'), {
    type: 'reasoning',
    content: [{ type: 'reasoning_text', text: 'plan' }],
  });

  // DeepSeek Chat：reasoning_content 回放
  await llm.chat({
    model: 'deepseek-v4-pro',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', reasoning: { text: 'why' }, content: 'a' },
      { role: 'user', content: 'next' },
    ],
  });
  assert.equal(lastBody().messages[1].reasoning_content, 'why');

  // MiniMax M3.1：max_completion_tokens（只在给了上限时发）+ reasoning_effort
  await ask('MiniMax-M3.1-Flash', { effort: 'max' });
  assert.equal(lastBody().max_completion_tokens, undefined);
  assert.equal(lastBody().reasoning_effort, 'max');
  await ask('MiniMax-M3.1-Flash', { effort: 'max', maxTokens: 1024 });
  assert.equal(lastBody().max_completion_tokens, 1024);

  // MiniMax M4：裸名走 Anthropic，Bearer 鉴权 + adaptive thinking + 128K 默认上限
  await ask('MiniMax-M4', {
    effort: 'max',
    thinking: 'adaptive',
    tools: [{ name: 'clock', description: 'read clock', parameters: { type: 'object' } }],
  });
  assert.ok(mock.captured.at(-1).path.endsWith('/v1/messages'));
  assert.equal(mock.captured.at(-1).headers.authorization, 'Bearer test-key');
  assert.equal(mock.captured.at(-1).headers['x-api-key'], undefined);
  assert.deepEqual(lastBody().thinking, { type: 'adaptive' });
  assert.deepEqual(lastBody().output_config, { effort: 'max' });
  assert.equal(lastBody().max_tokens, 131072);
  assert.equal(lastBody().tools[0].name, 'clock');
  assert.deepEqual(lastBody().tools[0].input_schema, { type: 'object' });
  await ask('MiniMax-M4', { maxTokens: 262144 });
  assert.equal(lastBody().max_tokens, 262144);
  await assert.rejects(
    ask('MiniMax-M4', { thinking: 'disabled' }),
    (error) => error.code === 'INVALID_REQUEST' && /不支持思考模式/.test(error.message),
  );

  // MiniMax M4 OpenAI：reasoning_effort + reasoning_content，不默认发上限
  await ask('MiniMax-M4-openai', { effort: 'high' });
  assert.ok(mock.captured.at(-1).path.endsWith('/chat/completions'));
  assert.equal(lastBody().reasoning_effort, 'high');
  assert.equal(lastBody().thinking, undefined);
  assert.equal(lastBody().max_completion_tokens, undefined);
  await ask('MiniMax-M4-openai', { maxTokens: 1024 });
  assert.equal(lastBody().max_completion_tokens, 1024);
  await llm.chat({
    model: 'MiniMax-M4-openai',
    messages: [{ role: 'assistant', reasoning: { text: 'plan' }, content: 'a' }],
  });
  assert.equal(lastBody().messages[0].reasoning_content, 'plan');
  await assert.rejects(
    ask('MiniMax-M4-openai', { thinking: 'disabled' }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /暂不支持该功能/.test(error.message),
  );

  // MiniMax M4 Responses：reasoning.effort，不默认发上限
  await ask('MiniMax-M4-responses', { effort: 'high' });
  assert.ok(mock.captured.at(-1).path.endsWith('/responses'));
  assert.equal(mock.captured.at(-1).headers.authorization, 'Bearer test-key');
  assert.deepEqual(lastBody().reasoning, { effort: 'high' });
  assert.equal(lastBody().max_output_tokens, undefined);
  await ask('MiniMax-M4-responses', { maxTokens: 1024 });
  assert.equal(lastBody().max_output_tokens, 1024);
  await assert.rejects(
    ask('MiniMax-M4-responses', { thinking: 'disabled' }),
    (error) => error.code === 'UNSUPPORTED_FEATURE',
  );

  // Claude 5.5 / 5.6：adaptive + output_config.effort + 显式缓存断点
  await ask('claude-opus-5-5', { effort: 'xhigh', system: 'prefix' });
  assert.deepEqual(lastBody().thinking, { type: 'adaptive' });
  assert.deepEqual(lastBody().output_config, { effort: 'xhigh' });
  assert.deepEqual(lastBody().system[0].cache_control, { type: 'ephemeral' });
  await ask('claude-opus-5-6', { effort: 'high', system: 'prefix' });
  assert.equal(lastBody().model, 'claude-opus-5-6');
  assert.equal(mock.captured.at(-1).headers['anthropic-version'], '2026-10-21');
  assert.deepEqual(lastBody().thinking, { type: 'adaptive' });
  assert.deepEqual(lastBody().output_config, { effort: 'high' });
  await assert.rejects(
    ask('claude-opus-5-6', { thinking: 'disabled' }),
    (error) => error.code === 'INVALID_REQUEST' && /不支持思考模式/.test(error.message),
  );

  // GPT-6：responses + reasoning.effort + 加密推理回放
  await ask('gpt-6-astra', { effort: 'high' });
  assert.deepEqual(lastBody().reasoning, { effort: 'high' });
  assert.deepEqual(lastBody().include, ['reasoning.encrypted_content']);
  assert.equal(lastBody().max_output_tokens, undefined);
  await ask('gpt-6-astra', { effort: 'high', maxTokens: 2048 });
  assert.equal(lastBody().max_output_tokens, 2048);

  // GPT-6.3：effort low–max + 加密推理回放 + 音频输入 + Fast mode
  await ask('gpt-6.3-astra', { effort: 'xhigh' });
  assert.deepEqual(lastBody().reasoning, { effort: 'xhigh' });
  assert.equal(lastBody().include[0], 'reasoning.encrypted_content');
  await ask('gpt-6.3-astra', { effort: 'max', maxTokens: 4096 });
  assert.equal(lastBody().max_output_tokens, 4096);
  assert.equal(lastBody().reasoning_effort, undefined);
  await ask('gpt-6.3-astra', {
    reasoningMode: 'standard',
    serviceTier: 'fast',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'listen' },
        { type: 'audio', fileId: 'file-1' },
      ],
    }],
  });
  assert.deepEqual(lastBody().reasoning, { mode: 'standard' });
  assert.equal(lastBody().service_tier, 'fast');
  assert.deepEqual(lastBody().input[0].content[1], { type: 'input_audio', file_id: 'file-1' });
  await ask('gpt-6.3-astra', { serviceTier: 'ultrafast' });
  assert.equal(lastBody().service_tier, undefined);
  await ask('gpt-6.3-astra', { reasoningMode: 'pro' });
  assert.equal(lastBody().reasoning, undefined);

  // GPT-6.2：推理常开、medium 起步、拒绝采样参数
  await ask('gpt-6.2-astra', { effort: 'medium' });
  assert.deepEqual(lastBody().reasoning, { effort: 'medium' });
  assert.equal(lastBody().include[0], 'reasoning.encrypted_content');
  // 不支持的参数只作建议，原样透传，错误交给上游
  await ask('gpt-6.2-astra', { temperature: 0.2, extra: { top_p: 0.9 } });
  assert.equal(lastBody().temperature, 0.2);
  assert.equal(lastBody().top_p, 0.9);
  await ask('gpt-6.2-astra', { effort: 'none' });
  assert.deepEqual(lastBody().reasoning, { effort: 'none' });

  // GPT-6.2：异步工具（Responses 专属）
  await ask('gpt-6.2-astra', {
    effort: 'medium',
    tools: [{ name: 'slow', parameters: { type: 'object' }, async: true }],
  });
  assert.equal(lastBody().tools[0].async, true);
  await assert.rejects(
    ask('qwen3.8-max', { tools: [{ name: 'slow', parameters: { type: 'object' }, async: true }] }),
    (error) => error.code === 'UNSUPPORTED_FEATURE' && /异步工具/.test(error.message),
  );

  // DeepSeek Anthropic：thinking + output_config.effort + 末尾工具变更
  await ask('deepseek-flash-anthropic', { thinking: 'enabled', effort: 'max' });
  assert.ok(mock.captured.at(-1).path.endsWith('/v1/messages'));
  assert.deepEqual(lastBody().thinking, { type: 'enabled' });
  assert.deepEqual(lastBody().output_config, { effort: 'max' });
  await llm.chat({
    model: 'deepseek-flash-anthropic',
    messages: [
      { role: 'user', content: 'q' },
      { role: 'system', toolChanges: { add: ['clock'] }, outputConfig: { effort: 'low' } },
      { role: 'assistant', content: 'a' },
    ],
    tools: [{ name: 'clock', parameters: { type: 'object' } }],
  });
  assert.deepEqual(lastBody().messages[1], {
    role: 'system',
    content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'clock' } }],
    output_config: { effort: 'low' },
  });
  assert.match(mock.captured.at(-1).headers['anthropic-beta'], /mid-conversation-tool-changes/);

  // Gemini 4：原生 generateContent + systemInstruction + functionDeclarations
  await ask('gemini-4-argon-native', {
    system: 'be terse',
    tools: [{ name: 'clock', parameters: { type: 'object' } }],
    effort: 'high',
  });
  assert.ok(mock.captured.at(-1).path.endsWith('/models/gemini-4-argon:generateContent'));
  assert.equal(mock.captured.at(-1).headers['x-goog-api-key'], 'test-key');
  assert.deepEqual(lastBody().systemInstruction, { parts: [{ text: 'be terse' }] });
  assert.equal(lastBody().contents[0].parts[0].text, 'x');
  assert.equal(lastBody().tools[0].functionDeclarations[0].name, 'clock');
  assert.equal(lastBody().tools[0].functionDeclarations[0].description, '');
  assert.deepEqual(lastBody().generationConfig.thinkingConfig, { thinkingLevel: 'high' });

  // Mistral Large 4：max_completion_tokens
  await ask('mistral-large-4', { maxTokens: 1024 });
  assert.equal(lastBody().max_completion_tokens, 1024);

  // 决策模型：各家 preset 路径、上游名与鉴权
  await decide('decision-model');
  assert.ok(lastPath().endsWith('/v1/qwen-decision/systemone'));
  assert.equal(lastBody().model, 'decision-model');
  assert.equal(mock.captured.at(-1).headers.authorization, 'Bearer test-key');

  await decide('jev-1.16.0');
  assert.ok(lastPath().endsWith('/v1/typesafe/systemone'));
  assert.equal(lastBody().model, 'jev-1.16.0');

  await decide('pplx-decider-v1.3', { mode: 'web_grounding' });
  assert.ok(lastPath().endsWith('/v1/perplexity/decisions'));
  assert.equal(lastBody().mode, 'web_grounding');

  await decide('microsoft-decision-1.1');
  assert.ok(lastPath().endsWith('/v1/azure-decision/providers/microsoft/v1/systemone'));
  assert.equal(mock.captured.at(-1).headers['api-key'], 'test-key');
  assert.equal(mock.captured.at(-1).headers.authorization, undefined);

  await decide('clef-2');
  assert.ok(lastPath().endsWith('/v1/cloudflare/@cf/cloudflare/clef-2'));
  assert.equal(lastBody().model, 'clef-2');

  const openAiDecision = await decide('gpt-6-luna-decisions', {
    promptCacheOptions: { mode: 'implicit', ttl: '30m' },
  });
  assert.ok(lastPath().endsWith('/v1/openai-decisions/decisions'));
  assert.equal(lastBody().model, 'gpt-6-luna');
  assert.equal(lastBody().questions[0].type, 'predicate');
  assert.deepEqual(lastBody().prompt_cache_options, { mode: 'implicit', ttl: '30m' });
  assert.deepEqual(openAiDecision.answers.ok, { type: 'noul', probability: 0.9 });
});
