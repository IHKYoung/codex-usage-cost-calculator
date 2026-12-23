'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { summarize, modelOverview, createMonitor, createRoutingMonitor } = require('..');
const { parseRuntimeLine } = require('../lib/routing');
const timestamp = '2026-01-01T16:30:00.000Z';
const homeFixture = t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-routing-test-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  for (const dir of ['log', 'sessions', 'runtime']) fs.mkdirSync(path.join(home, dir));
  return { home, runtimeDir: path.join(home, 'runtime'), timeZone: 'Asia/Shanghai' };
};
const meta = (thread_source, id) => ({ type: 'session_meta', payload: { thread_source, id } });
const request = (model, turn_id, response_id, at = timestamp) => ({
  type: 'token_usage_record', timestamp: at,
  payload: { model, turn_id, response_id, usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } },
});
const desktop = timestamp + ' info [ephemeral-generation] ephemeral_generation_token_usage cachedInputTokens=40 ' +
  'event=ephemeral_generation_token_usage feature=thread_summary inputTokens=100 model=gpt-6-luna ' +
  'outputTokens=5 reasoningOutputTokens=2 serviceTier=null status=success totalTokens=105';
const match = 'server reported model GPT-6.3-Astra (matches requested model)';
const mismatch = 'server reported model gpt-6-luna while requested model was gpt-6.3-astra';
const trace = message => timestamp + ' INFO codex_core::session: ' + message;
const notice = JSON.stringify({ timestamp, method: 'model/rerouted', params: {
  threadId: 'private-thread', turnId: 'private-turn', fromModel: 'gpt-6.3-astra', toModel: 'gpt-6-luna',
  reason: 'private-reason',
} });

test('classify requests without mixing threads, context disagreement or server evidence', () => {
  const events = [meta('user', 'a'), { type: 'turn_context', payload: { model: 'a', turn_id: 't' } },
    request('b', 't', '1'), request('c', 't', '2'), request('c', 't', '2')];
  const r = summarize([events, [meta('subagent', 'b'), request('s', 'u', '3')],
    [meta('guardian_review', 'c'), request('r', 'v', '4')], [request('x', 'w', '5')]]);
  const v = modelOverview(r.daily);
  assert.equal(v.changes, 1);
  assert.equal(v.recentChanges[0].sameTurn, true);
  assert.equal(r.totals.conflicts, 2);
  assert.equal(v.groups.reduce((n, g) => n + g.totalTokens, 0), r.totals.totalTokens);
  assert.deepEqual(v.groups.map(g => g.origin), ['user', 'user', 'subagent', 'guardian_review', 'unknown']);
  assert.equal(v.mismatch + v.matched + v.rerouted, 0);
});

test('a cross-day switch is dated by its later request, missing request models break the chain', () => {
  const log = [meta('user', 'a'), request('old', 'one', '1', '2025-12-19T00:00:00Z'),
    request('new', 'two', '2'), request(undefined, 'two', '3'), request('other', 'two', '4')];
  const day = summarize([log], { since: '2026-01-02', timeZone: 'Asia/Shanghai' }).daily[0];
  assert.equal(day.activity.changes, 1);
  assert.equal(day.activity.recentChanges[0].sameTurn, false);
  assert.equal(day.activity.recentChanges[0].previousAt, '2025-12-19T00:00:00.000Z');
  assert.equal(day.activity.groups.find(g => g.model === 'unknown').directRequests, 0);
});

test('only explicit Codex traces or typed notifications yield server evidence', () => {
  assert.equal(parseRuntimeLine(trace(match)).kind, 'matched');
  assert.equal(parseRuntimeLine(trace(mismatch)).kind, 'mismatch');
  assert.equal(parseRuntimeLine(notice).kind, 'rerouted');
  assert.equal(parseRuntimeLine(timestamp + ' TRACE codex_app_server::outgoing_message: app-server event: model/rerouted targeted_connections=1').from, null);
  for (const line of [
    trace('sampling model=gpt-6-luna'), trace(mismatch + ' said the user'), 'server reported model',
    timestamp + ' INFO another_module: ' + mismatch, timestamp + ' info [chat] ' + desktop,
    JSON.stringify({ type: 'response_item', timestamp, payload: { text: notice } }),
    JSON.stringify({ timestamp, method: 'model/safetyBuffering/updated', params: {} }),
  ]) assert.equal(parseRuntimeLine(line), null);
});

test('background successes, errors and missing amounts stay separate from session tokens', t => {
  const options = homeFixture(t);
  fs.writeFileSync(path.join(options.home, 'sessions', 's.jsonl'), [meta('user', 'a'),
    request('gpt-6.3-astra', 'private-turn', 'secret-response')].map(x => JSON.stringify(x)).join('\n') + '\n');
  const lines = [desktop, desktop.replace('status=success', 'status=error'),
    desktop.replace('thread_summary', 'thread_description').replace('totalTokens=105', 'totalTokens=190'),
    notice, trace(match), trace(mismatch), 'not a trace'];
  fs.writeFileSync(path.join(options.runtimeDir, 'example.log'), lines.join('\n') + '\n');
  const m = createMonitor({ ...options, monitor: true });
  const r = m.read({ since: '2026-01-02' });
  const v = modelOverview(r.daily, r.routing.daily);
  assert.equal(r.totals.totalTokens, 105);
  assert.deepEqual([v.matched, v.mismatch, v.rerouted], [1, 1, 1]);
  assert.equal(v.backgroundCalls, 2);
  assert.equal(v.background[0].totalTokens, 105);
  assert.equal(v.background[0].errors, 1);
  assert.equal(v.background[0].costUSD, (60 * 0.1 + 40 * 0.01 + 5 * 0.5) / 1e6);
  assert.equal(v.background[1].costUSD, null);
  assert.equal(v.background[1].missingUsage, 1);
  assert.equal(m.read({ until: '2026-01-01' }).routing.daily.length, 0);
  assert.doesNotMatch(JSON.stringify(r), /private-|secret-response|example\.log|feedback_log_body/);
  assert.equal(createMonitor({ ...options, monitor: true, project: '.' }).read().routing.excluded, 'project');
});

test('partially appended lines, duplicate rollover and restored history count once', t => {
  const o = homeFixture(t);
  const file = path.join(o.runtimeDir, 'trace.jsonl');
  fs.writeFileSync(file, notice.slice(0, -2));
  const m = createRoutingMonitor(o);
  assert.equal(m.read().observations, 0);
  fs.appendFileSync(file, notice.slice(-2) + '\n');
  assert.equal(m.read().daily[0].rerouted, 1);
  assert.equal(m.read().bytesRead, 0);
  fs.renameSync(file, file + '.log');
  fs.writeFileSync(file, desktop + '\n');
  assert.equal(m.read().observations, 2);
  const history = m.snapshot();
  assert.doesNotMatch(JSON.stringify(history), /private-|threadId|turnId|private-reason/);
  fs.unlinkSync(file + '.log');
  const restored = createRoutingMonitor({ ...o, history }).read();
  assert.equal(restored.daily[0].rerouted, 1);
  assert.equal(restored.observations, 2);
});

test('read retained SQLite messages incrementally and ignore untrusted targets', t => {
  let DatabaseSync;
  try { ({ DatabaseSync } = require('node:sqlite')); } catch { return t.skip('Node SQLite unavailable'); }
  const o = homeFixture(t);
  const db = new DatabaseSync(path.join(o.home, 'logs_2.sqlite'));
  t.after(() => db.close());
  db.exec('CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, ts_nanos INTEGER, level TEXT, target TEXT, feedback_log_body TEXT)');
  const put = db.prepare('INSERT INTO logs (ts,ts_nanos,level,target,feedback_log_body) VALUES(?,0,?,?,?)');
  const start = Date.parse(timestamp) / 1000;
  put.run(start, 'INFO', 'codex_core::session', 'turn{model=other}: ' + match);
  put.run(start, 'WARN', 'another_module', mismatch);
  const monitor = createRoutingMonitor(o);
  assert.equal(monitor.read().observations, 1);
  put.run(start + 1, 'WARN', 'codex_core::session', mismatch);
  put.run(start + 2, 'TRACE', 'codex_app_server::outgoing_message', 'app-server event: model/rerouted targeted_connections=1');
  const r = monitor.read();
  assert.equal(r.sources.database, 'ok');
  assert.equal(r.daily[0].matched, 1);
  assert.equal(r.daily[0].mismatch, 1);
  assert.equal(r.daily[0].rerouted, 1);
  assert.equal(r.daily[0].recent[0].from, null);
  assert.equal(r.daily[0].recent[1].from, 'gpt-6.3-astra');
  assert.equal(r.daily[0].recent[1].to, 'gpt-6-luna');
  assert.equal(monitor.read().observations, 3);
  assert.equal(db.prepare('SELECT count(*) n FROM logs').get().n, 4);
});

test('a missing or unreadable log source never becomes a successful verification', t => {
  const o = homeFixture(t);
  fs.writeFileSync(path.join(o.home, 'logs_2.sqlite'), 'unavailable');
  const r = createRoutingMonitor(o).read();
  assert.equal(r.sources.database, 'unavailable');
  assert.deepEqual(r.daily, []);
  const cli = (...args) => execFileSync(process.execPath, [path.join(__dirname, '..', 'cli.js'),
    '--home', o.home, '--monitor', ...args], { encoding: 'utf8' });
  assert.match(cli(), /Verification unavailable/);
  fs.writeFileSync(path.join(o.runtimeDir, 'sample.log'), trace(mismatch) + '\n');
  assert.match(cli('--runtime-dir', o.runtimeDir), /mismatch · gpt-6.3-astra → gpt-6-luna/);
});
