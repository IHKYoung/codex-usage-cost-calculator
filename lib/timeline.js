'use strict';

const { createHash } = require('node:crypto');
const { effort, quotaSnapshot } = require('./log');

const stamp = text => Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : null;

// A segment covers adjacent usage rows within one turn, day and attribution
// source. Applying a setting without usage never creates a billed segment.
function createTimeline(events, output, modelName, restricted, samples) {
  const meta = events.find(e => e.type === 'session_meta')?.payload || {};
  const id = meta.id || meta.session_id;
  const session = id ? createHash('sha256').update('rollout:' + id).digest('hex').slice(0, 12) : null;
  const turns = new Map();
  let current = {};
  let number = 0;
  let latestQuota = null;
  let limitError = null;
  let settings = [];
  let lastSetting;
  let segment;
  let waiting;
  let active;
  function observe(type, p, time) {
    const timestamp = stamp(time);
    if (type === 'event_msg' && p.type === 'task_started') {
      current = { id: p.turn_id };
      waiting = null;
    }
    if (type === 'turn_context') {
      current = { id: p.turn_id, number: (p.turn_id && turns.get(p.turn_id)?.number) || ++number,
        applied: lastSetting, timestamp, model: modelName(p.model) || null,
        effort: effort(p.effort), quota: latestQuota, limitError, settings };
      if (p.turn_id) turns.set(p.turn_id, current);
      waiting = null;
      return;
    }
    if (restricted || type !== 'event_msg' || !timestamp) return;
    if (p.type === 'thread_settings_applied') {
      const model = modelName(p.thread_settings?.model);
      const level = effort(p.thread_settings?.reasoning_effort);
      if (!model) return;
      if (model === lastSetting?.model && level === lastSetting.effort) {
        lastSetting = { timestamp, model, effort: level };
        return;
      }
      lastSetting = { timestamp, model, effort: level };
      settings = [...settings, lastSetting];
    }
    if (p.type === 'error' && ['usageLimitExceeded', 'usage_limit_exceeded'].includes(p.codex_error_info)) {
      limitError = timestamp;
    }
    if (p.type === 'token_count') {
      const quota = quotaSnapshot(p.rate_limits);
      if (!quota) return;
      latestQuota = { timestamp, ...quota };
      if (waiting && timestamp >= waiting.timestamp && (!p.turn_id || p.turn_id === active)) {
        waiting.quotaAfter = latestQuota;
        waiting = null;
      }
    }
  }
  function append(row, previous, date, timestamp, cost) {
    let ctx = (row.turn && row.turn !== current.id) ? turns.get(row.turn) : current;
    if (!ctx?.number) {
      ctx = { number: ++number, id: row.turn, settings, applied: lastSetting, quota: latestQuota, limitError };
      if (row.turn) turns.set(row.turn, ctx);
      if (row.turn === current.id || !row.turn) current = ctx;
    }
    if (!segment || segment.turn !== ctx.number || segment.date !== date ||
        segment.model !== row.model || segment.source !== row.source) {
      const known = previous && previous.source !== 'unknown' && row.source !== 'unknown';
      const switched = known && previous.model.toLowerCase() !== row.model.toLowerCase();
      const change = switched ? (previous.source === 'request' && row.source === 'request' ? 'direct' : 'inferred')
        : !previous ? 'first' : known ? 'continued' : 'unknown';
      segment = {
        session, turn: ctx.number, date, timestamp, origin: row.origin, model: row.model, source: row.source,
        change, contextModel: ctx.model || null, contextAt: ctx.timestamp || null, effort: ctx.effort || null,
        previous: previous ? { model: previous.model, source: previous.source, timestamp: previous.timestamp,
          sameTurn: previous.turn && row.turn ? previous.turn === row.turn : null } : null,
        applied: ctx.applied || null, settings: ctx.settings || [], quotaBefore: ctx.quota || null, limitError: ctx.limitError || null,
        requests: 0, compactions: 0, costUSD: 0,
      };
      // Preserve changes arriving during generation for the next turn.
      if (ctx === current) {
        settings = settings.slice((ctx.settings || []).length);
        if (limitError === ctx.limitError) limitError = null;
      }
      ctx.settings = [];
      ctx.limitError = null;
      output.push(segment);
      active = row.turn;
      waiting = segment;
    }
    if (samples) {
      (segment.samples ??= []).push({ timestamp, ...row.usage, costUSD: cost ?? null,
        compacted: row.compacted, record: row.record });
    }
    segment.last = timestamp;
    segment.requests++;
    if (row.compacted) segment.compactions++;
    for (const [key, value] of Object.entries(row.usage)) segment[key] = (segment[key] || 0) + value;
    segment.costUSD = segment.costUSD == null || cost == null ? null : segment.costUSD + cost;
  }
  return { observe, append, reset() { segment = waiting = null; } };
}

module.exports = { createTimeline };
