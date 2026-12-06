import { test } from 'node:test';
import assert from 'node:assert/strict';
import { familyForCandidate, modelIdFor } from '../examples/web/public/model-utils.js';

test('web model ids are safe, bounded and collision-free', () => {
  assert.equal(modelIdFor('anthropic/claude-sonnet', []), 'anthropic-claude-sonnet');
  assert.equal(modelIdFor('llama3.2:7b', []), 'llama3.2-7b');
  assert.equal(modelIdFor('x'.repeat(80), []).length, 64);
  assert.equal(modelIdFor('a/b', [{ id: 'a-b' }, { id: 'a-b-2' }]), 'a-b-3');
  assert.equal(modelIdFor('a/b', [{ id: 'other', aliases: ['a-b'] }]), 'a-b-2');
});

test('web family adoption uses the longest provider-compatible match', () => {
  const families = [
    { id: 'short', match: ['MiniMax-M4'], provider: 'p' },
    { id: 'long', match: ['MiniMax-M4-'], provider: 'p' },
    { id: 'other', match: ['MiniMax-M4-'], provider: 'q' },
    { id: 'regex', match: ['^MiniMax'], provider: 'p' },
  ];
  assert.equal(familyForCandidate(families, 'MiniMax-M4-openai', 'p').id, 'long');
  assert.equal(familyForCandidate(families, 'other', 'p'), undefined);
  assert.equal(familyForCandidate(families, 'MiniMax-M4-openai', 'q').id, 'other');
});
