'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { zstdCompressSync } = require('node:zlib');
const { summarize, readUsageArchive, createMonitor, modelOverview } = require('..');
const { compact } = require('../lib/log');
const { parseRuntimeLine } = require('../lib/routing');

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-trace-'));
  fs.mkdirSync(path.join(home, 'sessions'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

const event = (s, type, payload) => ({ timestamp: new Date(Date.UTC(2026, 0, 1, 23, 59, s)).toISOString(), type, payload });
const msg = (s, type, data = {}) => event(s, 'event_msg', { type, ...data });
const meta = event(0, 'session_meta', { id: 'secret-id', thread_source: 'user' });
const setting = (s, model, reasoning_effort = 'max') =>
  msg(s, 'thread_settings_applied', { thread_settings: { model, reasoning_effort, cwd: 'secret-dir' } });
const context = (s, model, turn_id = 'secret-' + s) =>
  event(s, 'turn_context', { turn_id, model, effort: 'max', cwd: '/secret-dir' });
const usage = { input_tokens: 30, cached_input_tokens: 10, output_tokens: 5 };
const record = (s, model) => event(s, 'token_usage_record', { response_id: 'secret-' + s, usage, model });
const quota = (s, used_percent, limit_id = 'codex') => msg(s, 'token_count', { rate_limits: {
  limit_id, primary: { used_percent, window_minutes: 300 }, credits: { balance: 'secret' }, plan_type: 'secret',
} });
const opts = { trace: 'samples', timeZone: 'UTC' };
const jsonl = data => data.map(v => JSON.stringify(v)).join('\n') + '\n';

test('distinguish inferred entry, continuation, direct changes and quota evidence without assigning a cause', () => {
  const events = [meta, context(1, 'a'), record(2, 'a'), quota(3, 12), quota(4, 100, 'secret-limit'),
    setting(5, 'b'), setting(6, 'luna', 'medium'), setting(7, 'luna'), context(8, 'luna'),
    record(10), quota(11, 13), record(12), record(13, 'luna'), record(14, 'c'), setting(15, 'unused')];
  const result = summarize([events.map(e => compact(e))], opts);
  const [first, second, next, end] = result.trace;
  assert.equal(first.change, 'first');
  assert.equal(second.change, 'inferred');
  assert.equal(second.previous.sameTurn, false);
  assert.equal(second.source, 'turn');
  assert.equal(second.applied.model, 'luna');
  assert.equal(second.effort, 'max');
  assert.deepEqual(second.settings.map(v => v.effort), ['max', 'medium', 'max']);
  assert.equal(second.quotaBefore.primary.used_percent, 12);
  assert.equal(second.quotaAfter.primary.used_percent, 13);
  assert.equal(second.samples.length, 2);
  assert.equal(second.totalTokens, 70);
  assert.equal(next.change, 'continued');
  assert.equal(end.change, 'direct');
  assert.equal(end.previous.sameTurn, true);
  assert.equal(end.contextModel, 'luna');
  assert.equal(result.totals.requests, 5);
  assert.equal(modelOverview(result.daily).inferredChanges, 1);
  assert.equal(modelOverview(result.daily).changes, 1);
  assert.doesNotMatch(JSON.stringify(result), /secret|unused|credits|balance|plan_type/);
});

test('date boundary preserves previous usage, project boundaries and unknown rows break inference', () => {
  const log = [meta, context(1, 'a'), record(2, 'a'), setting(3, 'luna'), context(60, 'luna'),
    record(62), msg(64, 'task_started'), record(65, 'x')];
  const r = summarize([log], { ...opts, since: '2026-01-02' });
  assert.equal(r.trace[0].change, 'inferred');
  assert.equal(r.trace[0].previous.model, 'a');
  assert.equal(r.trace[0].previous.timestamp, record(2).timestamp);
  log[1].payload.cwd = '/excluded';
  const scoped = summarize([log], { ...opts, project: '/secret-dir' });
  assert.equal(scoped.trace[0].change, 'first');
  assert.equal(scoped.trace[0].applied, null);
  assert.deepEqual(scoped.trace[0].settings, []);
  const gap = summarize([[meta, record(2, 'a'), record(3), record(4, 'b')]], opts);
  assert.equal(gap.trace.at(-1).change, 'unknown');
  assert.equal(modelOverview(gap.daily).inferredChanges, 0);
});

test('keep a usage limit error as dated evidence, never infer a quota hit from a percentage', () => {
  const r = summarize([[meta, context(1, 'a'), record(2), quota(3, 99),
    msg(4, 'error', { codex_error_info: 'usage_limit_exceeded', message: 'secret' }),
    setting(5, 'luna'), context(6, 'luna'), record(7), context(8, 'luna'), record(9)]], opts);
  assert.equal(r.trace[1].limitError, msg(4).timestamp);
  assert.equal(r.trace[2].limitError, null);
  assert.equal(r.trace[2].quotaBefore.primary.used_percent, 99);
  assert.doesNotMatch(JSON.stringify(r), /secret/);
});

test('skip only the size-only zero cumulative snapshot following a linked compaction', () => {
  const size = msg(4, 'token_count', { info: { total_token_usage: { total_tokens: 0 },
    last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 17 } } });
  const r = summarize([[meta, setting(1, 'luna'), record(2),
    event(3, 'compacted', { compaction_response_id: 'secret-2' }), size]], opts);
  assert.equal(r.totals.totalTokens, 35);
  assert.equal(r.trace[0].compactions, 1);
  assert.equal(r.trace[0].source, 'settings');
  assert.equal(r.diagnostics.contextSnapshots, 1);
  assert.equal(summarize([[meta, size]], opts).totals.totalTokens, 17);
});

test('stream compressed archives once, prefer plain files, skip response bodies and reject truncation',
  { skip: !zstdCompressSync }, async t => {
    const home = fixture(t);
    const plain = path.join(home, 'sessions', 'a.jsonl');
    const zipped = plain + '.zst';
    const data = jsonl([meta, context(1, 'a'), event(2, 'response_item', { text: 'secret'.repeat(200000) }),
      record(3, 'a'), setting(4, 'luna'), context(5, 'luna'), record(6)]);
    fs.writeFileSync(zipped, zstdCompressSync(data));
    const monitor = createMonitor({ home, monitor: true });
    const r = await monitor.readWithArchives();
    assert.equal(r.totals.totalTokens, 70);
    assert.equal(r.trace[1].change, 'inferred');
    assert.doesNotMatch(JSON.stringify(r), /secret|\.zst/);
    assert.equal((await monitor.readWithArchives()).scan.bytesRead, 0);
    fs.writeFileSync(plain, jsonl([meta, record(3, 'a')]));
    assert.equal((await monitor.readWithArchives()).totals.totalTokens, 35);
    fs.writeFileSync(zipped, zstdCompressSync(data.trim()));
    await assert.rejects(readUsageArchive(zipped), /Incomplete/);
  });

test('only typed reroute events retain a recognized reason, scoped by date and project', t => {
  const home = fixture(t);
  const notice = msg(5, 'model_reroute', { from_model: 'a', to_model: 'b', reason: 'high_risk_cyber_activity' });
  const spoof = event(6, 'response_item', { output: JSON.stringify(notice) });
  fs.writeFileSync(path.join(home, 'sessions', 'a.jsonl'), jsonl([meta, notice, spoof, notice]));
  const m = createMonitor({ home, monitor: true, timeZone: 'UTC' });
  const r = m.read();
  assert.equal(r.routing.trace.length, 1);
  assert.equal(r.routing.trace[0].reason, 'high_risk_cyber_activity');
  assert.equal(m.read({ since: '2026-01-02' }).routing.trace.length, 0);
  assert.deepEqual(summarize([[notice]], { ...opts, project: '/demo' }).notices, []);
  notice.payload.reason = 'secret';
  assert.doesNotMatch(JSON.stringify(parseRuntimeLine(JSON.stringify(notice))), /secret/);
});
