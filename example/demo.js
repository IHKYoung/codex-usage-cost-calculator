'use strict';

// Synthetic example. No access to a Codex installation is required.
const sample = (id, model, input, cached, output) => ({
  type: 'token_usage_record',
  payload: { turn_id: 'turn-demo', response_id: id, model, usage: {
    input_tokens: input, cached_input_tokens: cached, output_tokens: output,
    total_tokens: input + output,
  } },
});

module.exports = [
  { type: 'session_meta', payload: { id: 'demo' } },
  { type: 'turn_context', payload: { turn_id: 'turn-demo', model: 'model-a' } },
  sample('r1', 'model-a', 100, 35, 10),
  sample('r2', 'model-b', 180, 60, 20),
  sample('r3', undefined, 75, 10, 5),
  { type: 'compacted', payload: { compaction_response_id: 'r3' } },
].map((event, ordinal) => ({ ...event, timestamp: '2026-01-02T08:00:0' + ordinal + 'Z', ordinal }));
