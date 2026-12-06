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
