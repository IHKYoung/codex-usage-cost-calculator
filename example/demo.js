'use strict';

// Four synthetic requests. Each has 40k fresh input, 200k cached input and 10k output.
const context = (turn_id, model) => ({ type: 'turn_context', payload: { turn_id, model } });
const sample = (turn_id, response_id, model) => ({
  type: 'token_usage_record',
  payload: { turn_id, response_id, model, usage: {
    input_tokens: 240_000, cached_input_tokens: 200_000, output_tokens: 10_000,
    reasoning_output_tokens: 2_000, total_tokens: 250_000,
  } },
});

module.exports = [
  { type: 'session_meta', payload: { id: 'demo', thread_source: 'user' } },
  context('first', 'gpt-6.3-astra'),
  sample('first', 'r1', 'gpt-6.3-astra'),
  sample('first', 'r2', 'gpt-6.2-sol'),
  sample('first', 'r3'),
  { type: 'compacted', payload: { compaction_response_id: 'r3' } },
  context('second', 'gpt-6.2-sol'),
  sample('second', 'r4', 'gpt-6.2-sol'),
].map((event, ordinal) => ({ ...event, timestamp: '2026-12-01T08:00:0' + ordinal + 'Z', ordinal }));
