'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { readUsageLog, createMonitor, readUsage, summarize } = require('..');
const demo = require('../example/demo');

const timestamp = '2026-01-02T23:59:59.000Z';
const event = (type, payload, ordinal) => ({ type, payload, ordinal, timestamp });
const context = (model, turn_id = 't', cwd) => event('turn_context', { model, turn_id, cwd });
const usage = (input = 100) => ({
  input_tokens: input, cached_input_tokens: 25, cache_write_input_tokens: 10,
  output_tokens: 10, reasoning_output_tokens: 4, total_tokens: input + 10,
});
const response = (response_id, model, input = 100, turn_id = 't') =>
  event('token_usage_record', { turn_id, response_id, model, usage: usage(input) });
const snapshot = (last, total = last) =>
  event('event_msg', { type: 'token_count', info: { last_token_usage: last, total_token_usage: total } });
const run = (...entries) => summarize([entries], { timeZone: 'UTC' });
const lines = entries => entries.map(e => JSON.stringify(e)).join('\n') + '\n';

test('a per-request model wins over a different turn model; paired snapshots are counted once', () => {
  const r = run(context('a'), response('r1', 'b'), snapshot(usage()), snapshot(usage()),
    response('r2', 'a', 130), snapshot(usage(130), usage(240)));
  assert.equal(r.totals.totalTokens, 250);
  assert.equal(r.models.b.totalTokens, 110);
  assert.equal(r.models.a.totalTokens, 140);
  assert.equal(r.daily[0].models.b.contextDifferences.a, 110);
  assert.equal(r.totals.conflicts, 1);
  assert.equal(r.diagnostics.pairedSnapshots, 2);
  assert.equal(r.diagnostics.repeatedSnapshots, 1);
});

test('input includes cache reads and writes; output already includes reasoning', () => {
  const { totals: t } = run(response('r', 'a'));
  assert.deepEqual([t.inputTokens, t.cacheReadTokens, t.cacheCreationTokens, t.outputTokens,
    t.reasoningOutputTokens, t.totalTokens], [65, 25, 10, 10, 4, 110]);
});

test('compaction and a request without a snapshot count once, even with copied archives', () => {
  const r = summarize([demo, demo]);
  assert.equal(r.totals.totalTokens, 1_000_000);
  assert.equal(r.totals.compactionTokens, 250_000);
  assert.equal(r.models['gpt-6.3-astra'].modelSources.turn, 250_000);
  assert.equal(r.models['gpt-6.2-sol'].modelSources.request, 500_000);
  assert.equal(r.diagnostics.duplicates, 4);
});

test('only use the matching turn, then settings, then unknown', () => {
  const r = run(context('a'), response('1', undefined, 100, 'other'),
    event('event_msg', { type: 'thread_settings_applied', thread_settings: { model: 'b' } }),
    response('2', undefined, 100, 'other'), context('c', 'next'), response('3'));
  assert.equal(r.models.unknown.modelSources.unknown, 110);
  assert.equal(r.models.a.modelSources.turn, 110);
  assert.equal(r.models.b.modelSources.settings, 110);
  assert.equal(r.totals.requests, 3);
});

test('skip copied parent events; use the inherited cumulative baseline for the child delta', () => {
  const parent = { ...snapshot(usage()), ordinal: 2 };
  const child = { ...snapshot(null, usage(150)), ordinal: 3 };
  for (const field of ['forked_from_ordinal_exclusive', 'subagent_history_start_ordinal']) {
    const r = run(event('session_meta', { id: 'child', [field]: 3 }), parent, child);
    assert.equal(r.totals.totalTokens, 50);
    assert.equal(r.diagnostics.inherited, 1);
  }
});

test('a token_count-only stream handles unchanged totals and resets', () => {
  const totals = run(snapshot(null, usage(100)), snapshot(null, usage(130)),
    snapshot(null, usage(130)), snapshot(null, usage(60))).totals;
  assert.equal(totals.totalTokens, 210);
});

test('respect the local day, match directory boundaries, never return a workspace path', () => {
  const dir = path.resolve('demo-project');
  const log = [context('a', 't', path.join(dir, 'sub')), response('r1', 'a'),
    context('b', 't2', dir + '-other'), response('r2', 'b', 100, 't2')];
  const r = summarize([log], { project: dir, timeZone: 'Asia/Shanghai', since: '2026-01-03', until: '2026-01-03' });
  assert.equal(r.totals.totalTokens, 110);
  assert.deepEqual(Object.keys(r.models), ['a']);
  assert.equal(JSON.stringify(r).includes('demo-project'), false);
  assert.equal(summarize([log], { timeZone: 'UTC', since: '2026-01-03' }).daily.length, 0);
  assert.throws(() => summarize([], { since: '2026-02-30' }), /valid/);
});

test('missing prices cannot turn an incomplete aggregate into zero', () => {
  const r = summarize([demo], { price: ({ model }) => model === 'gpt-6.3-astra' ? 1 : null });
  assert.equal(r.totals.costUSD, null);
  assert.equal(r.models['gpt-6.3-astra'].costUSD, 2);
  assert.equal(r.models['gpt-6.2-sol'].costUSD, null);
  assert.equal(r.daily[0].costUSD, null);
});

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-usage-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, 'sessions'));
  fs.mkdirSync(path.join(home, 'archived_sessions'));
  return { home, file: path.join(home, 'sessions', 'example.jsonl') };
}

test('watch mode resumes at the last newline, reads only appends and handles rotation', t => {
  const { home, file } = fixture(t);
  const monitor = createMonitor({ home });
  const json = lines([response('r1', 'a')]);
  fs.writeFileSync(file, json.slice(0, -3));
  assert.equal(monitor.read().totals.totalTokens, 0);
  fs.appendFileSync(file, json.slice(-3));
  assert.equal(monitor.read().totals.totalTokens, 110);
  assert.equal(monitor.read().scan.bytesRead, 0);
  const more = lines([response('r2', 'a')]);
  fs.appendFileSync(file, more);
  const result = monitor.read();
  assert.equal(result.scan.bytesRead, Buffer.byteLength(more));
  assert.equal(result.totals.totalTokens, 220);
  fs.renameSync(file, path.join(home, 'archived_sessions', 'example.jsonl'));
  fs.writeFileSync(file, more);
  assert.equal(monitor.read().totals.totalTokens, 220);
  fs.writeFileSync(file, lines([response('new', 'b', 55)]));
  assert.equal(monitor.read().totals.totalTokens, 285);
});

test('only read session directories; ignore large message bodies and drop private fields', t => {
  const { home, file } = fixture(t);
  const project = path.resolve('sample');
  const eventList = [{ type: 'response_item', payload: { text: 'private'.repeat(180000) } },
    { ...context('a', 't', project), private: 'omit-me' }, response('r1', 'a')];
  fs.writeFileSync(file, lines(eventList));
  fs.writeFileSync(path.join(home, 'unrelated.jsonl'), 'private\n');
  const log = readUsageLog(file);
  assert.equal(log.events.length, 2);
  assert.doesNotMatch(JSON.stringify(log), /private|omit-me|cwd/);
  assert.equal(readUsage({ home, project }).totals.totalTokens, 110);
  fs.writeFileSync(file, 'private\n');
  assert.throws(() => readUsageLog(file), { message: 'Invalid JSONL at byte 0.' });
});

test('CLI demo produces machine-readable data without local sessions or identifiers', () => {
  const data = execFileSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), '--demo', '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(data).totals.totalTokens, 1_000_000);
  assert.doesNotMatch(data, /response_id|thread_id|turn_id|cwd|turn-demo/);
});

test('an explicitly linked snapshot before a response cannot steal the model', () => {
  const first = snapshot(usage());
  first.payload.response_id = 'one';
  const report = run(context('a'), first, response('one', 'b'));
  assert.equal(report.totals.totalTokens, 110);
  assert.equal(report.models.b.contextDifferences.a, 110);
});

test('a snapshot with omitted optional fields also pairs with a compaction record', () => {
  const snapshotUsage = { input_tokens: 100, output_tokens: 10 };
  const report = run(response('c', 'a'), event('compacted', { compaction_response_id: 'c' }),
    snapshot(snapshotUsage));
  assert.equal(report.totals.compactionTokens, 110);
  assert.equal(report.totals.requests, 1);
});
