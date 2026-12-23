'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { estimateApiCost, priceForModel, summarize } = require('..');
const demo = require('../example/demo');
const quote = (model, usage, timestamp) => estimateApiCost({ model, usage, timestamp });
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' != ' + expected);

test('demo prices one million tokens by request and separates the two models', () => {
  const report = summarize([demo, demo]);
  assert.equal(report.totals.costUSD, 2);
  assert.equal(report.models['gpt-6.3-astra'].costUSD, 1.6);
  assert.equal(report.models['gpt-6.2-sol'].costUSD, 0.4);
  assert.equal(report.daily[0].costUSD, 2);
  assert.equal(report.totals.unpricedTokens, 0);
  assert.equal(report.pricing.tier, 'standard');
  assert.equal(report.pricing.currency, 'USD');
});

test('short and long context use total input including cache, never monthly sums', () => {
  const usage = { inputTokens: 20000, cacheReadTokens: 250000, cacheCreationTokens: 2000,
    outputTokens: 10000, reasoningOutputTokens: 1000 };
  close(quote('gpt-6.3-astra', usage), 0.16 + 0.1 + 0.02 + 0.4);
  close(quote('gpt-6.3-astra', { ...usage, inputTokens: 20001 }), 0.320016 + 0.2 + 0.04 + 0.6);
  close(quote('gpt-5.3-codex', { inputTokens: 300000 }), 0.525);
});

test('unpriced requests keep their exact token counts and only a known subtotal', () => {
  const copy = structuredClone(demo);
  copy[2].payload.model = 'future-model';
  const r = summarize([copy]);
  for (const bucket of [r.totals, r.daily[0]]) {
    assert.equal(bucket.costUSD, null);
    close(bucket.pricedCostUSD, 1.2);
    assert.equal(bucket.unpricedTokens, 250000);
    assert.equal(bucket.unpricedRequests, 1);
  }
  assert.equal(r.models['future-model'].pricedCostUSD, null);
  assert.equal(quote('gpt-5.4', { cacheCreationTokens: 20 }), null);
  assert.equal(quote('gpt-5.4', { totalTokens: 10 }), null);
  assert.equal(quote('gpt-5.4-preview', { inputTokens: 10 }), null);
  assert.equal(priceForModel('openai/gpt-6.2-astra-2026-11-10').input, 8);
});

test('auto-review is priced with a dated reference and keeps its own model identity', () => {
  const model = 'codex-auto-review';
  const usage = { inputTokens: 100000, cacheReadTokens: 50000, cacheCreationTokens: 1000, outputTokens: 3000 };
  assert.equal(quote(model, usage, '2026-07-29T23:59:59Z'), null);
  close(quote(model, usage, '2026-07-30T00:00:00Z'), 0.02 + 0.001 + 0.00025 + 0.0036);
  const event = structuredClone(demo[2]);
  event.payload.model = model;
  const report = summarize([[event]]);
  assert.deepEqual(Object.keys(report.models), [model]);
  assert.equal(report.models[model].priceReference, 'gpt-5.6-luna');
  close(report.totals.costUSD, 0.024);
});

test('an explicit pricing callback or opt-out takes precedence', () => {
  const r = summarize([demo], { price: ({ timestamp }) => timestamp ? 0.25 : null });
  assert.equal(r.totals.costUSD, 1);
  assert.equal(r.pricing, undefined);
  assert.equal(summarize([demo], { price: null }).totals.costUSD, undefined);
  assert.equal(summarize([]).totals.costUSD, 0);
});

test('human and JSON CLI reports agree on the API cost', () => {
  const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), ...args],
    { encoding: 'utf8' });
  assert.match(cli('--demo'), /API equivalent: \$2\.00/);
  assert.equal(JSON.parse(cli('--demo', '--json')).totals.costUSD, 2);
});
