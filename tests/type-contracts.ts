import type { ChatRequest, DecisionRequest, DecisionResult, LLMConfig, ResponseCreateRequest, ResponsesResponse, StopReason } from '../src/index.ts';

// rawBody is a pre-built protocol payload; messages are optional in that mode.
const rawBodyRequest: ChatRequest = {
  model: 'provider/model',
  rawBody: { model: 'upstream', input: 'hello' },
  headers: { 'user-agent': 'type-contract' },
};
void rawBodyRequest;

// Normal requests include messages; runtime validates their shape before transport.
const normalRequest: ChatRequest = {
  model: 'provider/model',
  messages: [{ role: 'user', content: 'hello' }],
};
void normalRequest;

const kimiCacheRequest: ChatRequest = {
  model: 'kimi-k3.1-pro',
  messages: [{ role: 'user', content: 'hello' }],
  promptCacheOptions: { mode: 'implicit', ttl: '1h' },
};
void kimiCacheRequest;

// Normal requests require messages; rawBody is the separate escape hatch.
// @ts-expect-error normal ChatRequest without messages is invalid
const missingMessages: ChatRequest = { model: 'provider/model' };
void missingMessages;

// Audio parts and OpenAI mode/tier fields are part of the public request shape.
const audioRequest: ChatRequest = {
  model: 'provider/model',
  reasoningMode: 'pro',
  serviceTier: 'fast',
  messages: [{
    role: 'user',
    content: [
      { type: 'audio', fileId: 'file-1' },
      { type: 'audio', data: 'AAAA', mediaType: 'audio/mpeg' },
      { type: 'audio', url: 'https://example.test/audio.mp3', mediaType: 'audio/mpeg' },
      { type: 'audio', data: 'BBBB', mediaType: 'audio/pcm', sampleRate: 16000 },
    ],
  }],
};
void audioRequest;


// Responses background jobs are part of the public API.
const responseRequest: ResponseCreateRequest = {
  model: 'provider/model',
  messages: [{ role: 'user', content: 'work' }],
  persistentReasoning: '24h',
  backgroundOptions: { completionWindow: 'soonest', continuationId: 'task-1' },
  store: false,
};
void responseRequest;

const response: ResponsesResponse = {
  id: 'resp_1',
  provider: 'provider',
  model: 'model',
  status: 'completed',
  outputText: 'done',
  output: [{ type: 'reasoning_deadline', deadline: '2026-12-08T14:00:00Z' }],
  toolCalls: [],
  usage: { inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 },
  history: [],
  historyTruncated: true,
  raw: {},
};
void response;
const pausedStopReason: StopReason = 'pause_turn';
void pausedStopReason;

// Config mapping fields accept null to delete inherited values.
const nullableConfig: LLMConfig = {
  version: 1,
  providers: [{
    id: 'p',
    interfaceType: 'openai-chat-completions',
    compat: { maxTokensField: null, toolImages: 'extract', toolErrorField: true },
    errors: { '418': 'QUOTA_EXHAUSTED' },
    fieldMap: { topP: null },
  }],
  families: [{
    id: 'f',
    provider: 'p',
    capabilities: { modalities: null, tools: null },
    defaults: { temperature: null },
  }],
};
void nullableConfig;

// Decision models use a typed state/question contract shared by System One and OpenAI Decisions.
const decisionRequest: DecisionRequest = {
  model: 'jev-1.16.0',
  state: { ticket: 'Checkout returns 500' },
  questions: {
    urgent: { type: 'noul', instructions: 'Is this urgent?' },
    team: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'Payments', technical: 'Outages' } },
    severity: { type: 'score', instructions: 'Severity?', criteria: ['low', 'high'] },
    mug: { type: 'box', instructions: 'the mug', criteria: { color: 'red' } },
  },
  assets: { photo: { type: 'image', format: 'png', data_base64: 'AAAA' } },
  headers: { 'TypeSafe-Danger-Zone-Images': 'true' },
};
void decisionRequest;

const decisionResult: DecisionResult = {
  model: 'jev-1.16.0',
  provider: 'typesafe',
  answers: {
    urgent: { type: 'noul', probability: 0.9 },
    team: { type: 'choice', choice: 'billing', confidence: 0.8, probabilities: { billing: 0.8, technical: 0.2 } },
    severity: { type: 'score', score: 1.2, probabilities: { 0: 0.1, 1: 0.9 } },
    box: { type: 'box', box: { top: 0, bottom: 1, left: 0, right: 1 } },
    email: { type: 'locate', spans: [{ text: 'a@b.c', start: 0, end: 5, score: 0.9 }] },
    refused: { type: 'refusal', name: null },
  },
  usage: { inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0 },
  searchResults: [],
};
void decisionResult;
