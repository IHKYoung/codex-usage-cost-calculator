'use strict';

const { modelName, validateDate } = require('./usage');
const { estimateApiCost } = require('./pricing');

const model = name => modelName(name)?.toLowerCase();
const route = (from, to, reason) => ({
  kind: 'rerouted', from: model(from) || null, to: model(to) || null,
  ...(['high_risk_cyber_activity', 'highRiskCyberActivity'].includes(reason)
    ? { reason: 'high_risk_cyber_activity' } : {}),
});
const taskNames = ['thread_summary', 'thread_title', 'thread_description'];

// These are Codex's own log messages. Do not interpret a span's model= field,
// tool output, a UI model selection or a different turn model as a server report.
function traceMessage(target, message) {
  if (target === 'codex_app_server::outgoing_message') {
    if (/(?:^|:\s*)app-server event: model\/rerouted(?: targeted_connections=\d+)?\s*$/.test(message)) {
      return route();
    }
    return null;
  }
  if (target !== 'codex_core::session' && target !== 'codex_core::session::turn') return null;
  const match = message.match(/(?:^|:\s*)server reported model (\S+) (?:\(matches requested model\)|while requested model was (\S+))\s*$/);
  if (!match) return null;
  const to = model(match[1]);
  const from = model(match[2] || match[1]);
  return from && to ? { kind: from === to ? 'matched' : 'mismatch', from, to } : null;
}

function background(body) {
  const fields = Object.fromEntries([...body.matchAll(/(?:^|\s)([A-Za-z]+)=([^\s]+)/g)].map(m => [m[1], m[2]]));
  if (fields.event !== 'ephemeral_generation_token_usage' || !fields.feature) return null;
  const task = taskNames.includes(fields.feature) ? fields.feature : 'other';
  const name = model(fields.model) || 'unknown';
  if (fields.status !== 'success') return fields.status === 'error' ? { kind: 'error', task, model: name } : null;
  const event = { kind: 'background', task, model: name };
  const input = Number(fields.inputTokens);
  const read = Number(fields.cachedInputTokens ?? 0);
  const write = Number(fields.cacheWriteInputTokens ?? 0);
  const output = Number(fields.outputTokens);
  const total = Number(fields.totalTokens ?? input + output);
  if ([input, read, write, output, total].every(n => Number.isSafeInteger(n) && n >= 0)
      && read + write <= input && total === input + output) {
    event.usage = { inputTokens: input - read - write, cacheReadTokens: read,
      cacheCreationTokens: write, outputTokens: output, totalTokens: total };
  }
  return event;
}

function timed(event, timestamp) {
  const time = typeof timestamp === 'string' && Date.parse(timestamp);
  return event && Number.isFinite(time) ? { ...event, timestamp: new Date(time).toISOString() } : null;
}

function parseRuntimeLine(line) {
  if (line.startsWith('{')) {
    let r;
    try { r = JSON.parse(line); } catch { return null; }
    if (r?.method === 'model/rerouted' && r.params && typeof r.params === 'object') {
      return timed(route(r.params.fromModel, r.params.toModel, r.params.reason), r.timestamp);
    }
    if (r?.type === 'event_msg' && r.payload?.type === 'model_reroute') {
      return timed(route(r.payload.from_model, r.payload.to_model, r.payload.reason), r.timestamp);
    }
    return null;
  }
  const prefix = line.match(/^(\d{4}-\d\d-\d\dT\S+)\s+(?:INFO|WARN|TRACE|DEBUG)\s+(.+)$/i);
  if (!prefix) return null;
  const [, timestamp, body] = prefix;
  if (body.startsWith('[ephemeral-generation] ephemeral_generation_token_usage ')) {
    return timed(background(body), timestamp);
  }
  const trace = body.match(/^(?:\S+\{[^\n]*\}:\s*)?(codex_core::session(?:::turn)?|codex_app_server::outgoing_message):\s+(.+)$/);
  return trace ? timed(traceMessage(trace[1], trace[2]), timestamp) : null;
}

function summarizeRouting(events, { since, until, timeZone } = {}) {
  validateDate(since);
  validateDate(until);
  if (since && until && since > until) throw new Error('Start date must be on or before end date.');
  const dates = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const days = new Map();
  for (const row of events) {
    const date = dates.format(Date.parse(row.timestamp));
    if ((since && date < since) || (until && date > until)) continue;
    if (!days.has(date)) days.set(date, { date, matched: 0, mismatch: 0, rerouted: 0,
      background: [], signals: [], recent: [] });
    const bucket = days.get(date);
    if (row.kind === 'background' || row.kind === 'error') {
      let group = bucket.background.find(g => g.task === row.task && g.model === row.model);
      if (!group) {
        group = { task: row.task, model: row.model, calls: 0, errors: 0, totalTokens: 0,
          missingUsage: 0, costUSD: 0 };
        bucket.background.push(group);
      }
      if (row.kind === 'error') { group.errors++; continue; }
      group.calls++;
      group.totalTokens += row.usage?.totalTokens ?? 0;
      if (!row.usage) group.missingUsage++;
      const cost = row.usage ? estimateApiCost(row) : null;
      group.costUSD = cost == null || group.costUSD == null ? null : group.costUSD + cost;
    } else {
      bucket[row.kind]++;
      const { kind, from, to, timestamp, reason } = row;
      let signal = bucket.signals.find(s => s.kind === kind && s.from === from && s.to === to);
      if (!signal) {
        signal = { kind, from, to, count: 0, last: timestamp };
        bucket.signals.push(signal);
      }
      signal.count++;
      if (timestamp > signal.last) signal.last = timestamp;
      if (kind !== 'matched') {
        bucket.recent.push({ kind, from, to, timestamp, ...(reason ? { reason } : {}) });
        bucket.recent.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
        if (bucket.recent.length > 20) bucket.recent.pop();
      }
    }
  }
  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
}

module.exports = { traceMessage, parseRuntimeLine, summarizeRouting };
