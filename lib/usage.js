'use strict';

const path = require('node:path');
const { fields } = require('./log');
const { createTimeline } = require('./timeline');
const { PRICES_AS_OF, estimateApiCost, priceForModel } = require('./pricing');

const n = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const modelName = name => typeof name === 'string' && /^[\w][\w./:+@-]{0,159}$/.test(name)
  && !['__proto__', 'prototype', 'constructor'].includes(name) ? name : '';

function tokens(raw) {
  const input = n(raw.input_tokens);
  const read = Math.min(input, n(raw.cached_input_tokens));
  const write = Math.min(input - read, n(raw.cache_write_input_tokens));
  const output = n(raw.output_tokens);
  return {
    inputTokens: input - read - write, cacheReadTokens: read, cacheCreationTokens: write,
    outputTokens: output, reasoningOutputTokens: Math.min(output, n(raw.reasoning_output_tokens)),
    totalTokens: input + output || n(raw.total_tokens),
  };
}

function sameUsage(a, b) {
  return fields.every(k => n(a[k]) === n(b[k]));
}

function matchesSnapshot(record, snapshot) {
  const a = tokens(record);
  const b = tokens(snapshot);
  return a.totalTokens === b.totalTokens && fields.filter(key => key !== 'total_tokens')
    .every(key => record[key] == null || snapshot[key] == null || record[key] === snapshot[key]);
}

function delta(current, previous) {
  if (!previous) return current;
  if (current.total_tokens < previous.total_tokens) return current;
  return Object.fromEntries(fields.map(key => [key, Math.max(0, n(current[key]) - n(previous[key]))]));
}

// Build one accounting row per sampling request. Match the parallel token_count
// inside the same stream before applying any date, model or project filters.
function* requests(events, seen, stats, timeline) {
  const meta = events.find(e => e.type === 'session_meta')?.payload || {};
  const id = meta.id || meta.session_id;
  const start = Math.max(n(meta.subagent_history_start_ordinal), n(meta.forked_from_ordinal_exclusive));
  const compactions = new Set(events.filter(e => e.type === 'compacted').map(e => e.payload.compaction_response_id));
  const origin = ['user', 'subagent', 'guardian_review', 'voice_chat'].includes(meta.thread_source)
    ? meta.thread_source : 'unknown';
  const contexts = new Map();
  let settings = {};
  let current = {};
  let previous;
  let pending;
  let compactedResponse;
  // Explicit response IDs can also arrive on an earlier or less detailed snapshot.
  const recorded = new Set(events.filter(e => e.type === 'token_usage_record' && e.payload.response_id
    && tokens(e.payload.usage || {}).totalTokens).map(e => e.payload.response_id));
  for (const { type, payload: p, timestamp, ordinal } of events) {
    if (!p) continue;
    if (!(Number.isInteger(ordinal) && ordinal < start)) timeline?.observe(type, p, timestamp);
    if (type === 'event_msg' && p.type === 'thread_settings_applied') {
      settings = p.thread_settings || {};
      continue;
    }
    if (type === 'event_msg' && p.type === 'task_started') {
      current = { turn_id: p.turn_id };
      pending = undefined;
      continue;
    }
    if (type === 'turn_context') {
      current = p;
      if (p.turn_id) contexts.set(p.turn_id, p);
      continue;
    }
    if (type === 'compacted') {
      compactedResponse = p.compaction_response_id;
      continue;
    }
    const record = type === 'token_usage_record';
    if (!record && !(type === 'event_msg' && p.type === 'token_count')) continue;
    const context = p.turn_id && p.turn_id !== current.turn_id ? contexts.get(p.turn_id) || {} : current;
    const turn = p.turn_id || context.turn_id;
    const compacted = record && !!p.response_id && compactions.has(p.response_id);
    const inherited = (Number.isInteger(ordinal) && ordinal < start)
      || (record && meta.id && p.thread_id && p.thread_id !== meta.id);
    let raw;
    if (record) {
      raw = p.usage;
      if (!raw || !tokens(raw).totalTokens) continue;
      compactedResponse = null;
      pending = { raw, turn, response: p.response_id };
    } else {
      const total = p.info?.total_token_usage;
      const last = p.info?.last_token_usage;
      // Some post-compaction context-size snapshots have a positive total
      // but zero cumulative usage and no input or output. The linked request
      // already carries the billable compaction.
      if (compactedResponse && pending?.response === compactedResponse &&
          total?.total_tokens === 0 && last?.total_tokens > 0 &&
          last.input_tokens === 0 && last.output_tokens === 0 && !p.response_id) {
        stats.contextSnapshots = (stats.contextSnapshots || 0) + 1;
        compactedResponse = null;
        continue;
      }
      const repeated = total && previous && sameUsage(total, previous);
      raw = last || (total && delta(total, previous));
      if (total) previous = total;
      if (!raw || !tokens(raw).totalTokens) continue;
      if (repeated) { stats.repeatedSnapshots++; continue; }
      if ((p.response_id && recorded.has(p.response_id)) ||
          (pending && !p.response_id && (!turn || !pending.turn || turn === pending.turn)
            && matchesSnapshot(pending.raw, raw))) {
        pending = undefined;
        stats.pairedSnapshots++;
        continue;
      }
      pending = undefined;
    }
    if (inherited) { stats.inherited++; continue; }
    const key = p.response_id ? 'r:' + p.response_id
      : id && Number.isInteger(ordinal) ? 'o:' + id + ':' + ordinal
      : id ? 's:' + JSON.stringify([id, turn, timestamp, p.info?.total_token_usage, raw]) : null;
    if (key && seen.has(key)) { stats.duplicates++; continue; }
    if (key) seen.add(key);
    const request = modelName(p.model);
    const turnModel = modelName(context.model);
    const setting = modelName(settings.model);
    const source = request ? 'request' : turnModel ? 'turn' : setting ? 'settings' : 'unknown';
    const model = request || turnModel || setting || 'unknown';
    const conflict = request && turnModel && request !== turnModel ? turnModel : null;
    yield {
      timestamp, model, origin, source, turn, conflict, compacted, record, usage: tokens(raw),
      cwd: context.cwd || meta.cwd, serviceTier: p.service_tier || context.service_tier || settings.service_tier,
    };
  }
}

// Compare consecutive recorded selections within one rollout only. This says
// nothing about the model a server returned. A project boundary breaks the chain.
function addActivity(day, row, previous, timestamp) {
  const activity = day.activity ??= { groups: [], changes: 0, recentChanges: [] };
  let group = activity.groups.find(g => g.origin === row.origin && g.model === row.model);
  if (!group) {
    group = { origin: row.origin, model: row.model, requests: 0, totalTokens: 0,
      directRequests: 0, directTokens: 0, lastRequest: null };
    activity.groups.push(group);
  }
  group.requests++;
  group.totalTokens += row.usage.totalTokens;
  if (previous && previous.source !== 'unknown' && row.source !== 'unknown'
      && (row.source !== 'request' || previous.source !== 'request')
      && previous.model.toLowerCase() !== row.model.toLowerCase()) {
    activity.inferredChanges = (activity.inferredChanges || 0) + 1;
  }
  if (row.source !== 'request') return;
  group.directRequests++;
  group.directTokens += row.usage.totalTokens;
  if (!group.lastRequest || timestamp > group.lastRequest) group.lastRequest = timestamp;
  if (previous?.source !== 'request' || previous.model.toLowerCase() === row.model.toLowerCase()) return;
  const sameTurn = previous.turn && row.turn ? previous.turn === row.turn : null;
  activity.changes++;
  activity.recentChanges.push({ timestamp, previousAt: previous.timestamp, origin: row.origin,
    from: previous.model, to: row.model, sameTurn });
  activity.recentChanges.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
  if (activity.recentChanges.length > 20) activity.recentChanges.pop();
}

function empty() {
  return {
    ...tokens({}), requests: 0, compactionTokens: 0,
    modelSources: { request: 0, turn: 0, settings: 0, unknown: 0 },
    conflicts: 0,
  };
}

function add(target, row, cost) {
  for (const field of Object.keys(row.usage)) target[field] += row.usage[field];
  target.requests++;
  target.modelSources[row.source] += row.usage.totalTokens;
  if (row.conflict) target.conflicts++;
  if (row.compacted) target.compactionTokens += row.usage.totalTokens;
  if (cost !== undefined) {
    target.unpricedTokens ??= 0;
    target.unpricedRequests ??= 0;
    if (cost === null) {
      target.unpricedTokens += row.usage.totalTokens;
      target.unpricedRequests++;
      target.pricedCostUSD ??= null;
    } else {
      target.pricedCostUSD = (target.pricedCostUSD ?? 0) + cost;
    }
    target.costUSD = target.unpricedRequests ? null : target.pricedCostUSD;
  }
}

function inProject(cwd, root) {
  if (!cwd || !path.isAbsolute(cwd)) return false;
  const relative = path.relative(root, cwd);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function validateDate(date) {
  if (date === undefined) return;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date) throw new Error('Expected a valid YYYY-MM-DD date.');
}

function summarize(logs, { since, until, project, timeZone, trace = false, price = estimateApiCost } = {}) {
  validateDate(since);
  validateDate(until);
  if (since && until && since > until) throw new Error('Start date must be on or before end date.');
  const dates = new Intl.DateTimeFormat('sv-SE', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const root = project && path.resolve(project);
  const totals = empty();
  const days = new Map();
  const models = new Map();
  const seen = new Set();
  const diagnostics = { pairedSnapshots: 0, repeatedSnapshots: 0, duplicates: 0, inherited: 0, missingDates: 0 };
  const spans = [];
  const notices = new Map();
  for (const events of logs) {
    if (trace && !root) {
      for (const event of events) {
        if (event.type !== 'event_msg' || event.payload?.type !== 'model_reroute') continue;
        const notice = require('./routing').parseRuntimeLine(JSON.stringify(event));
        if (notice) notices.set(JSON.stringify(notice), notice);
      }
    }
    const timeline = trace ? createTimeline(events, spans, modelName, !!root, trace === 'samples') : null;
    let lastRequest = null;
    for (const row of requests(events, seen, diagnostics, timeline)) {
      if (root && !inProject(row.cwd, root)) { timeline?.reset(); lastRequest = null; continue; }
      const previous = lastRequest;
      const stamp = Date.parse(row.timestamp);
      if (!Number.isFinite(stamp)) { diagnostics.missingDates++; timeline?.reset(); lastRequest = null; continue; }
      // A transition is dated by its later request, even across a date boundary.
      const timestamp = new Date(stamp).toISOString();
      lastRequest = { model: row.model, turn: row.turn, source: row.source, timestamp };
      const date = dates.format(stamp);
      if ((since && date < since) || (until && date > until)) continue;
      if (!days.has(date)) days.set(date, { date, ...empty(), models: Object.create(null) });
      const day = days.get(date);
      addActivity(day, row, previous, timestamp);
      const model = day.models[row.model] ??= empty();
      if (!models.has(row.model)) models.set(row.model, empty());
      const amount = price?.({ model: row.model, usage: row.usage, serviceTier: row.serviceTier, source: row.source, timestamp: row.timestamp });
      const cost = !price ? undefined : Number.isFinite(amount) && amount >= 0 ? amount : null;
      timeline?.append(row, previous, date, timestamp, cost);
      for (const bucket of [model, models.get(row.model), day, totals]) add(bucket, row, cost);
      if (price === estimateApiCost && cost !== null) {
        const reference = priceForModel(row.model)?.referenceModel;
        if (reference) {
          model.priceReference = reference;
          models.get(row.model).priceReference = reference;
        }
      }
      if (row.conflict) {
        for (const target of [model, models.get(row.model)]) {
          const conflicts = target.contextDifferences ??= Object.create(null);
          conflicts[row.conflict] = (conflicts[row.conflict] || 0) + row.usage.totalTokens;
        }
      }
    }
  }
  if (price && totals.requests === 0) {
    Object.assign(totals, { costUSD: 0, pricedCostUSD: 0, unpricedTokens: 0, unpricedRequests: 0 });
  }
  return {
    ...(price === estimateApiCost ? { pricing: { currency: 'USD', tier: 'standard', asOf: PRICES_AS_OF } } : {}),
    ...(trace ? { trace: spans, notices: [...notices.values()].filter(row => {
      const date = dates.format(Date.parse(row.timestamp));
      return (!since || date >= since) && (!until || date <= until);
    }) } : {}),
    timezone: dates.resolvedOptions().timeZone, totals, diagnostics,
    models: Object.fromEntries([...models].sort((a, b) => b[1].totalTokens - a[1].totalTokens)),
    daily: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
  };
}

module.exports = { summarize, modelName, validateDate };
