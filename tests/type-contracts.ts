import type { ChatRequest } from '../src/index.ts';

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
